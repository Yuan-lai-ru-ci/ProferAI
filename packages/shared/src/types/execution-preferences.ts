/** 模型 ID 只在所属渠道内有意义。 */
export interface ExecutionModelRoute {
  channelId: string
  modelId: string
}
export type ChildModelPolicy = { mode: 'parent' } | { mode: 'fixed'; route: ExecutionModelRoute }
export interface ExecutionPreferences {
  automationModel?: ExecutionModelRoute
  todoModel?: ExecutionModelRoute
  childModel?: ExecutionModelRoute
  automationSession?: 'daily' | 'reuse' | 'fresh'
  todoSession?: 'last' | 'fresh'
}
/** 工作区缺省字段继承全局；null 显式使用系统行为，不能被全局值覆盖。 */
export type WorkspaceExecutionPreferences = {
  [K in keyof ExecutionPreferences]: ExecutionPreferences[K] | null
}

export interface GlobalExecutionPreferencesSnapshot {
  preferences: ExecutionPreferences
  updatedAt: number
}

const modelKeys = ['automationModel', 'todoModel', 'childModel'] as const

/** 返回值只用于执行和展示，不回写工作区，避免把继承的值固定下来。 */
export function resolveExecutionPreferences(
  global: ExecutionPreferences = {}, workspace: WorkspaceExecutionPreferences = {},
): ExecutionPreferences {
  const pick = <K extends keyof ExecutionPreferences>(key: K) =>
    workspace[key] === undefined ? global[key] : workspace[key]
  const result: ExecutionPreferences = {
    automationSession: pick('automationSession') ?? 'daily',
    todoSession: pick('todoSession') ?? 'last',
  }
  for (const key of modelKeys) {
    const route = pick(key)
    if (route) result[key] = route
  }
  return result
}

export interface AgentWorkspaceUpdate {
  name?: string
  archived?: boolean
  executionPreferences?: WorkspaceExecutionPreferences
  expectedUpdatedAt?: number
}

export function isExecutionModelRoute(value: unknown): value is ExecutionModelRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const route = value as Partial<ExecutionModelRoute>
  return typeof route.channelId === 'string' && !!route.channelId.trim()
    && typeof route.modelId === 'string' && !!route.modelId.trim()
}

/** IPC、Core HTTP 共用。只接受完整模型对，不保存渠道凭据等额外字段。 */
export function parseExecutionPreferences(value: unknown): WorkspaceExecutionPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('执行偏好无效')
  const input = value as Record<string, unknown>
  const result: WorkspaceExecutionPreferences = {}
  for (const key of modelKeys) {
    const route = input[key]
    if (route === undefined) continue
    if (route === null) {
      result[key] = null
      continue
    }
    if (!isExecutionModelRoute(route)) throw new Error('需要同时选择渠道和模型')
    result[key] = { channelId: route.channelId.trim(), modelId: route.modelId.trim() }
  }
  const { automationSession, todoSession } = input
  if (automationSession !== undefined) {
    if (automationSession !== null && automationSession !== 'daily' && automationSession !== 'reuse' && automationSession !== 'fresh') throw new Error('定时任务会话策略无效')
    result.automationSession = automationSession
  }
  if (todoSession !== undefined) {
    if (todoSession !== null && todoSession !== 'last' && todoSession !== 'fresh') throw new Error('Todo 会话策略无效')
    result.todoSession = todoSession
  }
  return result
}

/** 全局层没有可继承的上级，恢复默认直接移除相应字段。 */
export function parseGlobalExecutionPreferences(value: unknown): ExecutionPreferences {
  const parsed = parseExecutionPreferences(value)
  if (!isGlobalPreferences(parsed)) throw new Error('全局执行偏好不支持空值，请移除对应字段')
  return parsed
}

function isGlobalPreferences(value: WorkspaceExecutionPreferences): value is ExecutionPreferences {
  return !Object.values(value).includes(null)
}
