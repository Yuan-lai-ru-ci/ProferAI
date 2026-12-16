import type { Todo } from '@profer/shared'

export async function openPlanningSession(todo: Todo, sessionId: string): Promise<void> {
  await window.electronAPI.openTodoSession(todo.id, sessionId)
}
