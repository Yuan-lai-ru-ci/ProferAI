import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DEFAULT_AGENT_RUNTIME, isAgentRuntime, isProferPermissionMode, normalizeAgentPresetReference, type AgentSessionMeta } from '@profer/shared'
import type { CoreAgentRuntime } from './runtime'
import type { CoreConfig } from './config'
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

/** 在所属Core内解析默认配置；显式错误选择拒绝，绝不从桌面默认值猜测。 */
export function configuredSessionInput(config: CoreConfig, runtime: Pick<CoreAgentRuntime, 'workspaces' | 'listChannelConfigs'>, input: CoreConfiguredSessionInput, accountDefaults?: { agentChannelId?: string; agentModelId?: string }) {
  for (const field of ['title', 'workspaceId', 'channelId', 'modelId', 'presetId'] as const) {
    if (input[field] !== undefined && (typeof input[field] !== 'string' || !input[field]!.trim())) throw new Error(`会话创建字段无效：${field}`)
  }
  if (input.title && input.title.length > 200) throw new Error('会话标题过长')
  if (input.runtime !== undefined && !isAgentRuntime(input.runtime)) throw new Error('无效的Agent runtime')
  if (input.permissionMode !== undefined && !isProferPermissionMode(input.permissionMode)) throw new Error('无效的权限模式')
  const path = join(config.configDir, 'settings.json')
  const settings: { agentRuntime?: unknown; agentChannelId?: unknown; agentModelId?: unknown } = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const engine = input.runtime ?? (isAgentRuntime(settings.agentRuntime) ? settings.agentRuntime : DEFAULT_AGENT_RUNTIME)
  if (!input.workspaceId) throw new Error('会话必须显式指定Core工作区')
  const workspace = input.workspaceId ? runtime.workspaces.list().find(item => item.id === input.workspaceId) : undefined
  if (input.workspaceId && !workspace) throw new Error('Core工作区不存在')
  if (workspace?.storageMode === 'project') {
    if (!workspace.rootPath || !isAbsolute(workspace.rootPath)) throw new Error('Core项目工作区根目录无效')
    let stats
    try { stats = statSync(workspace.rootPath) } catch { throw new Error('Core项目工作区根目录不存在') }
    if (!stats.isDirectory()) throw new Error('Core项目工作区根路径不是目录')
  }
  const available = runtime.listChannelConfigs().filter(channel => channel.enabled !== false && (!channel.agentRuntimes || channel.agentRuntimes.includes(engine)))
  const preferred = input.channelId ?? accountDefaults?.agentChannelId ?? (typeof settings.agentChannelId === 'string' ? settings.agentChannelId : undefined)
  const channel = available.find(item => item.id === preferred) ?? (input.channelId === undefined ? available[0] : undefined)
  if (!channel) throw new Error('Core没有可用的所属渠道，或所选渠道不支持当前runtime')
  const preferredModel = input.modelId ?? accountDefaults?.agentModelId ?? (typeof settings.agentModelId === 'string' ? settings.agentModelId : undefined)
  const models = channel.models?.filter(model => model.enabled)
  const modelId = models?.find(model => model.id === preferredModel)?.id
    ?? (input.modelId === undefined ? models?.[0]?.id : undefined)
  // 缺少模型catalog时只接受显式模型；不编造provider默认模型。
  const selectedModel = modelId ?? (channel.models === undefined ? input.modelId : undefined)
  if (!selectedModel) throw new Error('Core所选模型不存在、未启用或缺少模型配置')
  const presetReference = input.presetReference !== undefined ? validatePresetReference(input.presetReference, workspace?.slug) : undefined
  if (presetReference && input.presetId !== undefined && input.presetId !== presetReference.presetId) throw new Error('预设ID与严格引用不一致')
  const candidate: AgentSessionMeta = { id: '', title: input.title?.trim() ?? '新 Agent 会话', agentRuntime: engine, workspaceId: input.workspaceId,
    presetId: input.presetId, presetReference, createdAt: 0, updatedAt: 0 }
  const resources = resolveCorePreset(config, candidate, workspace)
  return { title: candidate.title, runtime: engine, channelId: channel.id, modelId: selectedModel, workspaceId: input.workspaceId,
    presetId: resources.preset.id, presetReference: normalizeAgentPresetReference(resources.reference, workspace?.slug), permissionMode: resources.policy.permissionMode }
}
