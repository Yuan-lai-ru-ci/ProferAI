import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AgentSessionMeta } from '@profer/shared'
import { withSession } from './embedded-concurrency'
import { sessionImages } from './embedded-images'
import { nativeFile } from './embedded-history'
import { selectModel, type createEmbeddedStore } from './embedded-store'
import type { terminalFeatures } from './embedded-terminal'
import type { EmbeddedChannels } from './embedded-channels'

type Store = ReturnType<typeof createEmbeddedStore>
type Model = { channelId: string; modelId: string }

// 回放消息和 Pi 的真实上下文必须同时存在。拒绝损坏的原生文件，不能让 Pi 忽略坏行后静默续聊。
function snapshot(dir: string, store: Store, session: AgentSessionMeta, cwd: string) {
  const page = store.messages.readPage(session.id, { tail: Number.MAX_SAFE_INTEGER })
  if (page.issues?.length) throw new Error('会话历史损坏')
  const file = nativeFile(dir, session)
  if (!file) {
    if (session.piSessionFile || page.total) throw new Error('缺少原生历史')
    return []
  }
  if (!session.piSessionFile || realpathSync(session.piSessionFile) !== file || dirname(file) !== join(realpathSync(dir), 'pi-sessions')) {
    throw new Error('原生历史归属不匹配')
  }
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  const header = JSON.parse(lines.shift() ?? '')
  if (header.type !== 'session' || header.id !== session.sdkSessionId || header.cwd !== cwd) throw new Error('原生会话不匹配')
  const ids = new Set<string>()
  const images = sessionImages(dir, session.id)
  let hasUser = false, hasAssistant = false
  for (const line of lines) {
    const entry = JSON.parse(line)
    if (!entry.type || !entry.id || ids.has(entry.id) || (entry.parentId && !ids.has(entry.parentId))) throw new Error('原生会话链损坏')
    ids.add(entry.id)
    if (entry.type !== 'message') continue
    if (entry.message.role === 'user') {
      hasUser = true
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block.type === 'image' && block.proferImageRef) images.load(block.proferImageRef)
        }
      }
    }
    if (entry.message.role === 'assistant') hasAssistant = true
  }
  if (page.total ? !hasUser || !hasAssistant : hasUser || hasAssistant) throw new Error('原生历史不完整')
  for (const entry of Object.values(session.piEntryBindings ?? {})) if (!ids.has(entry)) throw new Error('缺少原生会话锚点')
  return page.messages
}

/** 独立于终端的窄接口，只允许已验证归属的项目会话，绝不向客户端提供渠道配置。 */
export function acpSessions(dir: string, store: Store, channels: EmbeddedChannels, features: ReturnType<typeof terminalFeatures>) {
  function describe(meta: AgentSessionMeta) {
    const rows = channels.read()
    const models = features.models(rows).filter(row => {
      try { selectModel(rows, row.channelId, row.modelId); return true } catch { return false }
    })
    return { sessionId: meta.id, revision: meta.revision ?? 0, channelId: meta.channelId, modelId: meta.modelId, models }
  }
  return {
    create(cwd: string, model: Partial<Model>) { return describe(store.createAcp(cwd, model)) },
    restore(id: string, cwd: string) {
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        const checked = store.acpContext(id, cwd)
        const messages = snapshot(dir, store, checked.session, checked.cwd)
        return { ...describe(checked.session), messages }
      })
    },
    switchModel(id: string, cwd: string, revision: number, selection: Model) {
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        const { session } = store.acpContext(id, cwd)
        if ((session.revision ?? 0) !== revision) throw new Error('会话已更新，请重新加载')
        const next = describe({ ...session, channelId: selection.channelId, modelId: selection.modelId, revision: revision + 1 })
        if (!next.models.some(m => m.channelId === selection.channelId && m.modelId === selection.modelId)) throw new Error('选项已失效')
        features.saveModel(id, selection)
        return next
      })
    },
    current(id: string, cwd: string) { return describe(store.acpContext(id, cwd).session) },
  }
}
