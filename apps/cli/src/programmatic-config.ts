import type { ProferApp, ProferChannelConfig } from '@profer/sdk'
import { PROVIDER_CAPABILITIES } from '@profer/shared'
import { readTuiPreferences } from './tui/preferences'

type ChannelModelRow = NonNullable<ProferChannelConfig['models']>[number]
type RuntimeMode = NonNullable<ProferChannelConfig['agentRuntimes']>[number]

/**
 * 仅 CLI 读取显式环境输入（SDK 不主动读环境变量）。
 *
 * 字段投影与旧 CLI/Core 的 `PROFER_CORE_CHANNELS_JSON` 解析保持一致：
 * 有效旧输入继续可用，非法结构一律拒绝；错误信息不得携带原文或凭据。
 */
export function readProferChannels(raw = process.env.PROFER_CORE_CHANNELS_JSON): ProferChannelConfig[] | undefined {
  if (!raw) return
  try {
    const rows: unknown = JSON.parse(raw)
    if (!Array.isArray(rows)) throw new Error()
    return rows.map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error()
      const value = item as Record<string, unknown>
      if (typeof value.provider !== 'string' || !Object.hasOwn(PROVIDER_CAPABILITIES, value.provider)) throw new Error()
      const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : `core-channel-${index + 1}`
      const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : id
      const baseUrl = typeof value.baseUrl === 'string' && value.baseUrl ? value.baseUrl : undefined
      const agentBaseUrl = typeof value.agentBaseUrl === 'string' && value.agentBaseUrl ? value.agentBaseUrl : undefined
      const models = Array.isArray(value.models)
        ? value.models.filter((model): model is ChannelModelRow => Boolean(model && typeof model === 'object'
            && typeof (model as { id?: unknown }).id === 'string' && typeof (model as { name?: unknown }).name === 'string'
            && typeof (model as { enabled?: unknown }).enabled === 'boolean'))
        : undefined
      return {
        id,
        name,
        provider: value.provider as ProferChannelConfig['provider'],
        apiKey: typeof value.apiKey === 'string' ? value.apiKey : '',
        ...(models ? { models } : {}),
        ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
        ...(Array.isArray(value.agentRuntimes)
          ? { agentRuntimes: value.agentRuntimes.filter((runtime): runtime is RuntimeMode => runtime === 'claude' || runtime === 'pi') }
          : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(agentBaseUrl ? { agentBaseUrl } : {}),
        ...(agentBaseUrl?.trim() && value.confirmedPiAgentBaseUrl === agentBaseUrl.trim()
          ? { confirmedPiAgentBaseUrl: value.confirmedPiAgentBaseUrl }
          : {}),
        ...(value.credentialMode === 'api-key' || value.credentialMode === 'oauth' ? { credentialMode: value.credentialMode } : {}),
        ...(value.apiProtocol === 'responses' || value.apiProtocol === 'chat-completions' ? { apiProtocol: value.apiProtocol } : {}),
        ...(typeof value.agentExperimentalEnabled === 'boolean' ? { agentExperimentalEnabled: value.agentExperimentalEnabled } : {}),
        ...(value.codexOAuthCredentials && typeof value.codexOAuthCredentials === 'object'
          ? { codexOAuthCredentials: value.codexOAuthCredentials as Record<string, unknown> }
          : {}),
        ...(value.xaiOAuthCredentials && typeof value.xaiOAuthCredentials === 'object'
          ? { xaiOAuthCredentials: value.xaiOAuthCredentials as Record<string, unknown> }
          : {}),
      }
    })
  } catch {
    throw new Error('PROFER_CORE_CHANNELS_JSON 配置无效')
  }
}

/**
 * 独立入口共享偏好；ACP 只允许审批，不声明结构化问答。
 *
 * @param configDir 会话根（工作区、会话历史都在这里）。
 * @param channelDir 渠道与偏好位置；省略时与会话根同目录（与 TUI 的退化行为一致）。
 */
export async function openLocalApp(
  configDir: string,
  interactive: boolean,
  options: { interactionTimeoutMs?: number; askUser?: boolean } = {},
  channelDir?: string,
): Promise<ProferApp> {
  const channels = readProferChannels()
  const { Profer } = await import('@profer/sdk')
  const preferenceDir = channelDir ?? configDir
  return Profer.open({ mode: 'local', configDir, channels, interactive, ...options,
    ...(channelDir ? { channelDir } : {}),
    preferredModel: () => readTuiPreferences(preferenceDir).selection })
}
