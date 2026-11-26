import type { CoreChannel } from './core-client'
import type { Channel, CodexOAuthCredentials, XaiOAuthCredentials, CodexOAuthLoginInput, XaiOAuthLoginInput } from '@profer/shared'
import { getLocalCoreClient } from './core-local-bridge'
import { isIndependentLocalCore } from './core-local-mode'
import { getActiveCoreClient, listCoreTargets } from './core-target-service'
import { bindCoreChannelOAuth } from './core-channel-oauth-flow'
import { loginCodexOAuth } from './codex-oauth-service'
import { loginXaiOAuth } from './xai-oauth-service'

export interface ChannelOAuthScope { targetId: string; generation: number }

export async function routeCoreChannelOAuth(provider: 'xai' | 'openai-codex', input: CodexOAuthLoginInput | XaiOAuthLoginInput, scope?: ChannelOAuthScope): Promise<Channel | null> {
  const current = listCoreTargets()
  const local = current.currentId === 'local'
  if (scope && (scope.targetId !== current.currentId || scope.generation !== current.generation)) throw new Error('Core 已切换，请重新发起授权')
  // 嵌入模式下渠道仍由桌面持有（快照同步给 Core）；只有独立本机 Core 或远程 Core 自己持有渠道。
  if (local && !isIndependentLocalCore()) return null
  if (!scope) throw new Error('授权请求缺少 Core 目标')
  const client = local ? getLocalCoreClient() : getActiveCoreClient()
  if (!client) throw new Error('当前 Core 未连接')
  if (!current.targets.find(item => item.id === current.currentId)?.capabilities?.includes('channels.oauth')) throw new Error('当前 Core 未授权或不支持渠道 OAuth')
  const assertCurrent = () => {
    const latest = listCoreTargets()
    if (latest.currentId !== current.currentId || latest.generation !== current.generation || (local ? getLocalCoreClient() : getActiveCoreClient()) !== client) throw new Error('Core 已切换，授权不会写入新目标')
  }
  const boundInput = typeof input === 'string' ? { channelId: input } : { channel: input }
  const saved = await bindCoreChannelOAuth<XaiOAuthCredentials | CodexOAuthCredentials, CoreChannel>({
    assertCurrent,
    validateChannel: async () => {
      if (typeof input === 'string') {
        if (!(await client.listChannels()).some(channel => channel.id === input && channel.provider === provider && (!('serverManaged' in channel) || channel.serverManaged !== true))) throw new Error('OAuth 渠道不存在或类型不匹配')
      } else if (!input || typeof input.name !== 'string' || !input.name.trim() || !Array.isArray(input.models) || !input.models.some(model => model?.enabled)) {
        throw new Error('请填写渠道名称并至少启用一个模型')
      }
    },
    login: () => provider === 'xai' ? loginXaiOAuth() : loginCodexOAuth(),
    write: credentials => client.writeChannelOAuth({ provider, ...boundInput, credentials }, assertCurrent),
  })
  return { ...saved, baseUrl: saved.baseUrl ?? '', apiKey: '', models: saved.models ?? [], enabled: saved.enabled !== false, createdAt: 0, updatedAt: 0 }
}
