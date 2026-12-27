import { terminalSelection, type TerminalCatalog, type TerminalHost } from '@profer/agent-host'
import { CoreClient, CoreClientError, type CoreSession } from './core-client'
import { followSession, sessionSummary } from './session-follow'
import { startClientRun } from './session-run'

/** 薄适配器：与桌面共用 profer.v1、HTTP、事件游标和恢复流程。关闭仅断开这个客户端。 */
export async function connectSessionHost(client: CoreClient, changed: (id: string) => void): Promise<TerminalHost> {
  const lifetime = new AbortController()
  const catalog = (id: string) => client.nativeOperation<TerminalCatalog>(id, 'session_catalog')
  let watched: string | undefined
  const remove = client.addEventListener(frame => {
    if (frame.sessionId !== watched) return
    const payload = frame.payload as { kind?: string; event?: { type?: string } } | undefined
    if (payload?.kind === 'session_projection' || payload?.kind === 'session_meta') changed(frame.sessionId)
  })
  const status = client.addStatusListener(state => { if (state === 'open' && watched) changed(watched) })
  async function close() {
    lifetime.abort()
    remove(); status(); client.close()
  }
  try { await client.connect() } catch (error) { await close(); throw error }
  return {
    follow: (id, observer, signal) => followSession(client, id, observer, AbortSignal.any([signal, lifetime.signal])),
    workspaces: { list: () => client.listWorkspaces() },
    sessions: {
      async list() { return (await client.listSessions()).filter(s => !s.draft).map(sessionSummary) },
      async get(id) {
        try { return sessionSummary((await client.getSessionDetail(id)).session) }
        catch (error) { if (error instanceof CoreClientError && error.status === 404) return undefined; throw error }
      },
      async create(input) { return sessionSummary(await client.createSession({ ...input, strictSelection: true, useCoreDefaults: true })) },
      async messages(id) { watched = id; return [...await client.getMessages(id)] },
      catalog,
      async configure(id, change, revision) {
        const expectedRevision = revision ?? sessionSummary((await client.getSessionDetail(id)).session).revision ?? 0
        const patch = terminalSelection(await catalog(id), change)
        return sessionSummary(await client.updateSessionMeta(id, { ...patch, expectedRevision }))
      },
      async restartMcp(id, name) { await client.nativeOperation(id, 'session_restart_mcp', { name }) },
      async fork(id, uuid) {
        const snapshot = await client.nativeSnapshot(id)
        const last = snapshot.messages?.findLast(m => m.type === 'assistant' && typeof m.uuid === 'string')
        const target = uuid ?? (last?.type === 'assistant' ? last.uuid : undefined)
        if (!target) throw new Error('会话还没有可分叉的回复')
        return sessionSummary(await client.nativeOperation<CoreSession>(id, 'fork', { revision: snapshot.revision, upToMessageUuid: target }))
      },
      async rewind(id, assistantMessageUuid) {
        const { revision } = await client.nativeSnapshot(id)
        return client.nativeOperation(id, 'rewind', { revision, assistantMessageUuid })
      },
    },
    runs: { start: input => startClientRun(client, input, lifetime.signal) },
    close,
  }
}
