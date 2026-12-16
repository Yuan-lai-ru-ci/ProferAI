import { expect, test } from 'bun:test'
import type { Todo, TodoExecution, TodoExecutionResult } from '@profer/shared'
import { createTodoScheduler } from './todo-scheduler'
import { createAgentRunContext, resolveAgentInputOperationSource } from './run-context'

function fixture() {
  let now = 1_000
  let owns = true
  let busy = false
  let reads = 0
  const plan: TodoExecution = { id: 'plan', todoId: 'item', workspaceId: 'ws', startAt: 2_000, status: 'pending', target: { channelId: 'offline', agentRuntime: 'pi' } }
  const todo: Todo = { id: 'item', workspaceId: 'ws', status: 'open', title: '初稿', priority: 'medium', createdAt: 1, updatedAt: 1, tags: [], reminders: [], sessionLinks: [] }
  const sent: string[] = []
  const store = {
    listTodoExecutions(status: 'pending' | 'running') { reads++; return plan.status === status ? [{ ...plan }] : [] },
    claimTodoExecution(id: string, at: number, runId: string) {
      if (id !== plan.id || plan.startAt > at || plan.status !== 'pending') return
      Object.assign(plan, { status: 'running', runId })
      return { ...todo, execution: { ...plan } }
    },
    bindTodoExecution(_id: string, sessionId: string) { plan.sessionId = sessionId },
    finishTodoExecution(id: string, result: TodoExecutionResult) { if (plan.id === id) Object.assign(plan, result) },
  }
  const scheduler = createTodoScheduler({ store, ownsPlanning: () => owns, now: () => now,
    prepare() { if (busy) throw new Error('会话占用'); return 'session' },
    async dispatch(_, run, prompt) {
      expect(run.runId).toBeTruthy()
      expect(plan.runId).toBe(run.runId)
      expect(plan.sessionId).toBe(run.sessionId)
      sent.push(prompt)
      return { status: 'succeeded', finishedAt: now }
    },
    recover: () => undefined,
  })
  return { scheduler, plan, todo, sent, reads: () => reads, time: (n: number) => { now = n }, release: () => { owns = false }, busy: () => { busy = true } }
}

test('旧时刻无派发；新时刻读取最新内容且仅派发一次，重复刷新不重放', async () => {
  const f = fixture()
  f.scheduler.start()
  try {
    f.plan.startAt = 3_000
    f.todo.title = '最新任务'
    f.scheduler.refresh()
    f.time(2_000); f.scheduler.tick()
    expect(f.sent).toHaveLength(0)
    f.time(3_000); f.scheduler.tick(); f.scheduler.tick()
    await Promise.resolve()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]).toContain('最新任务')
    expect(f.plan.status).toBe('succeeded')
    expect(f.todo.status).toBe('open')
  } finally { f.scheduler.dispose() }
})

test('没有数据所有权不访问存储，停止后旧计时器不能派发', () => {
  const f = fixture()
  f.release(); f.scheduler.start(); f.scheduler.tick(); f.scheduler.dispose()
  expect(f.reads()).toBe(0)
  const stopped = fixture()
  stopped.scheduler.start(); stopped.scheduler.dispose(); stopped.time(2_000); stopped.scheduler.tick()
  expect(stopped.sent).toEqual([])
})

test('重启时结果不明、错过时刻和目标忙都不可静默换会话或重放', () => {
  for (const state of ['interrupted', 'missed', 'blocked'] as const) {
    const f = fixture()
    if (state === 'interrupted') f.plan.status = 'running'
    if (state === 'blocked') f.busy()
    f.time(state === 'missed' ? 300_000 : 2_000)
    f.scheduler.start(); f.scheduler.tick(); f.scheduler.dispose()
    expect(f.plan.status).toBe(state)
    expect(f.sent).toHaveLength(0)
  }
})

test('到点运行不是直接用户消息，也没有伪造 Automation 身份', () => {
  const input = { sessionId: 's', taskId: 'todo:item', initiator: 'todo' as const, triggerId: 'plan' }
  const context = createAgentRunContext(input, () => 'unused')
  expect(context.trigger).toMatchObject({ id: 'plan', actor: { type: 'system' }, authorization: { kind: 'scheduled' }, source: { type: 'task', id: 'todo:item' } })
  expect(resolveAgentInputOperationSource(input)).not.toBe('user')
})
