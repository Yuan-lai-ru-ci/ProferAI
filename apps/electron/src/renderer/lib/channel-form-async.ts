import type { ChannelCreateInput, ChannelUpdateInput } from '@profer/shared'
import { isLocalModelProvider, resolveProviderNativeProtocol } from '@profer/shared'
import { inferAgentBaseUrl } from '@profer/core'

export interface SerialDraftQueue<T> {
  replace(draft: T): void
  flush(): Promise<void>
  cancel(): void
  settle(): Promise<void>
  hasPending(): boolean
}

/** 将草稿串行写入；失败时保留失败草稿，供下一次 flush 重试。 */
export function createSerialDraftQueue<T>(save: (draft: T) => Promise<void>): SerialDraftQueue<T> {
  let latest: T | undefined
  let inFlight: Promise<void> | null = null
  let generation = 0

  const flush = (): Promise<void> => {
    if (inFlight) return inFlight
    const drain = async (): Promise<void> => {
      while (latest !== undefined) {
        const draft = latest
        latest = undefined
        const requestGeneration = generation
        try {
          await save(draft)
        } catch (error) {
          if (requestGeneration === generation && latest === undefined) latest = draft
          throw error
        }
      }
    }
    inFlight = drain().finally(() => { inFlight = null })
    return inFlight
  }

  return {
    replace(draft) { latest = draft },
    flush,
    cancel() { generation += 1; latest = undefined },
    async settle() { await inFlight?.catch(() => {}) },
    hasPending() { return latest !== undefined || inFlight !== null },
  }
}

export function isCurrentAsyncRequest(
  requestId: number,
  currentRequestId: number,
  requestKey: string,
  currentRequestKey: string,
): boolean {
  return requestId === currentRequestId && requestKey === currentRequestKey
}

/**
 * 普通字段只发送增量；未编辑的凭据不会覆盖后台刷新或其它窗口的替换。
 *
 * 地址确认只由用户的显式确认动作写入（见 ChannelForm 的确认补丁），不进入通用增量，
 * 避免未点击确认就把确认字段带出。
 */
export function buildChannelDraftPatch(baseline: ChannelUpdateInput, draft: ChannelUpdateInput): ChannelUpdateInput {
  return Object.fromEntries(
    Object.entries(draft).filter(([field, value]) => value !== undefined && field !== 'confirmedPiAgentBaseUrl'
      && JSON.stringify(value) !== JSON.stringify(baseline[field as keyof ChannelUpdateInput])),
  )
}

export function validateChannelCreation(input: ChannelCreateInput): string | null {
  if (!input.name.trim()) return '请填写供应商名称'
  if (input.provider !== 'openai-codex' && !hasUsableEndpoint(input)) return '请填写服务端点'
  if (!isLocalModelProvider(input.provider) && !usesOAuthCredentials(input.provider, input.credentialMode) && !input.apiKey.trim()) {
    return '请填写 API Key'
  }
  if (!input.models.some((model) => model.enabled)) {
    return input.models.length === 0
      ? '尚未配置模型，请先从供应商获取或手动添加'
      : '尚未启用任何模型，请从可用模型中至少启用一个'
  }
  return null
}

export function usesOAuthCredentials(provider: ChannelCreateInput['provider'], mode: ChannelCreateInput['credentialMode']): boolean {
  return provider === 'openai-codex' || (provider === 'xai' && mode === 'oauth')
}

/**
 * 渠道是否具备可用的服务端点。
 *
 * Pi 是唯一执行内核，渠道配置并启用即同时用于 Chat 与 Agent，端点归属按协议：
 * - Anthropic 协议消费 Anthropic/Agent 端点（可用 agentBaseUrl 独立满足端点要求）
 * - 其余原生协议必须填主地址
 */
function hasUsableEndpoint(input: ChannelCreateInput): boolean {
  if (input.baseUrl.trim()) return true
  // 非 Anthropic 协议时必须填主地址，Agent 端点不能替它兜底。
  if (resolveProviderNativeProtocol(input.provider, input.baseUrl) !== 'anthropic-messages') return false
  return Boolean(inferAgentBaseUrl(input.provider, input.baseUrl, input.agentBaseUrl)?.trim())
}

/** Anthropic 协议的 Agent 端点是否与 Chat 主地址不同（Core 旧 A 与 B 不同）。 */
export function isDistinctAgentEndpoint(baseUrl: string, agentBaseUrl: string | undefined): boolean {
  const target = agentBaseUrl?.trim()
  if (!target) return false
  const main = baseUrl.trim().replace(/\/+$/, '')
  const agent = target.replace(/\/+$/, '')
  return agent !== '' && agent !== main
}

/**
 * 该渠道的 Anthropic 协议 Agent 端点是否还需要用户明确确认。
 *
 * 只有 Chat 主地址与独立 Agent 地址（推导或显式填写后）都就绪、两者不同、
 * 且确认记录没有指向当前目标地址的字符串时才需要确认。旧确认值在地址变化后
 * 自动失效（与 Core `piCredentialEndpoint` 规则一致）。
 */
export function needsPiAgentEndpointConfirmation(input: {
  baseUrl: string
  agentBaseUrl?: string
  confirmedPiAgentBaseUrl?: string
}): boolean {
  if (!input.baseUrl.trim() || !input.agentBaseUrl?.trim()) return false
  if (!isDistinctAgentEndpoint(input.baseUrl, input.agentBaseUrl)) return false
  return input.confirmedPiAgentBaseUrl !== input.agentBaseUrl.trim()
}

/** 确认时传给主进程的字符串：必须与即将保存的 agentBaseUrl 完全一致。 */
export function confirmedPiAgentBaseUrlFor(agentBaseUrl: string): string {
  return agentBaseUrl.trim()
}

/** 去掉首尾空白与末尾斜杠的端点比较键；仅用于判断是否「同址」。 */
function endpointKey(endpoint: string | undefined): string {
  return (endpoint ?? '').trim().replace(/\/+$/, '')
}

/** 确认字符串是否仍指向该独立 Agent 地址（去掉空白后字符串一致）。 */
export function isPiAgentEndpointConfirmed(confirmed: string | undefined, agentBaseUrl: string | undefined): boolean {
  const target = agentBaseUrl?.trim()
  if (!confirmed || !target) return false
  return confirmed === target
}

/** 表单实际展示/运行的 Agent 端点（输入为空时按主地址推导，与 inferAgentBaseUrl 同规则）。 */
export function displayedAgentEndpoint(input: {
  provider: ChannelCreateInput['provider']
  baseUrl: string
  agentBaseUrl?: string
}): string {
  return inferAgentBaseUrl(input.provider, input.baseUrl, input.agentBaseUrl)?.trim() ?? ''
}

/**
 * 该渠道属于「Core 旧 A 与 B 不同的 Anthropic 协议 Agent」场景，需要用户明确确认目标 B。
 *
 * 判据：Chat 主地址 A 与 Agent 端点 B 都就绪、协议为 anthropic-messages、两者不同；
 * 官方托管渠道由服务端管理，不在此列。用户的确认只对那一刻的确切 B 字符串有效。
 */
export function piAgentEndpointConfirmation(input: {
  provider: ChannelCreateInput['provider']
  baseUrl: string
  agentBaseUrl?: string
  confirmedPiAgentBaseUrl?: string
  serverManaged?: boolean
}): { required: boolean; target: string; confirmed: boolean } {
  const target = displayedAgentEndpoint(input)
  const main = endpointKey(input.baseUrl)
  const required = !input.serverManaged
    && main !== ''
    && target !== ''
    && resolveProviderNativeProtocol(input.provider, input.baseUrl) === 'anthropic-messages'
    && endpointKey(target) !== main
  const confirmed = required && isPiAgentEndpointConfirmed(input.confirmedPiAgentBaseUrl, target)
  return { required, target: required ? target : '', confirmed }
}

/**
 * 构造保存补丁里的确认字段。
 *
 * 只有用户明确确认了当前目标地址时才带出确认字符串；未确认、地址已改、
 * 或本渠不具备独立 Anthropic Agent 地址时一律不写（不携带任何代理值），
 * 更不会把「未编辑的旧确认」当成本次确认重复发送。
 */
export function buildPiAgentConfirmationPatch(input: {
  confirmed: boolean
  needsConfirmation: boolean
  target?: string
}): ChannelUpdateInput['confirmedPiAgentBaseUrl'] | undefined {
  if (!input.needsConfirmation || !input.confirmed || !input.target?.trim()) return undefined
  return confirmedPiAgentBaseUrlFor(input.target)
}

/**
 * 用户确认过的目标地址是否已过期（地址被改成其它值或清空）。
 *
 * 确认只对「那一刻的确切 B 字符串」有效；更换 B 之后旧确认必须重新确认。
 */
export function isPiAgentConfirmationStale(input: {
  confirmedTarget?: string
  agentBaseUrl?: string
}): boolean {
  const confirmed = input.confirmedTarget?.trim()
  if (!confirmed) return false
  return confirmed !== (input.agentBaseUrl?.trim() ?? '')
}
