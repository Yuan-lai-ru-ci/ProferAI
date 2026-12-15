/** 自动任务表单纯逻辑：校验、保存字段映射与通知目标，不依赖 React 或宿主。 */
import type { AutomationDraft } from './automation-draft'
import type {
  AutomationFeishuNotificationTarget,
  ExecutionPreferences,
  AutomationNotificationTarget,
  CreateAutomationInput,
  AutomationFeishuDestination,
  UpdateAutomationInput,
} from '@profer/shared'

export const sessionLabels = { daily: '按天复用', reuse: '长期续跑', fresh: '每次新建', bind: '指定会话' }

export function applyExecutionDefaults(draft: AutomationDraft, prefs: ExecutionPreferences): AutomationDraft {
  if (draft.bindToSession) return draft
  // 会话策略是创建时的默认值，与模型是否固定无关。
  const sessionMode = draft.id || draft.sessionModeSelected ? draft.sessionMode : prefs.automationSession ?? draft.sessionMode
  const initial = !draft.id && !draft.modelPolicy && !draft.channelId && !draft.modelId
  const follow = draft.modelPolicy === 'workspace' || (initial && prefs.automationModel)
  if (!follow) return sessionMode === draft.sessionMode ? draft : { ...draft, sessionMode }
  const channelId = prefs.automationModel?.channelId ?? ''
  const modelId = prefs.automationModel?.modelId
  if (!initial && draft.sessionMode === sessionMode && draft.channelId === channelId && draft.modelId === modelId) return draft
  return { ...draft, sessionMode, modelPolicy: 'workspace', channelId, modelId }
}

export function requiresConfirmation(draft: AutomationDraft): boolean {
  return !!draft.linkedTodoId && !draft.id
}

export function canAutoSave(draft: AutomationDraft): boolean {
  return !requiresConfirmation(draft) && canPersistDraft(draft)
}

export function canPersistDraft(draft: AutomationDraft): boolean {
  if (draft.childPending) return false
  if (draft.bindToSession && (!draft.boundSessionId || draft.bindingPending)) return false
  if (draft.scheduleType === 'once' && !(draft.scheduledAt && draft.scheduledAt > Date.now())) return false
  return !!(draft.name.trim() && draft.prompt.trim())
}

/** 任务是否具备运行 / 启用所需的最小完整度（模型 + 工作区） */
export function isReadyToRun(draft: AutomationDraft): boolean {
  return listMissingFields(draft).length === 0
}

/** 列出当前还缺哪些必填项（用于"运行一次" Tooltip 与关闭时的 toast 提示） */
export function listMissingFields(draft: AutomationDraft): string[] {
  const missing: string[] = []
  if (!draft.name.trim()) missing.push('任务名称')
  if (!draft.prompt.trim()) missing.push('任务描述')
  if (!draft.channelId || (draft.modelPolicy && !draft.modelId)) missing.push('模型')
  if (!draft.workspaceId) missing.push('工作区')
  if (draft.bindToSession && !draft.boundSessionId) missing.push('目标会话')
  if (draft.childPending) missing.push('子代理模型')
  if (draft.bindingPending) missing.push('会话授权')
  if (draft.scheduleType === 'once' && !(draft.scheduledAt && draft.scheduledAt > Date.now())) missing.push('未来的执行时间')
  return missing
}

export function getDraftSignature(draft: AutomationDraft): string {
  return JSON.stringify({
    id: draft.id ?? '',
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    scheduleType: draft.scheduleType,
    scheduledAt: draft.scheduleType === 'once' ? draft.scheduledAt : undefined,
    linkedTodoId: draft.linkedTodoId,
    modelPolicy: draft.modelPolicy,
    childModelPolicy: draft.childModelPolicy,
    intervalMinutes: draft.intervalMinutes,
    timeOfDay: draft.timeOfDay,
    dayOfWeek: draft.dayOfWeek,
    dayOfMonth: draft.dayOfMonth,
    channelId: draft.channelId,
    modelId: draft.modelId ?? '',
    agentRuntime: draft.agentRuntime,
    workspaceId: draft.workspaceId ?? '',
    permissionMode: draft.permissionMode,
    presetId: draft.presetId ?? '',
    sessionMode: draft.sessionMode,
    bindToSession: draft.bindToSession,
    boundSessionId: draft.boundSessionId ?? '',
    notificationTargets: draft.notificationTargets ?? [],
    active: draft.active,
  })
}

export function draftToCreateInput(draft: AutomationDraft): CreateAutomationInput {
  return {
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    scheduleType: draft.scheduleType,
    scheduledAt: draft.scheduleType === 'once' ? draft.scheduledAt : undefined,
    linkedTodoId: draft.linkedTodoId,
    modelPolicy: draft.modelPolicy,
    childModelPolicy: draft.childModelPolicy,
    intervalMinutes: draft.intervalMinutes,
    timeOfDay: draft.timeOfDay,
    dayOfWeek: draft.dayOfWeek,
    dayOfMonth: draft.dayOfMonth,
    channelId: draft.channelId,
    modelId: draft.modelId,
    agentRuntime: draft.agentRuntime,
    workspaceId: draft.workspaceId,
    permissionMode: draft.permissionMode,
    presetId: draft.presetId,
    sessionMode: draft.sessionMode,
    notificationTargets: draft.notificationTargets,
    sourceSessionId: draft.sourceSessionId,
    boundSessionId: draft.bindToSession ? draft.boundSessionId : undefined,
    active: draft.active,
  }
}

export function draftToUpdateInput(draft: AutomationDraft): UpdateAutomationInput {
  return {
    id: draft.id ?? '',
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    scheduleType: draft.scheduleType,
    scheduledAt: draft.scheduleType === 'once' ? draft.scheduledAt : undefined,
    linkedTodoId: draft.linkedTodoId,
    modelPolicy: draft.modelPolicy,
    childModelPolicy: draft.childModelPolicy ?? null,
    intervalMinutes: draft.intervalMinutes,
    timeOfDay: draft.timeOfDay,
    dayOfWeek: draft.dayOfWeek,
    dayOfMonth: draft.dayOfMonth,
    channelId: draft.channelId,
    modelId: draft.modelId,
    agentRuntime: draft.agentRuntime,
    workspaceId: draft.workspaceId ?? '',
    permissionMode: draft.permissionMode,
    presetId: draft.presetId ?? '',
    sessionMode: draft.sessionMode,
    boundSessionId: draft.bindToSession ? draft.boundSessionId ?? undefined : '',
    notificationTargets: draft.notificationTargets ?? [],
    active: draft.active,
  }
}

export function getFeishuTarget(targets?: AutomationNotificationTarget[]): AutomationFeishuNotificationTarget | undefined {
  return targets?.find((target): target is AutomationFeishuNotificationTarget => target.type === 'feishu')
}

export function getFeishuBindingValue(binding: AutomationFeishuDestination): string {
  return `${binding.botId}::${binding.chatId}`
}

export function formatFeishuBinding(binding: AutomationFeishuDestination): string {
  const name = binding.chatType === 'group'
    ? binding.groupName || '未命名群聊'
    : '飞书单聊'
  return `${name} · ${binding.botId.slice(0, 8)}`
}

export function createFeishuTarget(binding: AutomationFeishuDestination): AutomationFeishuNotificationTarget {
  return {
    type: 'feishu',
    enabled: true,
    trigger: 'always',
    botId: binding.botId,
    chatId: binding.chatId,
  }
}
