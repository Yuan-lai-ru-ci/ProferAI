import type { Todo } from '@profer/shared'

export function todoList<T extends Pick<Todo, 'id' | 'workspaceId' | 'status' | 'arrangement' | 'dueAt'>>(
  items: readonly T[], scope: string, dayStart: number,
) {
  const todayEnd = new Date(dayStart).setHours(23, 59, 59, 999)
  const weekEnd = new Date(dayStart).setHours(8 * 24, 0, 0, -1)
  const todos = [...new Map(items.map(todo => [todo.id, todo])).values()]
    .filter(todo => scope === 'all' || (todo.workspaceId ?? 'inbox') === scope)
  const openTodos = todos.filter(todo => todo.status === 'open')
  const today: T[] = []
  const upcoming: T[] = []
  let next: { todo: T; at: number; kind: '开始' | '截止' } | undefined
  for (const todo of openTodos) {
    const start = todo.arrangement?.startAt
    const due = todo.dueAt
    // 逾期截止继续留在今天，过去的开始时间不滚入今天。
    const planned = start !== undefined && start >= dayStart ? start : undefined
    const at = Math.min(planned ?? Infinity, due ?? Infinity)
    if (at <= todayEnd) today.push(todo)
    if ([planned, due].some(time => time !== undefined && time > todayEnd && time <= weekEnd)) upcoming.push(todo)
    if (at < (next?.at ?? Infinity)) next = { todo, at, kind: at === planned ? '开始' : '截止' }
  }
  return { todos, openTodos, today, upcoming, todayEnd, next }
}
