/** Desktop Planning adapter. The SQL store is host-neutral; paths remain desktop-owned here. */
import { createPlanningStore, type PlanningSqliteDatabase } from '@profer/session-store'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getCurrentCoreTargetId } from './core-target-service'
import { getPlanningDatabasePath } from './config-paths'
import type { createTodoScheduler } from '@profer/agent-runtime'

let scheduler: ReturnType<typeof createTodoScheduler> | undefined

const store = createPlanningStore({
  databasePath: getPlanningDatabasePath,
  onTodoExecutionClosed: id => {
    const { listAutomations, updateAutomation } = require('./automation-manager') as typeof import('./automation-manager')
    const linked = listAutomations().filter(task => (task.linkedTodoId === id || task.linkedCalendarEventId && getCalendarEvent(task.linkedCalendarEventId)?.todoId === id) && task.active)
    for (const task of linked) updateAutomation({ id: task.id, active: false })
    if (linked.length) (require('./automation-scheduler') as typeof import('./automation-scheduler')).broadcastChanged()
  },
  resolveTodoExecutionTarget: (todo, requested) => {
    const execution = require('./planning-todo-execution') as typeof import('./planning-todo-execution')
    return execution.resolveDesktopTodoTarget(todo, requested)
  },
  onTodoExecutionChanged: () => {
    scheduler?.refresh()
    const { broadcastPlanningChanged } = require('./planning-events') as typeof import('./planning-events')
    broadcastPlanningChanged(['todos', 'calendar_events'])
  },
  onCalendarEventDeleted: event => {
    if (!event.autoExecuteAutomationId) return
    const { getAutomation, updateAutomation } = require('./automation-manager') as typeof import('./automation-manager')
    const previous = getAutomation(event.autoExecuteAutomationId)
    if (previous?.active && (previous.runCount ?? 0) === 0 && !previous.pendingTriggers?.some(trigger => trigger.status === 'running' || trigger.status === 'interrupted')) {
      updateAutomation({ id: previous.id, active: false })
      ;(require('./automation-scheduler') as typeof import('./automation-scheduler')).broadcastChanged()
    }
  },
  openDatabase(path) {
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => PlanningSqliteDatabase }
    return new DatabaseSync(path)
  },
})

const coreOwnsPlanning = (): boolean => localCoreOwnsBusinessData() || getCurrentCoreTargetId() !== 'local'

// 宿主提醒轮询不再领取 Core 的业务提醒；Core 事件负责通知，桌面不二次决策。
const desktopStore = new Proxy(store, {
  get(target, property, receiver) {
    const value: unknown = Reflect.get(target, property, receiver)
    if (typeof value !== 'function') return value
    return (...args: unknown[]): unknown => {
      if (coreOwnsPlanning() && property !== 'closePlanningDatabase') {
        if (property === 'claimDuePlanningReminders') return []
        throw new Error('CORE_PLANNING_OWNED: 任务/日程已由 Core 接管，请通过 Core 操作')
      }
      return Reflect.apply(value, target, args)
    }
  },
})

export const {
  closePlanningDatabase,
  reloadPlanningDatabase,
  listPlanningGroups,
  createPlanningGroup,
  updatePlanningGroup,
  deletePlanningGroup,
  listPlanningTags,
  createPlanningTag,
  updatePlanningTag,
  deletePlanningTag,
  listTodos,
  getTodo,
  recordTodoExecution,
  listTodoExecutions,
  claimTodoExecution,
  bindTodoExecution,
  setTodoExecutionWaiting,
  finishTodoExecution,
  touchTodoSession,
  createTodo,
  updateTodo,
  deleteTodo,
  listCalendarEvents,
  getCalendarEvent,
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
  createPlanningReminder,
  deletePlanningReminder,
  updatePlanningReminder,
  acknowledgePlanningReminder,
  snoozePlanningReminder,
  listActivePlanningReminders,
  claimDuePlanningReminders,
} = desktopStore

// 与提醒共享生命周期。远端期间不访问本机库；切回后重新对账并装载下一次唤醒。
export function checkDesktopTodoExecutions(): void {
  if (coreOwnsPlanning()) {
    scheduler?.refresh()
    return
  }
  if (scheduler) return scheduler.tick()
  const { createTodoScheduler } = require('@profer/agent-runtime') as typeof import('@profer/agent-runtime')
  const { desktopTodoExecution } = require('./planning-todo-execution') as typeof import('./planning-todo-execution')
  scheduler = createTodoScheduler({ store: desktopStore, ownsPlanning: () => !coreOwnsPlanning(), ...desktopTodoExecution })
  scheduler.start()
}

export function stopDesktopTodoExecutions(): void {
  scheduler?.dispose()
  scheduler = undefined
}
