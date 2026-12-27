import { withSession } from './embedded-concurrency'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { forkPiNativeSession } from '@profer/agent-provider-pi'
import { getSessionStorageLayout } from '@profer/session-store'
import { resolveNativePiSessionFile } from '@profer/session-store/native-session-pi'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'
import type { createEmbeddedStore } from './embedded-store'

type Store = ReturnType<typeof createEmbeddedStore>
const uuid = (m: SDKMessage) => 'uuid' in m && typeof m.uuid === 'string' ? m.uuid : undefined

export function nativeFile(configDir: string, session: AgentSessionMeta) {
  if (!session.sdkSessionId) return undefined
  const layout = getSessionStorageLayout(session.id)
  const project = layout?.kind === 'project' ? layout.dataDir : undefined
  const file = resolveNativePiSessionFile(configDir, session.sdkSessionId, project)
  if (existsSync(`${file}.profer-rewind.json`)) throw new Error('原会话回退尚未完成，请先在原宿主恢复。')
  if (!existsSync(file) || lstatSync(file).isSymbolicLink() || !realpathSync(file).startsWith(realpathSync(project ? join(project, 'pi') : configDir) + '/')) throw new Error('Pi 会话文件越出配置根')
  return file
}

/** 对话回退只切换到截断的新原生分支，不覆写原生历史，也不恢复工作区文件。 */
export function createHistory(configDir: string, store: Store, assertIdle: (id: string) => void) {
  const editing = new Set<string>()
  async function branch(id: string, target: string | undefined, clone: boolean) {
    assertIdle(id)
    const { session, cwd } = store.context(id)
    if (session.agentRuntime !== 'pi' || session.parentSessionId || session.sourceDelegationId) throw new Error('该会话需要在原宿主中修改历史')
    const original = store.messages.read(id)
    const cut = clone && !target ? original.findLastIndex(m => m.type === 'assistant' && uuid(m))
      : target ? original.findIndex(m => m.type === 'assistant' && uuid(m) === target) : -1
    if ((clone || target) && cut < 0) throw new Error('没有可用的回复锚点')
    const retained = original.slice(0, cut + 1)
    const bindings: Record<string, string> = {}
    for (const m of retained) {
      const key = uuid(m)
      const entry = key && session.piEntryBindings?.[key]
      if (key && entry) bindings[key] = entry
    }
    const file = nativeFile(configDir, session)
    const entryId = cut >= 0 ? bindings[uuid(original[cut]!)!] : undefined
    if (cut >= 0 && (!entryId || !file)) throw new Error('缺少对应的原生历史锚点，未修改会话')
    editing.add(id)
    try {
      const fork = entryId && file ? await forkPiNativeSession({ file, sessionDir: dirname(file), cwd, destinationDir: cwd, entryId }) : undefined
      const now = Date.now()
      const next: AgentSessionMeta = {
        ...session, updatedAt: now, revision: (session.revision ?? 0) + 1,
        ...(clone && { id: randomUUID(), createdAt: now, title: `分叉 · ${session.title}`, revision: 0, forkSourceSdkSessionId: session.sdkSessionId }),
        sdkSessionId: fork?.sessionId, piSessionFile: fork?.file, piEntryBindings: bindings,
        piFileCheckpoints: undefined, resumeAtMessageUuid: undefined,
      }
      store.commitHistory(next, retained, clone ? [] : original)
      return { session: structuredClone(next), remainingMessages: retained.length }
    } finally { editing.delete(id) }
  }
  return {
    editing,
    async fork(id: string, target?: string) { return (await withSession(configDir, id, () => branch(id, target, true))).session },
    async rewind(id: string, target?: string) { return { remainingMessages: (await withSession(configDir, id, () => branch(id, target, false))).remainingMessages } },
  }
}
