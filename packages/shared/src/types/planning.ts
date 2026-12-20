import { isExecutionModelRoute } from './execution-preferences'

/** 本地任务与日程（Planning）类型。Todo 与日程分别持久化，Automation 保持独立。 */

export type TodoStatus = 'open' | 'completed'
export type TodoPriority = 'low' | 'medium' | 'high'
/** Todo 与日程分组独立存储；同名分组允许分别存在。 */
export type PlanningGroupScope = 'todo' | 'calendar'
export type PlanningReminderTargetType = 'todo' | 'calendar_event'
export type PlanningReminderStatus = 'pending' | 'acknowledged' | 'completed'
/** 标识提醒是否由目标计划时间自动生成，供改期时安全同步。 */
export type PlanningReminderOrigin = 'manual' | 'todo_due_at'

/** 日程编辑基于此错误文案识别并提示跨窗口并发冲突。 */
export const PLANNING_CONFLICT_ERROR = '日程已被其他窗口修改，请重新加载后再试'

/** planning:changed 的资源级失效通知，避免所有窗口重复拉取完整快照。 */
export type PlanningChangeResource = 'todos' | 'calendar_events' | 'todo_groups' | 'calendar_groups' | 'tags' | 'reminders'

export interface PlanningChange {
  resources: PlanningChangeResource[]
}

export interface PlanningGroup {
  id: string
  /** 分组归属；Todo 与日程不能互相引用。 */
  scope: PlanningGroupScope
  name: string
  color?: string
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface PlanningTag {
  id: string
  name: string
  color?: string
  createdAt: number
  updatedAt: number
}

/** 提醒本体独立持久化；未确认的提醒会作为应用内常驻通知显示。 */
/** 一个 Agent Session 与 Todo 的去重关联；不保存对话正文或字段级审计。 */
export interface TodoSessionLink {
  sessionId: string
  firstTouchedAt: number
  lastTouchedAt: number
}

export interface PlanningReminder {
  id: string
  targetType: PlanningReminderTargetType
  targetId: string
  triggerAt: number
  snoozedUntil?: number
  status: PlanningReminderStatus
  origin: PlanningReminderOrigin
  acknowledgedAt?: number
  lastNotifiedAt?: number
  createdAt: number
  updatedAt: number
}

/** 常驻提醒 UI 所需的目标摘要，避免渲染端自行拼接数据库关系。 */
export interface ActivePlanningReminder extends PlanningReminder {
  targetTitle: string
  group?: PlanningGroup
  tags: PlanningTag[]
}

/** 只允许用户指定执行时刻与会话配置，执行身份和结果均由宿主生成。 */
export type TodoExecutionTarget = Pick<StartTodoAgentInput,
  'targetSessionId' | 'agentRuntime' | 'presetId' | 'childModelPolicy' | 'channelId' | 'modelId'>
export interface TodoExecutionInput {
  startAt: number
  target?: TodoExecutionTarget
}
export interface TodoExecutionResult {
  summary?: string
  status: 'succeeded' | 'failed' | 'missed' | 'interrupted' | 'blocked'
  error?: string
  finishedAt: number
}
export interface TodoExecution {
  summary?: string
  waitingForUser?: boolean
  id: string
  todoId: string
  workspaceId: string
  startAt: number
  eventId?: string
  target: TodoExecutionTarget
  status: 'pending' | 'running' | TodoExecutionResult['status']
  sessionId?: string
  runId?: string
  error?: string
  finishedAt?: number
}

/** 只在本次执行开始之后提醒；用户重试时，不沿用已经过期的时间预算。 */
export function resolveTodoWrapUp(startAt: number, endAt?: number, dueAt?: number): { at: number; reason: 'end' | 'due' } | undefined {
  const end = endAt !== undefined && endAt > startAt ? endAt : undefined
  if (dueAt !== undefined && dueAt > startAt && (end === undefined || dueAt <= end)) return { at: dueAt, reason: 'due' }
  return end === undefined ? undefined : { at: end, reason: 'end' }
}

/** 有日程来源时，时间和版本均从关联日程投影。 */
export interface TodoArrangement {
  startAt: number
  endAt?: number
  eventId?: string
  eventUpdatedAt?: number
  remind: boolean
}

/** 日历主动安排待办。普通 todoId 仅表示关联。 */
export interface CalendarTodoPlan {
  expectedUpdatedAt?: number
  create?: Pick<CreateTodoInput, 'title' | 'notes' | 'workspaceId' | 'dueAt'>
  remind: boolean
  target?: TodoExecutionTarget
}

export interface Todo {
  arrangement?: TodoArrangement
  lastExecution?: TodoExecution
  execution?: TodoExecution
  id: string
  /** 团队规划记录的协作字段；个人 SQLite 记录保持未定义。 */
  assigneeId?: string
  createdBy?: string
  updatedBy?: string
  version?: number
  title: string
  notes?: string
  status: TodoStatus
  priority: TodoPriority
  dueAt?: number
  groupId?: string
  group?: PlanningGroup
  tags: PlanningTag[]
  reminders: PlanningReminder[]
  /** 仅由 Agent 成功创建或更新 Todo 时写入，按 Session 去重。 */
  sessionLinks: TodoSessionLink[]
  /** 最后一次明确的处理目标，独立于编辑历史。 */
  lastExecutionSessionId?: string
  workspaceId?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface CalendarEvent {
  id: string
  /** 团队规划记录的协作字段；个人 SQLite 记录保持未定义。 */
  assigneeId?: string
  createdBy?: string
  updatedBy?: string
  version?: number
  title: string
  notes?: string
  startAt: number
  endAt?: number
  allDay: boolean
  groupId?: string
  group?: PlanningGroup
  tags: PlanningTag[]
  reminders: PlanningReminder[]
  workspaceId?: string
  todoId?: string
  /** 用户明确授权日程开始时运行关联 Todo；旧日程缺省为关闭。 */
  autoExecuteTodo?: boolean
  /** 已生成的日程自动执行 Automation ID。 */
  autoExecuteAutomationId?: string
  createdAt: number
  updatedAt: number
}

/** Todo 列表的可选范围；未传入时保持完整列表的既有行为。 */
export interface TodoListQuery {
  status?: TodoStatus
  dueBefore?: number
  limit?: number
  /** Agent/团队规划读取时限定到指定工作区；个人规划未传入时保持完整列表行为。 */
  workspaceId?: string
}

/** 日程列表的可选时间范围；未传入时保持完整列表的既有行为。 */
export interface CalendarEventListQuery {
  from?: number
  to?: number
  limit?: number
}

export interface CreatePlanningReminderInput {
  triggerAt: number
}

export interface CreateTodoInput {
  arrangement?: TodoArrangement | null
  execution?: TodoExecutionInput
  title: string
  notes?: string
  priority?: TodoPriority
  dueAt?: number
  groupId?: string
  tagIds?: string[]
  reminders?: CreatePlanningReminderInput[]
  /** 创建来源的 Agent Session；仅应用内部创建时使用，并自动写入关联。 */
  sessionId?: string
  workspaceId?: string
  /** 团队规划中的单一负责人；个人规划忽略。 */
  assigneeId?: string
}

export interface StartTodoAgentInput {
  targetSessionId?: string
  agentRuntime?: import('./agent-provider').AgentRuntime
  presetId?: string
  childModelPolicy?: import('./agent').ChildModelPolicy
  todoId: string
  /** 用户在项目选择器中确认的执行项目。 */
  workspaceId: string
  /** 用于主进程原子校验，避免跨窗口修改后以旧项目启动。 */
  expectedUpdatedAt: number
  channelId: string
  modelId?: string
}

export interface StartTodoAgentResult {
  todo: Todo
  session: import('./agent').AgentSessionMeta
}

/** 独立规划窗口请求主窗口打开并自动启动 Todo Agent 的跨窗口激活载荷。 */
export interface TodoAgentSessionActivation {
  todo: Todo
  session: import('./agent').AgentSessionMeta
}

export interface UpdateTodoInput {
  arrangement?: TodoArrangement | null
  /** 用户明确请求立即领取，保留原来的日历时段。 */
  runNow?: boolean
  /** 未传则保持安排；null 撤销尚未开始的执行。 */
  execution?: TodoExecutionInput | null
  id: string
  title?: string
  notes?: string
  priority?: TodoPriority
  dueAt?: number | null
  groupId?: string | null
  tagIds?: string[]
  workspaceId?: string | null
  /** 团队规划中的单一负责人；传 null/undefined 表示取消指派。 */
  assigneeId?: string | null
  /** 可选版本号，用于拒绝跨窗口的旧草稿覆盖。 */
  expectedUpdatedAt?: number
  status?: TodoStatus
}

export interface CreateCalendarEventInput {
  todoPlan?: CalendarTodoPlan
  title: string
  notes?: string
  startAt: number
  endAt?: number
  allDay?: boolean
  groupId?: string
  tagIds?: string[]
  reminders?: CreatePlanningReminderInput[]
  workspaceId?: string
  todoId?: string
  autoExecuteTodo?: boolean
  /** 团队规划中的单一负责人；个人规划忽略。 */
  assigneeId?: string
}

export interface UpdateCalendarEventInput {
  todoPlan?: CalendarTodoPlan
  id: string
  title?: string
  notes?: string
  startAt?: number
  endAt?: number | null
  allDay?: boolean
  groupId?: string | null
  tagIds?: string[]
  workspaceId?: string | null
  todoId?: string | null
  autoExecuteTodo?: boolean
  /** 团队规划中的单一负责人；传 null/undefined 表示取消指派。 */
  assigneeId?: string | null
  /** 详情面板保存时携带的版本号，用于拒绝跨窗口的旧草稿覆盖。 */
  expectedUpdatedAt?: number
}

export interface CreatePlanningGroupInput {
  /** 团队模式时由主进程路由到 Team Server。 */
  workspaceId?: string
  scope: PlanningGroupScope
  name: string
  color?: string
  sortOrder?: number
}

export interface UpdatePlanningGroupInput {
  /** 团队模式时由主进程路由到 Team Server。 */
  workspaceId?: string
  id: string
  /** 作为要更新分组的归属选择器，不能借此移动分组。 */
  scope: PlanningGroupScope
  name?: string
  color?: string | null
  sortOrder?: number
}

export interface CreatePlanningTagInput {
  /** 团队模式时由主进程路由到 Team Server。 */
  workspaceId?: string
  name: string
  color?: string
}

export interface UpdatePlanningTagInput {
  /** 团队模式时由主进程路由到 Team Server。 */
  workspaceId?: string
  id: string
  name?: string
  color?: string | null
}

export interface CreatePlanningReminderRequest extends CreatePlanningReminderInput {
  targetType: PlanningReminderTargetType
  targetId: string
}


export interface SnoozePlanningReminderInput {
  id: string
  minutes: number
}

/** Pi Agent 成功修改本地规划数据后，供对应 Agent 会话展示即时反馈。 */
export interface PlanningAgentOperation {
  sessionId: string
  target: 'todo' | 'calendar_event'
  action: 'created' | 'updated' | 'deleted'
  title: string
}

export const PLANNING_IPC_CHANNELS = {
  LIST_TODOS: 'planning:list-todos',
  CREATE_TODO: 'planning:create-todo',
  /** 原子地确认 Todo 项目归属并创建对应 Agent 会话。 */
  START_TODO_AGENT: 'planning:start-todo-agent',
  OPEN_TODO_SESSION: 'planning:open-todo-session',
  TODO_AGENT_SESSION_READY: 'planning:todo-agent-session-ready',
  UPDATE_TODO: 'planning:update-todo',
  DELETE_TODO: 'planning:delete-todo',
  LIST_CALENDAR_EVENTS: 'planning:list-calendar-events',
  CREATE_CALENDAR_EVENT: 'planning:create-calendar-event',
  UPDATE_CALENDAR_EVENT: 'planning:update-calendar-event',
  DELETE_CALENDAR_EVENT: 'planning:delete-calendar-event',
  LIST_GROUPS: 'planning:list-groups',
  CREATE_GROUP: 'planning:create-group',
  UPDATE_GROUP: 'planning:update-group',
  DELETE_GROUP: 'planning:delete-group',
  LIST_TAGS: 'planning:list-tags',
  CREATE_TAG: 'planning:create-tag',
  UPDATE_TAG: 'planning:update-tag',
  DELETE_TAG: 'planning:delete-tag',
  LIST_ACTIVE_REMINDERS: 'planning:list-active-reminders',
  ACKNOWLEDGE_REMINDER: 'planning:acknowledge-reminder',
  SNOOZE_REMINDER: 'planning:snooze-reminder',
  REMINDER_DUE: 'planning:reminder-due',
  /** 打开或聚焦单例独立规划窗口。 */
  OPEN_WINDOW: 'planning:open-window',
  CHANGED: 'planning:changed',
  AGENT_OPERATION: 'planning:agent-operation',
} as const

/** 显式继续只接受普通、同区、未漂移的交互会话。 */
export function assertTodoTarget(input: StartTodoAgentInput, session: import('./agent').AgentSessionMeta | undefined, busy: boolean): asserts session is import('./agent').AgentSessionMeta {
  if (!session || session.id !== input.targetSessionId || session.workspaceId !== input.workspaceId
    || session.draft || session.archived || session.sourceDelegationId || session.parentSessionId
    || (session.sourceAutomationId && !session.automationGraduated)) throw new Error('目标会话已不可用，请重新选择')
  if (busy) throw new Error('目标会话正在运行，请稍后再试')
  if (session.channelId !== input.channelId || session.modelId !== input.modelId
    || (input.agentRuntime && (session.agentRuntime ?? 'claude') !== input.agentRuntime)
    || (input.presetId && input.presetId !== session.presetId)) throw new Error('目标会话的执行配置已变化，请刷新后重试')
}

/** 桌面 IPC 和 Core 共享约束，拒绝把旧投影（含状态、运行 ID）当作新授权。 */
export function assertTodoExecutionInput(value: unknown): asserts value is TodoExecutionInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'startAt' && key !== 'target')) throw new Error('Todo 执行安排无效')
  const { startAt, target } = value as Partial<TodoExecutionInput>
  if (typeof startAt !== 'number' || !Number.isSafeInteger(startAt) || startAt <= 0 || startAt > 8.64e15) throw new Error('Todo 开始时间无效')
  if (target === undefined) return
  const fields = ['targetSessionId', 'agentRuntime', 'presetId', 'channelId', 'modelId', 'childModelPolicy']
  if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some(key => !fields.includes(key))
    || typeof target.channelId !== 'string' || !target.channelId.trim()
    || [target.targetSessionId, target.presetId, target.modelId].some(id => id !== undefined && (typeof id !== 'string' || !id.trim()))
    || (target.agentRuntime !== undefined && target.agentRuntime !== 'claude' && target.agentRuntime !== 'pi')) throw new Error('Todo 执行目标无效')
  const child = target.childModelPolicy
  if (child !== undefined && (!child || target.targetSessionId || (child.mode !== 'parent'
    && (child.mode !== 'fixed' || !isExecutionModelRoute(child.route))))) throw new Error('Todo 子代理模型无效')
}
