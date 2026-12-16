import type { Automation, AutomationTriggerRecord, CalendarEvent } from '@profer/shared'

/** 由旧任务宿主在加载与写入时维护，Planning 保存和唤醒不读取任务库。 */
export class LegacyTodoLinks {
  private todos = new Set<string>()
  private events = new Set<string>()
  private active = new Set<string>()

  replace(index: { automations: readonly Pick<Automation, 'id' | 'active' | 'linkedTodoId' | 'linkedCalendarEventId'>[]; triggers?: readonly Pick<AutomationTriggerRecord, 'automationId' | 'status'>[] }): void {
    this.todos.clear()
    this.events.clear()
    this.active.clear()
    for (const trigger of index.triggers ?? []) {
      if (['running', 'queued', 'blocked', 'interrupted'].includes(trigger.status)) this.active.add(trigger.automationId)
    }
    for (const task of index.automations) {
      if (!task.active && !this.active.has(task.id)) continue
      this.active.add(task.id)
      if (task.linkedTodoId) this.todos.add(task.linkedTodoId)
      if (task.linkedCalendarEventId) this.events.add(task.linkedCalendarEventId)
    }
  }

  conflicts(todoId: string, events: () => CalendarEvent[]): boolean {
    return this.todos.has(todoId) || (this.active.size > 0 && events().some(event => event.todoId === todoId &&
      (this.events.has(event.id) || !!event.autoExecuteAutomationId && this.active.has(event.autoExecuteAutomationId))))
  }
}
