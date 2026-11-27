import { parseCodexCredentials, parseXaiCredentials, type ChannelCreateInput } from '@profer/shared'
import type { CoreAgentRuntime } from './runtime'
import type { CoreChannelConfig } from './config'

/** Called only from the owner HTTP surface. Core validates and stores credentials, never echoes them. */
export function writeCoreOAuthChannel(runtime: Pick<CoreAgentRuntime, 'listChannelConfigs' | 'createChannel' | 'updateChannel'>, body: Record<string, unknown>) {
  const { provider, channelId, channel, credentials } = body
  if (provider !== 'xai' && provider !== 'openai-codex') throw new Error('不支持的 OAuth 渠道类型')
  const encoded = JSON.stringify(credentials ?? null)
  const parsed = provider === 'xai' ? parseXaiCredentials(encoded) : parseCodexCredentials(encoded)
  if (!parsed || !Number.isFinite(parsed.expires) || parsed.expires <= 0) throw new Error('OAuth 凭据格式无效')
  const patch = { apiKey: '', credentialMode: 'oauth' as const, ...(provider === 'xai' ? { xaiOAuthCredentials: { ...parsed } } : { codexOAuthCredentials: { ...parsed } }) }
  let saved: CoreChannelConfig
  if (typeof channelId === 'string' && channelId.trim() && channel === undefined) {
    const current = runtime.listChannelConfigs().find(item => item.id === channelId)
    if (!current || current.provider !== provider || current.serverManaged) throw new Error('OAuth 渠道不存在或不可重新授权')
    saved = runtime.updateChannel(channelId, patch)
  } else if (channelId === undefined && channel && typeof channel === 'object' && !Array.isArray(channel)) {
    const input = channel as Partial<ChannelCreateInput>
    if (typeof input.name !== 'string' || !input.name.trim() || !Array.isArray(input.models)) throw new Error('请填写渠道名称并至少启用一个模型')
    const models = input.models.filter(item => item && typeof item.id === 'string' && item.id && typeof item.name === 'string' && typeof item.enabled === 'boolean')
      .map(({ id, name, enabled, context1m }) => ({ id, name, enabled, ...(context1m === true ? { context1m } : {}) }))
    if (!models.some(item => item.enabled)) throw new Error('请填写渠道名称并至少启用一个模型')
    const agentRuntimes = Array.isArray(input.agentRuntimes) ? input.agentRuntimes.filter(item => item === 'pi') : undefined
    saved = runtime.createChannel({ name: input.name.trim(), provider, ...patch, models, enabled: input.enabled !== false,
      ...(agentRuntimes ? { agentRuntimes } : {}), agentExperimentalEnabled: input.agentExperimentalEnabled === true,
      // Subscription providers use their built-in endpoints, not a caller-controlled proxy URL.
    })
  } else throw new Error('OAuth 渠道写入参数无效')
  const { apiKey: _key, codexOAuthCredentials: _codex, xaiOAuthCredentials: _xai, ...safe } = saved
  return safe
}

/** Only the refresh started from the still-current credential can persist a rotation. */
export function persistCoreOAuthRefresh(
  runtime: Pick<CoreAgentRuntime, 'listChannelConfigs' | 'updateChannel'>,
  channelId: string,
  provider: 'openai-codex' | 'xai',
  previous: unknown,
  next: unknown,
): boolean {
  const field = provider === 'xai' ? 'xaiOAuthCredentials' : 'codexOAuthCredentials'
  const parse = provider === 'xai' ? parseXaiCredentials : parseCodexCredentials
  const snapshot = parse(JSON.stringify(previous ?? null)), rotated = parse(JSON.stringify(next ?? null))
  if (!snapshot || !rotated || !Number.isFinite(rotated.expires) || rotated.expires <= 0) return false
  const current = runtime.listChannelConfigs().find(channel => channel.id === channelId)
  if (!current || current.serverManaged || current.provider !== provider || (provider === 'xai' && current.credentialMode !== 'oauth')) return false
  const saved = parse(JSON.stringify(current[field] ?? null))
  if (!saved || JSON.stringify(saved) !== JSON.stringify(snapshot)) return false
  runtime.updateChannel(channelId, { [field]: { ...rotated } })
  return true
}
