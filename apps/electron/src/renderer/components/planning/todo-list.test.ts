import { expect, test } from 'bun:test'
import { todoList } from './todo-list'

const day = (offset: number) => new Date(2026, 2, 8 + offset).getTime()
const open = { id: 'a', status: 'open' } as const
const start = (offset: number) => ({ startAt: day(offset), remind: false })

test('同一 ID 只计一次，跨日开始和截止分别进入对应清单', () => {
  const a = { ...open, arrangement: start(0), dueAt: day(1) - 1 }
  const b = { ...a, id: 'b', dueAt: day(1) }
  const list = todoList([a, a, b, { ...a, id: 'c', status: 'completed' }], 'all', day(0))
  expect(list.today).toEqual([a, b])
  expect(list.upcoming).toEqual([b])
  expect(list.openTodos).toHaveLength(2)
  expect(list.next).toEqual({ todo: a, at: day(0), kind: '开始' })
})

test('忽略昨日开始，保留逾期截止，未来按本地自然日计算到第七天结束', () => {
  const a = { ...open, arrangement: start(-1) }
  const b = { ...a, id: 'b', dueAt: day(-1) }
  const c = { ...open, id: 'c', arrangement: start(7), dueAt: day(8) - 1 }
  const list = todoList([a, b, c, { ...open, id: 'd', arrangement: start(8) }], 'all', day(0))
  expect(list.today).toEqual([b])
  expect(list.upcoming).toEqual([c])
  expect(list.next?.kind).toBe('截止')
})

test('概览与清单使用同一个工作区和收件箱范围', () => {
  const a = { ...open, workspaceId: 'p', arrangement: start(1) }
  const b = { ...open, id: 'b', dueAt: day(0) }
  expect(todoList([a, b], 'p', day(0)).next?.todo).toBe(a)
  expect(todoList([a, b], 'inbox', day(0)).todos).toEqual([b])
})
