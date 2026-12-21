import type {
  Automation,
  ChildModelPolicy,
  AutomationNotificationTarget,
  AutomationScheduleType,
  AutomationPermissionMode,
  AutomationSessionMode,
  AgentRuntime,
} from '@profer/shared'
import { AUTOMATION_DEFAULT_PERMISSION_MODE, AUTOMATION_DEFAULT_SESSION_MODE, DEFAULT_AGENT_RUNTIME } from '@profer/shared'

/** 自动任务编辑草稿；无 id 表示创建模式。 */
export interface AutomationDraft {
  id?: string
  scheduledAt?: number
  linkedTodoId?: string
  modelPolicy?: 'fixed' | 'workspace'
  childModelPolicy?: ChildModelPolicy
  childPending?: boolean
  bindingPending?: boolean
  name: string
  prompt: string
  scheduleType: AutomationScheduleType
  intervalMinutes: number
  timeOfDay: string[]
  dayOfWeek: number[]
  dayOfMonth: number[]
  channelId: string
  modelId?: string
  /** 持久化的引擎标记；旧任务缺省时保持 undefined，不归一为 pi，保存前需显式修复。 */
  agentRuntime?: AgentRuntime
  workspaceId?: string
  presetId?: string
  permissionMode: AutomationPermissionMode
  sessionMode: AutomationSessionMode
  /** 仅用于新建表单，手动选择后不再接受异步默认值。 */
  sessionModeSelected?: boolean
  notificationTargets?: AutomationNotificationTarget[]
  sourceSessionId?: string
  boundSessionId?: string
  bindToSession: boolean
  active: boolean
}

/** 创建一个空白草稿（用于「+ 新建」）。 */
export function createEmptyDraft(): AutomationDraft {
  return {
    name: '',
    prompt: '',
    scheduleType: 'interval',
    intervalMinutes: 10,
    timeOfDay: ['09:00'],
    dayOfWeek: [1],
    dayOfMonth: [1],
    channelId: '',
    agentRuntime: DEFAULT_AGENT_RUNTIME,
    permissionMode: AUTOMATION_DEFAULT_PERMISSION_MODE,
    sessionMode: AUTOMATION_DEFAULT_SESSION_MODE,
    bindToSession: false,
    active: true,
  }
}

/** 把持久化任务映射成表单草稿，兼容历史单值调度字段。 */
export function automationToDraft(a: Automation): AutomationDraft {
  return {
    id: a.id,
    scheduledAt: a.scheduledAt,
    linkedTodoId: a.linkedTodoId,
    modelPolicy: a.modelPolicy ?? 'fixed',
    childModelPolicy: a.childModelPolicy,
    name: a.name,
    prompt: a.prompt,
    scheduleType: a.scheduleType,
    intervalMinutes: a.intervalMinutes,
    timeOfDay: Array.isArray(a.timeOfDay) ? a.timeOfDay : (a.timeOfDay ? [a.timeOfDay] : ['09:00']),
    dayOfWeek: Array.isArray(a.dayOfWeek) ? a.dayOfWeek : (a.dayOfWeek !== undefined ? [a.dayOfWeek] : [1]),
    dayOfMonth: Array.isArray(a.dayOfMonth) ? a.dayOfMonth : (a.dayOfMonth !== undefined ? [a.dayOfMonth] : [1]),
    channelId: a.channelId,
    modelId: a.modelId,
    // 旧任务缺省时保真为 undefined：缺省旧任务不可派发，保存需显式修复，不能读入时归一为 pi。
    agentRuntime: a.agentRuntime,
    workspaceId: a.workspaceId,
    presetId: a.presetId,
    permissionMode: a.permissionMode ?? AUTOMATION_DEFAULT_PERMISSION_MODE,
    sessionMode: a.sessionMode ?? AUTOMATION_DEFAULT_SESSION_MODE,
    notificationTargets: a.notificationTargets,
    sourceSessionId: a.sourceSessionId,
    boundSessionId: a.boundSessionId,
    bindToSession: Boolean(a.boundSessionId),
    active: a.active,
  }
}
