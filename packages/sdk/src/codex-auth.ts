import { randomUUID } from 'node:crypto'
import { loginCodexDevice } from '@profer/agent-provider-pi/pi/codex-login'
import { listCodexModels } from '@profer/agent-provider-pi/pi/model-registry'
import type { ProferChannelConfig } from './api'

interface LoginOptions {
  show(url: string, code: string): void
  model?: string
  signal?: AbortSignal
}

/** 只返回渠道和模型标识，供应商的原始错误可能带凭据，不能直接给终端。 */
export async function loginCodex(save: (channel: ProferChannelConfig) => Promise<string>, options: LoginOptions) {
  const models = await listCodexModels()
  const selected = options.model ? models.find(m => m.id === options.model) : models[0]
  if (!selected) throw new Error(`请选择有效的 Codex 模型：${models.map(m => m.id).join('、')}`)
  const credentials = await loginCodexDevice(options.show, options.signal).catch(() => {
    if (options.signal?.aborted) throw new Error('已取消 Codex 登录')
    throw new Error('Codex 授权未完成，请检查网络或设备码登录设置后重试。')
  })
  if (options.signal?.aborted) throw new Error('已取消 Codex 登录')
  const channelId = await save({ id: randomUUID(), name: 'ChatGPT (Codex)', provider: 'openai-codex',
    enabled: true, credentialMode: 'oauth', apiKey: '', codexOAuthCredentials: { ...credentials },
    models: [selected, ...models.filter(m => m.id !== selected.id)].map(m => ({ ...m, enabled: true })) })
  return { channelId, modelId: selected.id }
}
