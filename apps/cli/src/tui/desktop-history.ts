import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isValidProjectSessionId } from '@profer/session-store/project-session-paths'
import type { TerminalHost } from '@profer/agent-host'
import type { AgentWorkspace } from '@profer/shared'
import { createSessionStorePaths, createSyncSessionIndexStore, createSyncSessionMessageStore, registerOwnedSessionLayout } from '@profer/session-store'

/** 未升级的桌面仍在运行：只查看已落盘历史，不修复索引、不申请写锁、不发送消息。 */
export function desktopHistory(configDir: string): TerminalHost {
  const paths = createSessionStorePaths(configDir)
  const index = createSyncSessionIndexStore(() => paths.sessionsIndex, { readOnly: () => true })
  const messages = createSyncSessionMessageStore(() => paths)
  function spaces(): AgentWorkspace[] {
    const catalog = JSON.parse(readFileSync(join(configDir, 'agent-workspaces.json'), 'utf8'))
    return catalog.workspaces.filter((w: AgentWorkspace) => !w.archived && !w.isDeleted)
  }
  function get(id: string) {
    if (!isValidProjectSessionId(id)) return
    const meta = index.get(id)
    if (!meta || meta.draft || meta.archived || !spaces().some(w => w.id === meta.workspaceId)) return
    return meta
  }
  async function unavailable(): Promise<never> {
    throw new Error('桌面只读。请升级桌面版，或退出桌面后重新运行 profer -r。')
  }
  return {
    workspaces: { async list() { return spaces() } },
    sessions: {
      async list() {
        const ids = new Set(spaces().map(w => w.id))
        return index.list().filter(s => s.workspaceId && ids.has(s.workspaceId) && !s.archived && !s.draft)
      },
      async get(id) { return get(id) },
      async messages(id) {
        const session = get(id)
        if (!session) throw new Error('会话不可用')
        registerOwnedSessionLayout(session, spaces().find(w => w.id === session.workspaceId))
        return messages.read(id)
      },
      create: unavailable, configure: unavailable, restartMcp: unavailable, catalog: unavailable,
      fork: unavailable, rewind: unavailable,
    },
    runs: { start: unavailable }, async close() {},
  }
}
