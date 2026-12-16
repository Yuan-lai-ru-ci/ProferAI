import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPlanningStore, type PlanningSqliteDatabase } from './planning-store'

type TestSqliteValue = string | number | bigint | boolean | Uint8Array | null

function createStore(path: string, options: Omit<Parameters<typeof createPlanningStore>[0], 'databasePath' | 'openDatabase'> = {}) {
  const store = createPlanningStore({
    databasePath: () => path,
    ...options,
    openDatabase(filename): PlanningSqliteDatabase {
      const db = new Database(filename)
      const statements: Array<{ finalize(): void }> = []
      return {
        exec: sql => { db.exec(sql) },
        close: () => { for (const statement of statements) statement.finalize(); db.close() },
        prepare(sql) {
          const statement = db.prepare<unknown, [Record<string, TestSqliteValue>]>(sql)
          statements.push(statement)
          const params = (input: Record<string, unknown> = {}): Record<string, TestSqliteValue> => Object.fromEntries(
            Object.entries(input).map(([key, value]) => {
              if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean' && !(value instanceof Uint8Array)) throw new Error('SQLite测试参数类型无效')
              return [':' + key, value]
            }),
          )
          return {
            all: input => statement.all(params(input)),
            get: input => statement.get(params(input)),
            run: input => statement.run(params(input)),
          }
        },
      }
    },
  })
  return store
}

describe('host-neutral Planning store', () => {
  function withStore(run: (store: ReturnType<typeof createStore>, changes: number[], path: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'profer-native-todo-'))
    const path = join(dir, 'planning.db')
    const changes: number[] = []
    const store = createStore(path, {
      resolveTodoExecutionTarget(todo, requested) {
        if (todo.title === '拒绝') throw new Error('不可执行')
        return requested ?? { channelId: 'default' }
      },
      onTodoExecutionChanged() { changes.push(store.listTodoExecutions('pending').length) },
    })
    try { run(store, changes, path) } finally {
      store.closePlanningDatabase()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('审批与结果只跟随当前运行，已完成待办不回退', () => withStore(store => {
    const todo = store.createTodo({ title: '评审', workspaceId: 'ws', execution: { startAt: 1000 } })
    const id = todo.execution!.id
    store.claimTodoExecution(id, 1000, 'run')
    store.setTodoExecutionWaiting(id, true)
    expect(store.getTodo(todo.id)?.execution?.waitingForUser).toBe(true)
    store.updateTodo({ id: todo.id, status: 'completed' })
    store.finishTodoExecution(id, { status: 'succeeded', summary: '已整理评审稿', finishedAt: 2000 })
    store.setTodoExecutionWaiting(id, true)
    store.reloadPlanningDatabase()
    expect(store.getTodo(todo.id)).toMatchObject({ status: 'completed', execution: { summary: '已整理评审稿', waitingForUser: false, runId: 'run' } })
  }))

  test('仅截止不执行，固定安排持久化、按时间排序、重复领取和终态回写隔离', () => withStore((store, changes, path) => {
    const todo = store.createTodo({ title: '任务', workspaceId: 'ws', dueAt: 5000 })
    expect(store.listTodoExecutions('pending')).toEqual([])
    const first = store.updateTodo({ id: todo.id, execution: { startAt: 2000, target: { channelId: 'custom' } } })!
    const early = store.createTodo({ title: '更早', workspaceId: 'ws', execution: { startAt: 1000 } })
    expect(changes).toEqual([1, 2])
    store.reloadPlanningDatabase()
    expect(store.listTodoExecutions('pending')).toEqual([early.execution!, first.execution!])
    const id = first.execution!.id
    store.updateTodo({ id: todo.id, title: '新标题', dueAt: 6000 })
    expect(store.updateTodo({ id: todo.id, dueAt: null })?.execution?.id).toBe(id)
    expect(store.claimTodoExecution(id, 1999, 'early')).toBeUndefined()
    const running = store.claimTodoExecution(id, 2000, 'run')!
    expect(running.title).toBe('新标题')
    expect(running.execution).toMatchObject({ status: 'running', runId: 'run', target: { channelId: 'custom' } })
    const other = createStore(path)
    try { expect(other.claimTodoExecution(id, 2001, 'duplicate')).toBeUndefined() } finally { other.closePlanningDatabase() }
    expect(() => store.recordTodoExecution(running, 'manual')).toThrow()
    store.bindTodoExecution(id, 'session')
    store.finishTodoExecution(id, { status: 'failed', error: '失败', finishedAt: 2100 })
    store.finishTodoExecution(id, { status: 'succeeded', finishedAt: 2200 })
    store.updateTodo({ id: todo.id, execution: { startAt: 2000 } })
    expect(store.listTodos().find(t => t.id === todo.id)?.execution).toMatchObject({ status: 'failed', sessionId: 'session', error: '失败' })
    expect(store.claimTodoExecution(id, 3000, 'retry')).toBeUndefined()
  }))

  test('从日程新建待办原子保存，双向改期、提前执行和取消都保护独立提醒', () => withStore(store => {
    const target = { channelId: 'default' }
    const input = { title: '材料', startAt: 5000, endAt: 6000, workspaceId: 'ws' }
    const create = { title: '材料', workspaceId: 'ws', dueAt: 12000 }
    expect(() => store.createCalendarEvent({ ...input, todoPlan: { create: { ...create, title: '拒绝' }, remind: true, target } })).toThrow('不可执行')
    expect(store.listTodos()).toEqual([])
    expect(store.listCalendarEvents()).toEqual([])
    const event = store.createCalendarEvent({ ...input, todoPlan: { create, remind: true, target } })
    const id = event.todoId!
    const todo = () => store.getTodo(id)!
    store.createPlanningReminder({ targetType: 'todo', targetId: id, triggerAt: 4500 })
    const reminders = () => todo().reminders.map(item => item.triggerAt).sort((a, b) => a - b)
    expect(reminders()).toEqual([4500, 5000, 12000])
    const old = todo().arrangement!
    store.updateTodo({ id, expectedUpdatedAt: todo().updatedAt, arrangement: { ...old, startAt: 7000, endAt: 8000 } })
    expect(store.getCalendarEvent(event.id)?.startAt).toBe(7000)
    expect(() => store.updateTodo({ id, arrangement: old })).toThrow()
    expect(todo().execution?.startAt).toBe(7000)
    expect(reminders()).toEqual([4500, 7000, 12000])
    const early = store.updateTodo({ id, expectedUpdatedAt: todo().updatedAt, runNow: true, execution: { startAt: Date.now(), target } })!
    expect(early.arrangement?.startAt).toBe(7000)
    store.updateTodo({ id, arrangement: null })
    expect(reminders()).toEqual([4500, 12000])
    expect(todo().execution).toBeUndefined()
  }))

  test('安排独立于授权，日程同步改期与取消不解绑事件', () => withStore(store => {
    const current = store.createTodo({ title: '独立预约', workspaceId: 'ws' })
    const event = store.createCalendarEvent({ title: '普通事件', startAt: 7000, endAt: 9000, todoId: current.id, workspaceId: 'ws' })
    expect(store.getTodo(current.id)?.arrangement).toBeUndefined()
    const planned = store.updateTodo({ id: current.id, arrangement: { startAt: 8000, endAt: 9500, remind: false } })!
    expect(planned.arrangement).toMatchObject({ startAt: 8000, endAt: 9500, remind: false })
    const before = store.getTodo(current.id)!
    store.updateTodo({ id: current.id, expectedUpdatedAt: before.updatedAt, arrangement: { startAt: 8000, endAt: 9500, eventId: event.id, eventUpdatedAt: event.updatedAt, remind: true } })
    const moved = store.updateCalendarEvent({ id: event.id, startAt: 8500, endAt: 9600 })!
    expect(store.getTodo(current.id)?.arrangement).toMatchObject({ startAt: 8500, endAt: 9600, eventUpdatedAt: moved.updatedAt })
    store.updateTodo({ id: current.id, arrangement: null })
    expect(store.getTodo(current.id)?.arrangement).toBeUndefined()
    expect(store.getCalendarEvent(event.id)?.todoId).toBe(current.id)
  }))

  test('立即执行需要版本并消费预约执行代次，保留安排与运行历史', () => withStore(store => {
    const todo = store.createTodo({ title: '立即', workspaceId: 'ws', arrangement: { startAt: 9000, remind: false } })
    store.updateTodo({ id: todo.id, execution: { startAt: 9000 } })
    const oldId = store.getTodo(todo.id)!.execution!.id
    const current = store.getTodo(todo.id)!
    expect(() => store.updateTodo({ id: todo.id, runNow: true, execution: { startAt: 9000 } })).toThrow()
    const fired = store.updateTodo({ id: todo.id, expectedUpdatedAt: current.updatedAt, runNow: true, execution: { startAt: 9000, target: { channelId: 'default' } } })!
    expect(fired.arrangement).toMatchObject({ startAt: 9000 })
    expect(fired.execution?.id).not.toBe(oldId)
    expect(fired.execution?.startAt).toBeLessThanOrEqual(Date.now())
  }))

  test('日程改期换代、旧版本失效、消费后清除授权且普通保存不重放', () => withStore(store => {
    const todo = store.createTodo({ title: '任务', workspaceId: 'ws' })
    const startAt = Date.now() + 60_000
    const event = store.createCalendarEvent({ title: '安排', startAt, todoId: todo.id, workspaceId: 'ws' })
    store.updateCalendarEvent({ id: event.id, todoPlan: { remind: true, target: { channelId: 'default' } } })
    const planned = store.getTodo(todo.id)!
    expect(planned.execution).toBeDefined()
    const old = planned.execution!
    expect(() => store.updateCalendarEvent({ id: event.id, startAt: Date.now() - 15_000 })).toThrow('未来')
    expect(store.getCalendarEvent(event.id)?.startAt).toBe(startAt)
    expect(store.getTodo(todo.id)?.execution?.id).toBe(old.id)
    const movedAt = startAt + 1000
    const moved = store.updateCalendarEvent({ id: event.id, startAt: movedAt })!
    expect(store.claimTodoExecution(old.id, movedAt + 1000, 'stale')).toBeUndefined()
    const next = store.listTodoExecutions('pending')[0]!
    expect(next).toMatchObject({ startAt: movedAt, eventId: event.id })
    store.claimTodoExecution(next.id, movedAt, 'run')
    expect(store.getCalendarEvent(event.id)?.autoExecuteTodo).toBe(false)
    store.finishTodoExecution(next.id, { status: 'succeeded', finishedAt: movedAt + 1000 })
    store.updateCalendarEvent({ id: event.id, title: '新标题', startAt: 4000 })
    expect(store.listTodoExecutions('pending')).toEqual([])
  }))

  test('完成后日程改期不再生成待通知的开始提醒', () => withStore(store => {
    const todo = store.createTodo({ title: '已办' })
    const event = store.createCalendarEvent({ title: '安排', startAt: 1000, todoId: todo.id, todoPlan: { remind: true } })
    store.updateTodo({ id: todo.id, status: 'completed' })
    store.updateCalendarEvent({ id: event.id, startAt: 2000 })
    expect(store.getTodo(todo.id)?.reminders.filter(r => r.status === 'pending')).toEqual([])
  }))

  test('先安排开始提醒再补截止时间时两个提醒独立', () => withStore(store => {
    const todo = store.createTodo({ title: '材料', arrangement: { startAt: 1000, remind: true } })
    const updated = store.updateTodo({ id: todo.id, dueAt: 3000 })!
    expect(updated.reminders.map(r => r.triggerAt).sort((a, b) => a - b)).toEqual([1000, 3000])
  }))

  test('废弃旧关联查询，旧关联日程允许照常改动', () => withStore(store => {
    const todo = store.createTodo({ title: '旧关联', workspaceId: 'ws' })
    const event = store.createCalendarEvent({ title: '旧事件', startAt: 1000, todoId: todo.id, workspaceId: 'ws' })
    expect(store.updateCalendarEvent({ id: event.id, startAt: 2000 })?.startAt).toBe(2000)
  }))

  test('失败回滚、切换来源、手动消费、删除、完成和移动工作区均撤销未触发安排', () => withStore((store, changes) => {
    const todo = store.createTodo({ title: '任务', workspaceId: 'ws', execution: { startAt: 1000 } })
    expect(() => store.updateTodo({ id: todo.id, title: '拒绝', execution: { startAt: 2000 } })).toThrow('不可执行')
    expect(() => store.createTodo({ title: '错误', workspaceId: 'ws', execution: { startAt: -1 } })).toThrow()
    expect(store.listTodos()).toEqual([todo])
    expect(changes).toEqual([1])
    const input = { title: '安排', startAt: 2000, todoId: todo.id, workspaceId: 'ws', autoExecuteTodo: true }
    expect(() => store.createCalendarEvent({ ...input, workspaceId: 'other' })).toThrow()
    expect(store.listCalendarEvents()).toEqual([])
    const first = store.createCalendarEvent(input)
    const second = store.createCalendarEvent({ ...input, title: '普通日程2' })
    expect(store.getCalendarEvent(first.id)?.autoExecuteTodo).toBe(false)
    store.deleteCalendarEvent(second.id)
    expect(store.getTodo(todo.id)?.execution).toBeUndefined()
    const event = store.createCalendarEvent({ ...input, title: '普通事件', todoPlan: { remind: true, target: { channelId: 'default' } } })
    expect(() => store.createCalendarEvent({ ...input, workspaceId: 'other' })).toThrow()
    const pending = store.getTodo(todo.id)!
    store.recordTodoExecution(pending, 'manual')
    expect(store.getCalendarEvent(event.id)?.autoExecuteTodo).toBe(false)
    expect(store.claimTodoExecution(pending.execution!.id, 3000, 'later')).toBeUndefined()
    for (const patch of [{ execution: null }, { status: 'completed' as const }, { workspaceId: 'other' }]) {
      store.updateTodo({ id: todo.id, status: 'open', execution: { startAt: 3000 } })
      expect(store.updateTodo({ id: todo.id, ...patch })?.execution).toBeUndefined()
    }
    store.updateTodo({ id: todo.id, execution: { startAt: 4000 } })
    store.deleteTodo(todo.id)
    expect(store.listTodoExecutions('pending')).toEqual([])
  }))

  test('isolates Core-owned databases, persists and preserves optimistic conflicts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'profer-planning-store-'))
    const first = createStore(join(dir, 'first.db'))
    const second = createStore(join(dir, 'second.db'))
    try {
      const group = first.createPlanningGroup({ name: 'Tasks', scope: 'todo' })
      const tag = first.createPlanningTag({ name: 'isolated' })
      const todo = first.createTodo({ title: 'First Core only', workspaceId: 'first-workspace', groupId: group.id, tagIds: [tag.id], reminders: [], sessionId: 'first-session' })
      expect(second.listTodos()).toEqual([])
      expect(first.listTodos({ workspaceId: null })).toEqual([])
      const unbound = first.createTodo({ title: 'No workspace', reminders: [] })
      expect(first.listTodos({ workspaceId: null }).map(todo => todo.id)).toEqual([unbound.id])
      expect(second.listPlanningGroups('todo')).toEqual([])
      expect(second.listPlanningTags()).toEqual([])
      expect(first.listTodos({ workspaceId: 'second-workspace' })).toEqual([])
      const updated = first.updateTodo({ id: todo.id, expectedUpdatedAt: todo.updatedAt, status: 'completed' })!
      expect(updated.updatedAt).toBeGreaterThan(todo.updatedAt)
      expect(() => first.updateTodo({ id: todo.id, expectedUpdatedAt: todo.updatedAt, title: 'stale' })).toThrow()
      const event = first.createCalendarEvent({ title: 'First Core calendar', startAt: 2000, endAt: 3000, todoId: todo.id, reminders: [] })
      first.closePlanningDatabase()
      expect(first.getTodo(todo.id)).toMatchObject({ status: 'completed', tags: [{ id: tag.id }] })
      expect(first.getTodo(todo.id)?.sessionLinks.map(item => item.sessionId)).toEqual(['first-session'])
      expect(first.listCalendarEvents({ from: 2000, to: 3000 }).map(item => item.id)).toEqual([event.id])
      expect(second.getTodo(todo.id)).toBeUndefined()
      expect(second.listCalendarEvents()).toEqual([])
    } finally {
      first.closePlanningDatabase()
      second.closePlanningDatabase()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
