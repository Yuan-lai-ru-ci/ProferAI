import { isChannelEnabledForChat, isChannelEnabledForRuntime, resolveXaiCredentialMode, type Channel } from '@profer/shared'
import { decryptApiKey } from '../channel-manager'
/** 模型目录、路由和生成请求共享同一兼容性判断。 */
export function supportsPluginModel(channel: Channel, mode: 'chat' | 'agent', runtime: 'claude' | 'pi' = 'pi'): boolean {
  if (mode === 'agent') {
    // 共享判据：渠道配置并启用即用于 Pi；Claude 已退役恒不可用。
    return isChannelEnabledForRuntime(channel, runtime)
  }
  if (channel.provider === 'openai-codex') return false
  if (channel.provider === 'xai') {
    try { return resolveXaiCredentialMode(channel.credentialMode, decryptApiKey(channel.id)) !== 'oauth' } catch { return false }
  }
  return isChannelEnabledForChat(channel)
}
