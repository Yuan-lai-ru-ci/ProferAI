import type { AgentRuntime, AgentSessionMeta, Channel } from '@profer/shared'
import { canSelectAgentSessionRuntime, classifyAgentHistory, isChannelEnabledForRuntime } from '@profer/shared'
import { getChannelProtocol } from './channel-model-groups'

/**
 * 会话历史的执行资格（只读分类，不改原值、不写回、不迁移）。
 *
 * - `writable`：Pi 会话，或全新尚未写入 runtime 的草稿（新建即 Pi）；
 * - `legacy-claude`：显式 Claude 历史，可查看/导出，另开 Pi 继续；
 * - `unconfirmed`：存量缺字段、未知值或与原生归属冲突，只读待辨认；
 * - `unsupported`：显式请求了其它非 Pi 取值（含空串），原会话不变。
 */
export type AgentHistoryReadState = 'writable' | 'legacy-claude' | 'unconfirmed' | 'unsupported'

export function resolveAgentHistoryReadState(session: {
  agentRuntime?: unknown
  draft?: boolean
  agentRuntimeLocked?: boolean
  sdkSessionId?: string
  piSessionFile?: string
  piEntryBindings?: Record<string, string>
  piFileCheckpoints?: Record<string, string>
  forkSourceSdkSessionId?: string
  forkSourceDir?: string
  resumeAtMessageUuid?: string
  parentSessionId?: string
  explorationParentSessionId?: string
  sourceAutomationId?: string
}): AgentHistoryReadState {
  const identity = classifyAgentHistory(session.agentRuntime)
  if (identity === 'pi') return 'writable'
  if (identity === 'claude') return 'legacy-claude'
  const untouchedDraft = session.agentRuntime === undefined
    && (session.draft === true || session.agentRuntimeLocked === false)
    && !session.sdkSessionId && !session.piSessionFile
    && !Object.keys(session.piEntryBindings ?? {}).length
    && !Object.keys(session.piFileCheckpoints ?? {}).length
    && !session.forkSourceSdkSessionId && !session.forkSourceDir && !session.resumeAtMessageUuid
    && !session.parentSessionId && !session.explorationParentSessionId && !session.sourceAutomationId
  return untouchedDraft ? 'writable' : 'unconfirmed'
}

/**
 * Pi 是唯一执行内核：选模不再改写 Claude 兼容白名单。
 *
 * 旧 Claude 记录虽然仍在历史里可读，但已没有执行资格，选模时既不追加、
 * 也不迁移旧白名单；返回值恒为原数组，调用方据此跳过写设置。
 */
export function nextAgentChannelIdsAfterModelSelect(
  currentChannelIds: string[],
  _selectedChannelId: string,
  _runtime: AgentRuntime,
): string[] {
  return currentChannelIds
}

export interface AgentModelSelection {
  channelId: string
  modelId: string
}

/**
 * 历史会话仅校验，不自动替换其绑定模型。
 *
 * Claude 已退役：`isChannelEnabledForRuntime(channel, 'claude')` 恒为 false，
 * 旧 claude 会话的绑定因此一律判为无效，界面据 `model_unavailable` 引导重新选择，
 * 而不是悄悄替用户换一个模型。
 */
export function isAgentModelSelectionValid(
  channels: Channel[], runtime: AgentRuntime, _claudeChannelIds: string[], selection: AgentModelSelection,
): boolean {
  const channel = channels.find((item) => item.id === selection.channelId)
  if (!channel?.enabled) return false
  return isChannelEnabledForRuntime(channel, runtime)
    && channel.models.some((model) => model.id === selection.modelId && model.enabled)
}

/** 旧 Claude 历史或身份未确认的历史不能执行，只能查看/导出并另开 Pi。 */
export function isHistoryExecutionAllowed(state: AgentHistoryReadState): boolean {
  return state === 'writable'
}

export type AgentBindingState =
  | 'ok'
  | 'unbound'
  | 'channel_missing'
  | 'channel_disabled'
  | 'model_unavailable'

/**
 * 区分「未绑定」「渠道已删除/停用」「渠道还在但模型不可用」。
 *
 * 三者都会让输入区不可用，但只有渠道存在的情况才该引导用户去设置页；
 * 渠道引用悬空时去设置页看到的是一份完全正常的配置，必须改成「重新选择模型」。
 */
export function resolveAgentBindingState(
  channels: Channel[],
  runtime: AgentRuntime,
  claudeChannelIds: string[],
  bound: { channelId?: string | null; modelId?: string | null } | null | undefined,
): AgentBindingState {
  if (!bound?.channelId) return 'unbound'
  const channel = channels.find((item) => item.id === bound.channelId)
  if (!channel) return 'channel_missing'
  if (!channel.enabled) return 'channel_disabled'
  if (!bound.modelId) return 'model_unavailable'
  return isAgentModelSelectionValid(channels, runtime, claudeChannelIds, {
    channelId: bound.channelId,
    modelId: bound.modelId,
  })
    ? 'ok'
    : 'model_unavailable'
}

/**
 * 解析当前内核下有效的模型选择；首选已绑定但失效时返回 null。
 *
 * 可用性按渠道是否启用判定（Pi 是唯一执行内核，配置并启用即同时用于 Chat 与 Agent）。
 *
 * 有首选（含只缺一个字段）就只校验该首选：失效时不重新挑选其它渠道/模型，
 * 返回 null 由调用方保留旧 ID 供用户修复，避免刷新目录后悄悄换模型。
 * 只有完全没有任何首选（全新默认）时，才按可用渠道提议一个默认模型。
 */
export function resolveAgentModelSelection(
  channels: Channel[],
  runtime: AgentRuntime,
  _claudeChannelIds: string[],
  current?: Partial<AgentModelSelection> | null,
): AgentModelSelection | null {
  if (runtime !== 'pi') return null
  if (current && (current.channelId || current.modelId)) {
    const { channelId, modelId } = current
    if (!channelId || !modelId) return null
    const selection = { channelId, modelId }
    return isAgentModelSelectionValid(channels, runtime, _claudeChannelIds, selection) ? selection : null
  }

  // 仅全新、无绑定时沿用原有的协议优先级。
  const eligibleChannels = channels.filter(channel => isChannelEnabledForRuntime(channel, runtime))
  const orderedChannels = [
    ...eligibleChannels.filter(channel => getChannelProtocol(channel.provider) === 'openai'),
    ...eligibleChannels.filter(channel => getChannelProtocol(channel.provider) !== 'openai'),
  ]
  for (const channel of orderedChannels) {
    const model = channel.models.find((item) => item.enabled)
    if (model) return { channelId: channel.id, modelId: model.id }
  }

  return null
}

/** 先创建会话、后配置渠道时，只给从未执行且完全空白的本机会话提议模型。 */
export function resolveNewSessionDefault(
  session: Partial<AgentSessionMeta>, channels: Channel[], channelId: string | null, modelId: string | null,
): AgentModelSelection | null {
  if (session.agentRuntime !== 'pi' || session.channelId || session.modelId || !canSelectAgentSessionRuntime(session)) return null
  return resolveAgentModelSelection(channels, 'pi', [], { channelId: channelId ?? undefined, modelId: modelId ?? undefined })
}

export interface AgentRuntimeSelection extends AgentModelSelection {
  runtime: AgentRuntime
}

/**
 * Pi 是唯一可执行内核：无论历史默认值是否还是 `claude`，解析结果只会是 `pi`。
 *
 * 旧配置里 `agentRuntime = claude` 且只配了 Pi 渠道时，这里把默认值纠正回 Pi，
 * 让「配一个渠道就该能用」成立；但没有可用 Pi 渠道时直接返回 null，
 * 不再回退到已退役的 Claude 执行引擎。
 */
export function resolveAgentRuntimeSelection(
  channels: Channel[],
  _preferredRuntime: AgentRuntime,
  claudeChannelIds: string[],
  current?: Partial<AgentModelSelection> | null,
): AgentRuntimeSelection | null {
  const selection = resolveAgentModelSelection(channels, 'pi', claudeChannelIds, current)
  return selection ? { runtime: 'pi', ...selection } : null
}
