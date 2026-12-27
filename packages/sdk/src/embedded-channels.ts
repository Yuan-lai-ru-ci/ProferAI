import { mkdirSync } from 'node:fs'
import { readChannelStore, writeChannelStore } from '@profer/session-store/channel-store'
import { parseCodexCredentials, type CodexOAuthCredentials } from '@profer/shared'
import type { ProferChannelConfig } from './api'
import { transaction, withRefresh } from './embedded-concurrency'

export function codexCredential(channel: ProferChannelConfig) {
  if (channel.provider !== 'openai-codex' || channel.credentialMode !== 'oauth' || !channel.codexOAuthCredentials
    || channel.apiKey || channel.serverManaged || channel.directDataPlane || channel.xaiOAuthCredentials) return
  return parseCodexCredentials(JSON.stringify(channel.codexOAuthCredentials)) ?? undefined
}

/** 显式 SDK 渠道留在内存。终端和读盘 SDK 每次提交均在锁内重读，不能覆盖另一窗口的新渠道。 */
export function embeddedChannels(dir: string, initial: ProferChannelConfig[] = [], memoryOnly = false) {
  const transient = structuredClone(initial)
  function read() { return memoryOnly ? transient : readChannelStore<ProferChannelConfig>(dir, transient) }
  function update<T>(change: (channels: ProferChannelConfig[]) => T): T {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return transaction(dir, 'channels', () => {
      const channels = read()
      const result = change(channels)
      if (!memoryOnly) writeChannelStore(dir, channels)
      return result
    })
  }
  function current(rows: ProferChannelConfig[], id: string) {
    const channel = rows.find(c => c.id === id && c.enabled !== false)
    const value = channel && codexCredential(channel)
    if (!channel || !value) throw new Error('Codex 渠道不可用，请重新登录')
    return { channel, value }
  }
  // 只在 Pi 请求 modify 时持有该渠道的刷新权。Pi 会在回调中重新判断有效期。
  async function modifyCodex(id: string, modify: (value: CodexOAuthCredentials) => Promise<CodexOAuthCredentials | undefined>) {
    return withRefresh(dir, id, async () => {
      const { value } = current(read(), id)
      const next = await modify(value)
      if (!next) return value
      const parsed = parseCodexCredentials(JSON.stringify(next))
      if (!parsed) throw new Error('Codex 返回的授权信息无效')
      return update(rows => {
        const latest = current(rows, id)
        if (latest.value.refresh !== value.refresh || latest.value.access !== value.access) throw new Error('Codex 登录已变更，请重试')
        latest.channel.codexOAuthCredentials = { ...parsed }
        return parsed
      })
    })
  }
  return { read, update, modifyCodex }
}
export type EmbeddedChannels = ReturnType<typeof embeddedChannels>
