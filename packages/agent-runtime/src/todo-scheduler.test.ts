import { expect, test } from 'bun:test'
import { resolveTodoWrapUp, type Todo, type TodoExecution, type TodoExecutionResult } from '@profer/shared'
import { createTodoScheduler } from './todo-scheduler'
import { createAgentRunContext, resolveAgentInputOperationSource } from './run-context'

function fixture(onTake?: (take: () => Promise<string | undefined>) => Promise<void>) {
  let now = 1_000
  let owns = true
  let busy = false
  let reads = 0
  const plan: TodoExecution = { id: 'plan', todoId: 'item', workspaceId: 'ws', startAt: 2_000, status: 'pending', target: { channelId: 'offline', agentRuntime: 'pi' } }
  const todo: Todo = { id: 'item', workspaceId: 'ws', status: 'open', title: '初稿', priority: 'medium', createdAt: 1, updatedAt: 1, tags: [], reminders: [], sessionLinks: [] }
  const sent: string[] = []
  const store = {
    getTodo(id: string) { return todo.id === id ? { ...todo, execution: { ...plan } } : undefined },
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
    async dispatch(_, run, prompt, takeTodoWrapUp) {
      expect(run.runId).toBeTruthy()
      expect(plan.runId).toBe(run.runId)
      expect(plan.sessionId).toBe(run.sessionId)
      sent.push(prompt)
      if (onTake) await onTake(takeTodoWrapUp)
      return { status: 'succeeded', finishedAt: now }
    },
    recover: () => undefined,
  })
  return { scheduler, plan, todo, sent, reads: () => reads, time: (n: number) => { now = n }, release: () => { owns = false }, busy: () => { busy = true } }
}

test('收尾时间仅取本次开始之后的有效时段结束或任务截止，取早且合并同刻', () => {
  expect(resolveTodoWrapUp(1000)).toBeUndefined()
  expect(resolveTodoWrapUp(1000, 800, 1000)).toBeUndefined()
  expect(resolveTodoWrapUp(1000, 2000, 3000)).toEqual({ at: 2000, reason: 'end' })
  expect(resolveTodoWrapUp(1000, 3000, 2000)).toEqual({ at: 2000, reason: 'due' })
  expect(resolveTodoWrapUp(1000, 2000, 2000)).toEqual({ at: 2000, reason: 'due' })
  expect(resolveTodoWrapUp(1000, undefined, 2000)?.at).toBe(2000)
  expect(resolveTodoWrapUp(1000, 2000, 900)?.at).toBe(2000)
})

test('原运行取最新截止，等待期间不消费；并发取用只提示一次，不自动完成或另起运行', async () => {
  let take!: () => Promise<string | undefined>
  let finish!: () => void
  const f = fixture(callback => { take = callback; return new Promise<void>(resolve => { finish = resolve }) })
  f.todo.arrangement = { startAt: 2000, endAt: 5000, remind: false }
  f.todo.dueAt = 3000
  f.time(2000); f.scheduler.start()
  try {
    expect(f.sent[0]).toContain('建议收尾')
    expect(await take()).toBeUndefined()
    f.todo.dueAt = 6000
    f.time(3000)
    expect(await take()).toBeUndefined()
    f.plan.waitingForUser = true
    f.time(5000)
    expect(await take()).toBeUndefined()
    f.plan.waitingForUser = false
    const messages = (await Promise.all([take(), take()])).filter(Boolean)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('预留时段')
    expect(messages[0]).not.toContain(f.todo.title)
    expect(f.todo.status).toBe('open')
    expect(f.plan.status).toBe('running')
    f.scheduler.tick()
    expect(f.sent).toHaveLength(1)
  } finally { finish(); f.scheduler.dispose() }
})

test('截止提前、清除、会话复用、所有权切换和终态均不会将旧提醒投给新任务', async () => {
  for (const change of ['earlier', 'cleared', 'run', 'session', 'closed', 'release', 'settle', 'dispose']) {
    let take!: () => Promise<string | undefined>
    let finish!: () => void
    const f = fixture(callback => { take = callback; return new Promise<void>(resolve => { finish = resolve }) })
    f.todo.dueAt = 8000
    f.time(2000); f.scheduler.start()
    try {
      f.time(change === 'earlier' ? 4000 : 9000)
      if (change === 'earlier') f.todo.dueAt = 4000
      if (change === 'cleared') f.todo.dueAt = undefined
      if (change === 'run') f.plan.runId = 'other'
      if (change === 'session') f.plan.sessionId = 'other'
      if (change === 'closed') f.todo.status = 'completed'
      if (change === 'release') f.release()
      if (change === 'settle') { finish(); await Promise.resolve(); await Promise.resolve() }
      if (change === 'dispose') f.scheduler.dispose()
      if (change === 'earlier') expect(await take()).toContain('任务截止')
      else expect(await take()).toBeUndefined()
    } finally { finish(); f.scheduler.dispose() }
  }
})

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

test('缺 agentRuntime 的旧排期与 Claude 目标在 prepare 前被拒绝，不新建会话也不派发', async () => {
  for (const agentRuntime of ['claude', undefined] as const) {
    const f = fixture()
    f.plan.target = { ...f.plan.target, agentRuntime }
    f.time(2_000); f.scheduler.start(); f.scheduler.tick()
    await Promise.resolve(); await Promise.resolve()
    expect(f.sent).toHaveLength(0)
    expect(f.plan.status).toBe('blocked')
    expect(f.plan.error).toContain('AgentExecutionRejectedError')
    expect(f.plan.error).toContain('仅可查看或导出')
    f.scheduler.dispose()
  }
})

test('Pi 排期仍按 Pi 提示词派发（到点日志与 prompt 一致）', async () => {
  const f = fixture()
  f.time(2_000); f.scheduler.start(); f.scheduler.tick()
  await Promise.resolve()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]).toContain('mcp__planning__get_todo')
  expect(f.plan.status).toBe('succeeded')
  f.scheduler.dispose()
})

test('到点运行不是直接用户消息，也没有伪造 Automation 身份', () => {
  const input = { sessionId: 's', taskId: 'todo:item', initiator: 'todo' as const, triggerId: 'plan' }
  const context = createAgentRunContext(input, () => 'unused')
  expect(context.trigger).toMatchObject({ id: 'plan', actor: { type: 'system' }, authorization: { kind: 'scheduled' }, source: { type: 'task', id: 'todo:item' } })
  expect(resolveAgentInputOperationSource(input)).not.toBe('user')
})
