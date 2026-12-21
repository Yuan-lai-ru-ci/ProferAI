import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { AgentExecutionRejectedError, assertPiExecution, isChannelEnabledForRuntime, isProferPermissionMode, normalizeAgentPresetReference, type AgentSessionMeta } from '@profer/shared'
import type { CoreAgentRuntime } from './runtime'
import type { CoreChannelConfig, CoreConfig } from './config'
import { reference as validatePresetReference } from './resource-preset-validation'
import { resolveCorePreset } from './preset-resources'

export interface CoreConfiguredSessionInput {
  title?: string
  workspaceId?: string
  channelId?: string
  modelId?: string
  runtime?: 'claude' | 'pi'
  presetId?: string
  presetReference?: AgentSessionMeta['presetReference']
  permissionMode?: AgentSessionMeta['permissionMode']
}

/**
 * Core 渠道是否可用于 Pi Agent。
 * `isChannelEnabledForRuntime` 以 `channel.enabled` 真值判启停；Core 渠道的 `enabled` 是可选的，
 * 缺省等同于启用（旧语义 `enabled !== false`），所以缺省时补成 true 再交给共享判据。
 */
function isPiChannel(channel: Pick<CoreChannelConfig, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>): boolean {
  return isChannelEnabledForRuntime({ ...channel, enabled: channel.enabled !== false }, 'pi')
}

/** 在所属Core内解析默认配置；显式错误选择拒绝，绝不从桌面默认值猜测。 */
export function configuredSessionInput(config: CoreConfig, runtime: Pick<CoreAgentRuntime, 'workspaces' | 'listChannelConfigs'>, input: CoreConfiguredSessionInput, accountDefaults?: { agentChannelId?: string; agentModelId?: string }) {
  for (const field of ['title', 'workspaceId', 'channelId', 'modelId', 'presetId'] as const) {
    if (input[field] !== undefined && (typeof input[field] !== 'string' || !input[field]!.trim())) throw new Error(`会话创建字段无效：${field}`)
  }
  if (input.title && input.title.length > 200) throw new Error('会话标题过长')
  // 新建配置：只在 Pi 单引擎下建会话。显式请求的原始值（含 null/空串/旧 claude）直接拒绝，不先归一；
  // 省略 runtime 表示新建，不套用 settings 里遗留的旧引擎偏好，也不改写该偏好。
  const requestedRuntime = (input as { runtime?: unknown }).runtime
  try {
    assertPiExecution(requestedRuntime)
  } catch (error) {
    // Core HTTP 只回显 message；保留文案，不把内部错误类泄漏给客户端。
    if (error instanceof AgentExecutionRejectedError) throw new Error(error.message)
    throw error
  }
  if (input.permissionMode !== undefined && !isProferPermissionMode(input.permissionMode)) throw new Error('无效的权限模式')
  const path = join(config.configDir, 'settings.json')
  const settings: { agentRuntime?: unknown; agentChannelId?: unknown; agentModelId?: unknown } = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const engine = 'pi' as const
  if (!input.workspaceId) throw new Error('会话必须显式指定Core工作区')
  const workspace = input.workspaceId ? runtime.workspaces.list().find(item => item.id === input.workspaceId) : undefined
  if (input.workspaceId && !workspace) throw new Error('Core工作区不存在')
  if (workspace?.storageMode === 'project') {
    if (!workspace.rootPath || !isAbsolute(workspace.rootPath)) throw new Error('Core项目工作区根目录无效')
    let stats
    try { stats = statSync(workspace.rootPath) } catch { throw new Error('Core项目工作区根目录不存在') }
    if (!stats.isDirectory()) throw new Error('Core项目工作区根路径不是目录')
  }
  // 复用共享 Pi 渠道判据：缺失 agentRuntimes 按 provider 推导；enabled 可选的 Core 渠道缺省视为启用（旧语义）。
  const available = runtime.listChannelConfigs().filter(channel => isPiChannel(channel))
  const configuredChannel = input.channelId ?? accountDefaults?.agentChannelId ?? (typeof settings.agentChannelId === 'string' ? settings.agentChannelId : undefined)
  // 明确指定或持久化了首选渠道就只用它：不可用/Pi 不支持（如 Claude-only、已停用）时拒绝，不静默换到首个可用渠道。
  // 只有完全没有首选渠道时才取首个可用渠道。
  const channel = configuredChannel !== undefined
    ? available.find(item => item.id === configuredChannel)
    : available[0]
  if (!channel) throw new Error('Core没有可用的所属渠道，或所选渠道不支持当前runtime')
  const configuredModel = input.modelId ?? accountDefaults?.agentModelId ?? (typeof settings.agentModelId === 'string' ? settings.agentModelId : undefined)
  const models = channel.models?.filter(model => model.enabled)
  // 明确指定或持久化了模型就必须在该渠道找到且启用；找不到拒绝，不静默换成渠道首个模型。
  const modelId = configuredModel !== undefined
    ? models?.find(model => model.id === configuredModel)?.id
    : models?.[0]?.id
  // 缺少模型catalog时只接受显式模型；不编造provider默认模型。
  const selectedModel = modelId ?? (configuredModel !== undefined && channel.models === undefined ? configuredModel : undefined)
  if (!selectedModel) throw new Error('Core所选模型不存在、未启用或缺少模型配置')
  const presetReference = input.presetReference !== undefined ? validatePresetReference(input.presetReference, workspace?.slug) : undefined
  if (presetReference && input.presetId !== undefined && input.presetId !== presetReference.presetId) throw new Error('预设ID与严格引用不一致')
  const candidate: AgentSessionMeta = { id: '', title: input.title?.trim() ?? '新 Agent 会话', agentRuntime: engine, workspaceId: input.workspaceId,
    presetId: input.presetId, presetReference, createdAt: 0, updatedAt: 0 }
  const resources = resolveCorePreset(config, candidate, workspace)
  return { title: candidate.title, runtime: engine, channelId: channel.id, modelId: selectedModel, workspaceId: input.workspaceId,
    presetId: resources.preset.id, presetReference: normalizeAgentPresetReference(resources.reference, workspace?.slug), permissionMode: resources.policy.permissionMode }
}
