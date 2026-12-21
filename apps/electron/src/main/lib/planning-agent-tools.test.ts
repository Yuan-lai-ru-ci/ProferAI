import { expect, mock, test } from 'bun:test'

mock.module('./planning-agent-operations', () => ({
  createPlanningTodo: mock(async () => ({ id: 'created', title: 'Created' })),
  getPlanningTodo: mock(async () => ({ id: 'todo-1', title: 'Todo', updatedAt: 10 })),
  listPlanningTodos: mock(async () => []),
  updatePlanningTodo: mock(async () => ({ id: 'todo-1', title: 'Updated', updatedAt: 11 })),
  createPlanningCalendarEvent: mock(async () => ({ id: 'event-1', title: 'Event', startAt: 10, allDay: false })),
  getPlanningCalendarEvent: mock(async () => ({ id: 'event-1', title: 'Event', startAt: 10, allDay: false, updatedAt: 10 })),
  listPlanningCalendarEvents: mock(async () => []),
  updatePlanningCalendarEvent: mock(async () => ({ id: 'event-1', title: 'Updated event', startAt: 10, allDay: false, updatedAt: 11 })),
  deletePlanningCalendarEvent: mock(async () => true),
}))

const { buildPiPlanningTools } = await import('./adapters/pi-builtin-tools')
const sdk = await import('@earendil-works/pi-coding-agent')
function names(disabledTools?: string[]) {
  return buildPiPlanningTools(sdk, { sessionId: 'pi-planning-test', disabledTools })
    .map(tool => tool.name.replace('mcp__planning__', ''))
}

test('Pi exposes Todo and local calendar tools', () => {
  expect(names()).toEqual([
    'list_todos',
    'get_todo',
    'create_todo',
    'update_todo',
    'list_calendar_events',
    'get_calendar_event',
    'create_calendar_event',
    'update_calendar_event',
    'delete_calendar_event',
  ])
})

test('Pi planning applies disabledTools filtering', () => {
  expect(names(['create_todo', 'delete_calendar_event'])).toEqual([
    'list_todos',
    'get_todo',
    'update_todo',
    'list_calendar_events',
    'get_calendar_event',
    'create_calendar_event',
    'update_calendar_event',
  ])
})
