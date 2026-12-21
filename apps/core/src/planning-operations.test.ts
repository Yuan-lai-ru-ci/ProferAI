import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Database } from 'bun:sqlite'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'profer-core-planning-'))
  const config = { host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  const server = createCoreServer({ version: 'planning-test', runtime, apiKey: 'isolated-test' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const port = (server.address() as AddressInfo).port
  return {
    runtime, config,
    async call(operation: string, args: unknown[] = [], authorized = true) {
      const response = await fetch(`http://127.0.0.1:${port}/planning/operations`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(authorized ? { authorization: 'Bearer isolated-test' } : {}) },
        body: JSON.stringify({ operation, args }),
      })
      return { status: response.status, body: await response.json() as { result?: unknown; error?: string } }
    },
    async close() { await closeCoreServer(server); runtime.dispose(); rmSync(dir, { recursive: true, force: true }) },
  }
}

describe('Core-owned Planning protocol', () => {
  test('requires auth, isolates Core data, survives reopen and rejects stale updates', async () => {
    const first = await fixture(), second = await fixture()
    try {
      expect((await first.call('listTodos', [], false)).status).toBe(401)
      const workspace = first.runtime.workspaces.createManaged('first')
      first.runtime.createChannel({ id: 'planning-channel', name: 'fixture', provider: 'openai', apiKey: 'fixture', models: [] })
      const session = first.runtime.sessions.create({ title: 'Planning fixture', workspaceId: workspace.id })
      const created = await first.call('createTodo', [{ title: 'Core-only task', workspaceId: workspace.id, sessionId: session.id, reminders: [] }])
      expect(created.status).toBe(200)
      const todo = created.body.result as { id: string; updatedAt: number }
      expect((await second.call('listTodos')).body.result).toEqual([])
      expect((await second.call('createTodo', [{ title: 'Wrong Core', workspaceId: workspace.id }])).status).toBe(400)
      const started = await first.call('startTodoAgent', [{ todoId: todo.id, workspaceId: workspace.id, channelId: 'planning-channel', expectedUpdatedAt: todo.updatedAt }])
      expect(started.status).toBe(200)
      const result = started.body.result as { session: { id: string; workspaceId: string } }
      expect(first.runtime.sessions.getMeta(result.session.id)?.workspaceId).toBe(workspace.id)
      expect(second.runtime.sessions.getMeta(result.session.id)).toBeUndefined()
      expect(first.runtime.planning.getTodo(todo.id)?.lastExecutionSessionId).toBe(result.session.id)
      const previous = first.runtime.sessions.list().length
      const request = { todoId: todo.id, workspaceId: workspace.id, channelId: 'planning-channel', expectedUpdatedAt: todo.updatedAt, targetSessionId: result.session.id }
      const continued = await first.call('startTodoAgent', [request])
      expect(continued.body.result).toMatchObject({ session: { id: result.session.id } })
      const foreign = first.runtime.workspaces.createManaged('other')
      expect((await first.call('startTodoAgent', [{ ...request, workspaceId: foreign.id }])).status).toBe(400)
      expect((await first.call('startTodoAgent', [{ ...request, targetSessionId: 'missing' }])).status).toBe(400)
      expect(first.runtime.sessions.list()).toHaveLength(previous)
      expect(first.runtime.planning.getTodo(todo.id)?.workspaceId).toBe(workspace.id)
      expect((await first.call('updateTodo', [{ id: todo.id, expectedUpdatedAt: todo.updatedAt, status: 'completed' }])).status).toBe(200)
      expect((await first.call('updateTodo', [{ id: todo.id, expectedUpdatedAt: todo.updatedAt, title: 'stale' }])).status).toBe(409)
      const event = await first.call('createCalendarEvent', [{ title: 'Core event', startAt: 2000, reminders: [] }])
      expect(event.status).toBe(200)
      first.runtime.planning.closePlanningDatabase()
      const reopened = createCoreAgentRuntime(first.config)
      try {
        expect(reopened.planning.getTodo(todo.id)?.status).toBe('completed')
        expect(reopened.planning.listCalendarEvents()).toHaveLength(1)
        expect(second.runtime.planning.listCalendarEvents()).toEqual([])
      } finally { reopened.dispose() }
    } finally { await first.close(); await second.close() }
  })

  test('高级添加一次保存标签、安排、两种提醒与执行目标，目标无效时不留下半条 Todo', async () => {
    const f = await fixture()
    try {
      const workspaceId = f.runtime.workspaces.createManaged('planning').id
      f.runtime.createChannel({ id: 'todo', name: 'fixture', provider: 'openai', apiKey: 'fixture', models: [{ id: 'model', name: 'model', enabled: true }] })
      const tag = f.runtime.planning.createPlanningTag({ name: '回归' })
      const startAt = Date.now() + 3_600_000
      const arrangement = { startAt, endAt: startAt + 600_000, remind: true }
      const target = { channelId: 'todo', modelId: 'model', agentRuntime: 'pi' }
      const draft = { title: '评审', workspaceId, notes: '保留说明', tagIds: [tag.id], dueAt: startAt + 800_000, arrangement }
      const invalid = await f.call('createTodo', [{ ...draft, execution: { startAt, target: { ...target, modelId: 'missing' } } }])
      expect(invalid.status).toBe(400)
      expect(f.runtime.planning.listTodos()).toHaveLength(0)
      const created = await f.call('createTodo', [{ ...draft, execution: { startAt, target } }])
      expect(created.status).toBe(200)
      const [saved] = f.runtime.planning.listTodos()
      expect(saved).toMatchObject({ title: draft.title, notes: draft.notes, workspaceId, arrangement, execution: { status: 'pending', startAt, target } })
      expect(saved?.tags.map(t => t.id)).toEqual([tag.id])
      expect(saved?.reminders.map(r => r.triggerAt).sort()).toEqual([startAt, draft.dueAt])
      expect(f.runtime.planning.listTodoExecutions('pending')).toHaveLength(1)
      expect(f.runtime.sessions.list()).toHaveLength(0)
    } finally { await f.close() }
  })

  test('startTodoAgent 显式 claude/无效引擎在写入前拒绝，省略引擎新建 Pi 会话', async () => {
    const f = await fixture()
    try {
      const workspace = f.runtime.workspaces.createManaged('engine')
      f.runtime.createChannel({ id: 'planning-channel', name: 'fixture', provider: 'openai', apiKey: 'fixture', models: [{ id: 'model', name: 'model', enabled: true }] })
      const session = f.runtime.sessions.create({ title: 'Planning fixture', workspaceId: workspace.id, runtime: 'pi' })
      const created = await f.call('createTodo', [{ title: 'Engine task', workspaceId: workspace.id, sessionId: session.id, reminders: [] }])
      const todo = created.body.result as { id: string; updatedAt: number }
      const base = { todoId: todo.id, workspaceId: workspace.id, channelId: 'planning-channel', modelId: 'model', expectedUpdatedAt: todo.updatedAt }
      const before = f.runtime.sessions.list().length
      for (const agentRuntime of ['claude', 'bogus'] as const) {
        const rejected = await f.call('startTodoAgent', [{ ...base, agentRuntime }])
        expect(rejected.status).toBe(400)
      }
      expect(f.runtime.sessions.list()).toHaveLength(before)
      expect(f.runtime.planning.getTodo(todo.id)?.lastExecutionSessionId).toBeUndefined()
      // 非 Pi 目标会话同样拒绝，不新建会话
      const claude = f.runtime.sessions.create({ title: 'legacy', workspaceId: workspace.id, runtime: 'pi' })
      f.runtime.sessions.updateMeta(claude.id, { agentRuntime: 'claude' as never })
      const target = await f.call('startTodoAgent', [{ ...base, targetSessionId: claude.id }])
      expect(target.status).toBe(400)
      expect(f.runtime.sessions.list()).toHaveLength(before + 1)
      // 省略引擎：新建的会话是 Pi
      const started = await f.call('startTodoAgent', [base])
      expect(started.status).toBe(200)
      const result = started.body.result as { session: { id: string } }
      expect(f.runtime.sessions.getMeta(result.session.id)?.agentRuntime).toBe('pi')
    } finally { await f.close() }
  })

  test('有效的新 Todo 预约省略引擎时按 Pi 落盘；旧目标缺失时不把预约升级或派发', async () => {
    const f = await fixture()
    try {
      const workspace = f.runtime.workspaces.createManaged('todo-legacy')
      f.runtime.createChannel({ id: 'todo', name: 'fixture', provider: 'openai', apiKey: 'fixture', models: [{ id: 'model', name: 'model', enabled: true }] })
      const first = await f.call('createTodo', [{ title: '旧目标', workspaceId: workspace.id, reminders: [] }])
      expect(first.status).toBe(200)
      const todo = first.body.result as { id: string; updatedAt: number }
      const startAt = Date.now() + 1_000
      const target = { channelId: 'todo', modelId: 'model' }
      const retry = await f.call('updateTodo', [{ id: todo.id, expectedUpdatedAt: todo.updatedAt, title: '改动前目标',
        execution: { startAt, target: { ...target, agentRuntime: 'claude' } } }])
      expect(retry.status).toBe(400)
      expect(f.runtime.planning.getTodo(todo.id)).toMatchObject({ title: '旧目标', updatedAt: todo.updatedAt })
      expect(f.runtime.planning.listTodoExecutions('pending').some(item => item.todoId === todo.id)).toBe(false)

      const scheduled = await f.call('updateTodo', [{ id: todo.id, expectedUpdatedAt: todo.updatedAt, execution: { startAt, target: { ...target, agentRuntime: 'pi' } } }])
      expect(scheduled.status).toBe(200)
      expect(f.runtime.planning.getTodo(todo.id)?.execution?.target).toMatchObject({ ...target, agentRuntime: 'pi' })
      f.runtime.planning.closePlanningDatabase()
      // 模拟旧记录中已排期但缺 agentRuntime 的目标，仅改临时 SQLite 夹具。
      const db = new Database(join(f.config.configDir, 'planning.db'))
      try {
        const removed = db.query('UPDATE todo_executions SET target = ? WHERE todo_id = ?')
          .run(JSON.stringify(target), todo.id)
        expect(Number(removed.changes)).toBeGreaterThan(0)
      } finally { db.close() }
      f.runtime.planning.reloadPlanningDatabase()
      expect(f.runtime.planning.listTodoExecutions('pending').find(item => item.todoId === todo.id)?.target).toEqual(target)
      await Bun.sleep(1_100)
      f.runtime.todoScheduler.tick()
      const after = f.runtime.planning.getTodo(todo.id)?.execution
      expect(after?.status).toBe('blocked')
      expect(after?.target).toEqual(target)
      expect(f.runtime.listRuns()).toHaveLength(0)

      const fresh = await f.call('createTodo', [{ title: '新预约', workspaceId: workspace.id, reminders: [], execution: { startAt, target } }])
      expect(fresh.status).toBe(200)
      const created = f.runtime.planning.listTodos().find(item => item.title === '新预约')
      expect(created?.execution).toMatchObject({ status: 'pending', target: { ...target, agentRuntime: 'pi' } })
      expect(f.runtime.planning.listTodoExecutions('pending').find(item => item.todoId === created?.id)?.target.agentRuntime).toBe('pi')
    } finally { await f.close() }
  })

  test('validates allowlist, input shape, groups and reminder arguments', async () => {
    const f = await fixture()
    try {
      expect((await f.call('createTodo', [{ title: 'x'.repeat(1024 * 1024) }])).status).toBe(413)
      for (const [operation, args] of [
        ['closePlanningDatabase', []], ['constructor', []], ['createTodo', [null]],
        ['createTodo', [{ title: 42 }]], ['listTodos', [{ status: 'bogus' }]],
        ['createCalendarEvent', [{ title: 'bad', startAt: -1 }]],
        ['listPlanningGroups', ['invalid']], ['snoozePlanningReminder', ['id', -2]],
      ] as Array<[string, unknown[]]>) expect((await f.call(operation, args)).status).toBe(400)
      const group = await f.call('createPlanningGroup', [{ scope: 'todo', name: 'Tasks' }])
      expect(group.status).toBe(200)
      expect((await f.call('listPlanningGroups', ['todo'])).body.result).toHaveLength(1)
      expect((await f.call('createPlanningTag', [{ name: 'tag' }])).status).toBe(200)
      expect((await f.call('listPlanningTags')).body.result).toHaveLength(1)
    } finally { await f.close() }
  })
})
