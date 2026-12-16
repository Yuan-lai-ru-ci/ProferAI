import { resolveExecutionPreferences, assertTodoTarget, isExecutionModelRoute, type Todo, type TodoExecutionTarget, PLANNING_CONFLICT_ERROR, type StartTodoAgentInput } from '@profer/shared'
import type { CoreAgentRuntime } from './runtime'

const OPERATIONS = new Set([
  'startTodoAgent',
  'listTodos', 'getTodo', 'createTodo', 'updateTodo', 'deleteTodo',
  'listCalendarEvents', 'getCalendarEvent', 'createCalendarEvent', 'updateCalendarEvent', 'deleteCalendarEvent',
  'listPlanningGroups', 'createPlanningGroup', 'updatePlanningGroup', 'deletePlanningGroup',
  'listPlanningTags', 'createPlanningTag', 'updatePlanningTag', 'deletePlanningTag',
  'listActivePlanningReminders', 'acknowledgePlanningReminder', 'snoozePlanningReminder',
])

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Planning input must be an object')
  return value as Record<string, unknown>
}
function id(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Planning id is required')
}
function scope(value: unknown): void {
  if (value !== 'todo' && value !== 'calendar') throw new Error('Invalid Planning group scope')
}
function validateInput(input: Record<string, unknown>): void {
  for (const field of ['title', 'name', 'notes', 'color', 'sessionId', 'workspaceId', 'todoId', 'groupId'] as const) {
    const value = input[field]
    if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`Invalid Planning ${field}`)
  }
  for (const field of ['dueAt', 'startAt', 'endAt', 'from', 'to', 'dueBefore', 'expectedUpdatedAt'] as const) {
    const value = input[field]
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) throw new Error(`Invalid Planning ${field}`)
  }
  if (input.priority !== undefined && !['low', 'medium', 'high'].includes(String(input.priority))) throw new Error('Invalid Planning priority')
  if (input.status !== undefined && !['open', 'completed'].includes(String(input.status))) throw new Error('Invalid Planning status')
  if (input.autoExecuteTodo !== undefined && typeof input.autoExecuteTodo !== 'boolean') throw new Error('Invalid autoExecuteTodo')
  if (input.allDay !== undefined && typeof input.allDay !== 'boolean') throw new Error('Invalid Planning allDay')
  if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1)) throw new Error('Invalid Planning limit')
  if (input.tagIds !== undefined && (!Array.isArray(input.tagIds) || input.tagIds.some(value => typeof value !== 'string'))) throw new Error('Invalid Planning tagIds')
  if (input.reminders !== undefined && (!Array.isArray(input.reminders) || input.reminders.some(value => !value || typeof value !== 'object' || typeof value.triggerAt !== 'number' || !Number.isFinite(value.triggerAt) || value.triggerAt <= 0))) throw new Error('Invalid Planning reminders')
  if (typeof input.from === 'number' && typeof input.to === 'number' && input.from > input.to) throw new Error('Invalid Planning date range')
}

export function validateTodoTarget(runtime: CoreAgentRuntime, typed: StartTodoAgentInput) {
  id(typed.channelId)
  if (typed.modelId !== undefined) id(typed.modelId)
  if (typed.agentRuntime !== undefined && typed.agentRuntime !== 'pi' && typed.agentRuntime !== 'claude') throw new Error('无效运行时')
  if (typed.targetSessionId !== undefined) id(typed.targetSessionId)
  if (typed.presetId !== undefined) id(typed.presetId)
  const channel = runtime.listChannelConfigs().find(channel => channel.id === typed.channelId)
  if (!channel || channel.enabled === false) throw new Error('Planning Agent channel not found on this Core')
  if (typed.childModelPolicy !== undefined && typed.childModelPolicy?.mode !== 'parent'
    && (typed.childModelPolicy?.mode !== 'fixed' || !isExecutionModelRoute(typed.childModelPolicy.route))) throw new Error('子代理模型无效')
  const agentRuntime = typed.agentRuntime ?? 'pi'
  if (channel.agentRuntimes && !channel.agentRuntimes.includes(agentRuntime)) throw new Error('运行时不支持该渠道')
  if (channel.models && typed.modelId && !channel.models.some(model => model.id === typed.modelId && model.enabled)) throw new Error('目标模型不可用')
  const target = typed.targetSessionId ? runtime.sessions.getMeta(typed.targetSessionId) : undefined
  if (typed.targetSessionId) assertTodoTarget(typed, target, runtime.coordinator.isRunning(typed.targetSessionId) || !!runtime.coordinator.ownership.getOwner(typed.targetSessionId))
  return target
}

export function prepareTodoSession(runtime: CoreAgentRuntime, todo: Todo, typed: StartTodoAgentInput) {
  const target = validateTodoTarget(runtime, typed)
  const agentRuntime = typed.agentRuntime ?? 'pi'
  const session = target ?? runtime.sessions.create({ title: `处理：${todo.title}`, workspaceId: typed.workspaceId, channelId: typed.channelId, modelId: typed.modelId, runtime: agentRuntime, presetId: typed.presetId })
  if (!target && typed.childModelPolicy) runtime.sessions.updateMeta(session.id, { childModelPolicy: typed.childModelPolicy })
  return session
}

export function resolveTodoTarget(runtime: CoreAgentRuntime, todo: Todo, requested?: TodoExecutionTarget): TodoExecutionTarget {
  const workspace = runtime.workspaces.list().find(item => item.id === todo.workspaceId)
  if (!workspace) throw new Error('请选择有效的 Todo 工作区')
  if (runtime.legacyTodoLinks.conflicts(todo.id, () => runtime.planning.listCalendarEvents())) {
    throw new Error('此待办已关联定时任务，请先关闭原任务并确认执行结果')
  }
  const prefs = resolveExecutionPreferences(runtime.workspaces.getGlobalExecutionPreferences?.()?.preferences, workspace.executionPreferences)
  let target = requested
  if (!target && prefs.todoSession === 'last' && todo.lastExecutionSessionId) {
    const last = runtime.sessions.getMeta(todo.lastExecutionSessionId)
    if (!last?.channelId) throw new Error('上次处理会话不可用，请重新选择')
    target = { targetSessionId: last.id, channelId: last.channelId, modelId: last.modelId, agentRuntime: last.agentRuntime ?? 'claude', presetId: last.presetId }
  }
  target ??= prefs.todoModel
  if (!target?.modelId) throw new Error('请选择可用的 Todo 模型')
  const { targetSessionId, channelId, modelId, agentRuntime, presetId, childModelPolicy } = target
  const session = validateTodoTarget(runtime, { ...target, workspaceId: workspace.id, todoId: todo.id, expectedUpdatedAt: todo.updatedAt })
  return { targetSessionId, channelId, modelId, agentRuntime: agentRuntime ?? (session ? session.agentRuntime ?? 'claude' : 'pi'),
    presetId: presetId ?? session?.presetId, childModelPolicy: session ? undefined : childModelPolicy }
}

/** Fixed operation allowlist. Never expose database lifecycle or arbitrary method invocation. */
export function executeCorePlanningOperation(runtime: CoreAgentRuntime, body: Record<string, unknown>): unknown {
  if (typeof body.operation !== 'string' || !OPERATIONS.has(body.operation)) throw new Error('Unsupported Planning operation')
  const args = body.args === undefined ? [] : body.args
  if (!Array.isArray(args) || args.length > 2) throw new Error('Invalid Planning arguments')
  const operation = body.operation
  if (operation === 'startTodoAgent') {
    const input = object(args[0])
    id(input.todoId)
    id(input.workspaceId)
    id(input.channelId)
    if (input.modelId !== undefined) id(input.modelId)
    validateInput(input)
    if (typeof input.expectedUpdatedAt !== 'number' || !Number.isFinite(input.expectedUpdatedAt) || input.expectedUpdatedAt <= 0) throw new Error('Todo expectedUpdatedAt is required')
    if (!runtime.workspaces.list().some(workspace => workspace.id === input.workspaceId)) throw new Error('Planning workspace not found on this Core')
    const todo = runtime.planning.getTodo(input.todoId)
    if (!todo) throw new Error('Todo not found')
    if (todo.updatedAt !== input.expectedUpdatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
    const typed = input as unknown as StartTodoAgentInput
    if (todo.status !== 'open') throw new Error('待办已完成')
    if (todo.execution?.status === 'running') throw new Error('待办正在执行')
    if (todo.execution?.status === 'pending' && todo.workspaceId !== typed.workspaceId) throw new Error('请先取消原工作区的预约')
    if (todo.workspaceId !== typed.workspaceId) validateTodoTarget(runtime, typed)
    const updated = todo.workspaceId === typed.workspaceId ? todo : runtime.planning.updateTodo({ id: todo.id, workspaceId: typed.workspaceId, expectedUpdatedAt: todo.updatedAt })!
    const session = prepareTodoSession(runtime, updated, typed)
    return { todo: runtime.planning.recordTodoExecution(updated, session.id), session: runtime.sessions.getMeta(session.id) }
  }
  const noArguments = ['listPlanningTags', 'listActivePlanningReminders']
  if (noArguments.includes(operation)) {
    if (args.length) throw new Error('Planning operation takes no arguments')
  } else if (operation === 'listPlanningGroups' || operation === 'deletePlanningGroup') {
    scope(args[0])
    if (operation === 'deletePlanningGroup') id(args[1])
  } else if (operation.startsWith('get') || operation.startsWith('delete') || operation === 'acknowledgePlanningReminder' || operation === 'snoozePlanningReminder') {
    id(args[0])
    if (operation === 'snoozePlanningReminder' && (typeof args[1] !== 'number' || !Number.isFinite(args[1]) || args[1] <= 0)) throw new Error('Invalid Planning snooze duration')
  } else {
    const input = object(args[0] ?? (operation.startsWith('list') ? {} : undefined))
    validateInput(input)
    if (operation.startsWith('update')) id(input.id)
    if (operation.includes('PlanningGroup')) scope(input.scope)
    if (input.workspaceId !== undefined && input.workspaceId !== null && !runtime.workspaces.list().some(workspace => workspace.id === input.workspaceId)) throw new Error('Planning workspace not found on this Core')
    if (input.sessionId !== undefined && input.sessionId !== null && !runtime.sessions.getMeta(String(input.sessionId))) throw new Error('Planning session not found on this Core')
    if (input.sessionId && input.workspaceId && runtime.sessions.getMeta(String(input.sessionId))?.workspaceId !== input.workspaceId) throw new Error('Planning session belongs to another workspace')
  }
  const method = runtime.planning[operation as keyof typeof runtime.planning]
  // All arguments have been checked above; invocation stays behind the fixed protocol allowlist.
  return Reflect.apply(method, runtime.planning, args) ?? null
}
