import type { ChannelCreateInput, ChannelModel, FetchModelsInput, FetchModelsResult, ProviderType } from '@profer/shared'
import { inferAgentRuntimeModes, PROVIDER_CAPABILITIES } from '@profer/shared'
import { UsageError } from './output'

export interface ChannelSetup {
  saveCodex?(channel: import('@profer/sdk').ProferChannelConfig): Promise<string>
  add(input: ChannelCreateInput): Promise<string>
  discover(input: FetchModelsInput, signal?: AbortSignal): Promise<FetchModelsResult>
}

export function validateBaseUrl(baseUrl: string) {
  try {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
  } catch { throw new UsageError('请提供 HTTP(S) 协议根地址，不含凭据、查询参数或片段') }
}

export function manualProvider(provider: ProviderType) {
  return PROVIDER_CAPABILITIES[provider].catalogKind === 'manual' || provider === 'local'
}

/** 目录探测本身就是 连接测试，不重复发送请求，不把供应商原文当终端提示。 */
export async function fetchCatalog(access: ChannelSetup, input: FetchModelsInput, signal?: AbortSignal) {
  const result = await access.discover({ ...input, runtime: 'pi' }, signal)
  if (!result.success) {
    const status = result.message.match(/HTTP (\d{3})/)?.[1]
    const reason = status === '401' ? '认证失败，请核对 API Key' : status === '402' ? '余额不足，请检查账户'
      : status === '429' ? '请求过于频繁，请稍后重试' : '请检查服务地址、网络或稍后重试'
    throw new Error(`无法获取模型目录${status ? `（HTTP ${status}）` : ''}：${reason}`)
  }
  const models = result.models.filter(m => m.enabled && m.id.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(m.id) && !m.id.includes(input.apiKey))
  if (!models.length) throw new Error('模型目录为空，请检查地址和账户权限')
  return models
}

export function channelInput(name: string, input: FetchModelsInput, modelId: string, catalog?: ChannelModel[]): ChannelCreateInput {
  const { provider, baseUrl, apiKey } = input
  const manual = manualProvider(provider)
  if (!manual && !catalog?.some(model => model.enabled && model.id === modelId)) {
    throw new UsageError(`模型目录中没有所选模型，请选择：${catalog?.slice(0, 8).map(m => m.id).join('、') || '暂无可用模型'}`)
  }
  const agentExperimentalEnabled = provider === 'xai'
  return { name, provider, baseUrl, apiKey, credentialMode: 'api-key', agentExperimentalEnabled,
    agentRuntimes: inferAgentRuntimeModes({ provider, agentExperimentalEnabled }), enabled: true,
    models: [{ id: modelId, name: modelId, enabled: true, source: manual ? 'manual' : 'fetched' }] }
}
