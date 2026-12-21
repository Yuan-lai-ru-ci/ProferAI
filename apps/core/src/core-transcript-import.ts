import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createSessionStorePaths, sessionMessagesPathForLayout } from '../../../packages/session-store/src/paths'
import { resolveOwnedSessionLayout } from '../../../packages/session-store/src/owned-session-layout'
import type { AgentSessionMeta, AgentWorkspace, SDKMessage } from '@profer/shared'
import type { CoreAgentPayloadHost } from './core-agent-payload-host'
import { assertResourcePath } from './resource-paths'
import { syncDirectoryBestEffortSync as syncDirectory } from '../../../packages/session-store/src/atomic-write'

type ImportInput = { workspaceId: string; importId: string; title: string; runtime: 'pi' | 'claude'; messages: SDKMessage[]; checksum: string }
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
interface RecordV1 { version: 1; identity: string; status: 'pending' | 'completed'; meta: AgentSessionMeta }
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function read(path: string): string | undefined {
  try {
    const st = lstatSync(assertResourcePath(path))
    if (!st.isFile() || st.nlink !== 1 || st.size > 2 * 1024 * 1024) throw new Error('LAYOUT_IMPORT_FILE_UNSAFE')
    return readFileSync(path, 'utf8')
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
/** Host publishes the catalog entry once the destination messages are durable. Same import ID resumes after interruption. */
export function createCoreTranscriptImport(ports: {
  configDir: string
  host: CoreAgentPayloadHost
  getMeta(id: string): AgentSessionMeta | undefined
  workspace(id: string): AgentWorkspace | undefined
  blockedWorkspace(id: string): boolean
  deletedSession(id: string): boolean
  /** Insert a fresh session through the authoritative Core index; do not fabricate native resume state. */
  publish(meta: AgentSessionMeta): void
}) {
  const folder = join(ports.configDir, 'core-layout-transfers')
  function write(path: string, body: string, replace: boolean) {
    const parent = dirname(assertResourcePath(path)), tmp = `${path}.${randomUUID()}.tmp`
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    try {
      const fd = openSync(tmp, 'wx', 0o600)
      try { writeFileSync(fd, body); fsyncSync(fd) } finally { closeSync(fd) }
      if (replace) renameSync(tmp, path)
      else { linkSync(tmp, path); unlinkSync(tmp) }
      syncDirectory(parent)
    } finally { try { unlinkSync(tmp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  }
  return (input: ImportInput) => {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(input.importId) || !/^[a-f0-9]{64}$/.test(input.checksum)) throw new Error('INVALID_DOMAIN_REQUEST')
    const workspace = ports.workspace(input.workspaceId)
    if (!workspace || workspace.isDeleted || ports.blockedWorkspace(input.workspaceId)) throw new Error('LAYOUT_IMPORT_WORKSPACE_UNAVAILABLE')
    const layout = workspace.storageMode === 'project' ? 'project' : 'managed'
    let projectIdentity: string | undefined
    if (layout === 'project') {
      if (!workspace.rootPath) throw new Error('LAYOUT_IMPORT_WORKSPACE_UNAVAILABLE')
      const root = assertResourcePath(workspace.rootPath), stat = lstatSync(root)
      if (!stat.isDirectory() || root !== realpathSync(root) || resolve(workspace.rootPath) !== root) throw new Error('LAYOUT_IMPORT_WORKSPACE_UNAVAILABLE')
      projectIdentity = `${root}:${stat.dev}:${stat.ino}`
    }
    const path = join(folder, `transcript-${hash(input.importId)}.json`), identity = hash(JSON.stringify([input.workspaceId, input.checksum, projectIdentity]))
    const raw = read(path)
    let intent: RecordV1
    if (raw) {
      intent = JSON.parse(raw) as RecordV1
      if (intent.version !== 1 || intent.identity !== identity || !['pending', 'completed'].includes(intent.status) || !intent.meta || !UUID.test(intent.meta.id)
        || intent.meta.workspaceId !== workspace.id || intent.meta.storageLayout !== layout || intent.meta.agentRuntime !== input.runtime || intent.meta.title !== input.title) throw new Error('LAYOUT_IMPORT_CONFLICT')
    } else {
      const now = Date.now()
      intent = { version: 1, identity, status: 'pending', meta: { id: randomUUID(), workspaceId: workspace.id, storageLayout: layout, agentCwdMode: 'project', title: input.title, agentRuntime: input.runtime, revision: 0, createdAt: now, updatedAt: now } }
      write(path, JSON.stringify(intent), false)
    }
    const meta = intent.meta
    if (ports.deletedSession(meta.id)) throw new Error('LAYOUT_IMPORT_CONFLICT')
    const existing = ports.getMeta(meta.id)
    if (intent.status === 'completed') {
      if (!existing || existing.workspaceId !== workspace.id) throw new Error('LAYOUT_IMPORT_CONFLICT')
      return existing
    }
    if (existing && (existing.workspaceId !== workspace.id || existing.createdAt !== meta.createdAt || existing.storageLayout !== layout)) throw new Error('LAYOUT_IMPORT_CONFLICT')
    // 旧归档来源必须与已发布会话一致才能复用同一 importId；不能把一个可执行来源静默挂到别的历史上。
    if (existing && existing.agentRuntime !== meta.agentRuntime) throw new Error('LAYOUT_IMPORT_CONFLICT')
    const writer = ports.host.beginFor(meta)
    try {
      const sessionLayout = resolveOwnedSessionLayout(meta, workspace)
      const dest = sessionMessagesPathForLayout(createSessionStorePaths(ports.configDir), meta.id, sessionLayout)
      const bytes = input.messages.map(message => ports.host.codec.serialize({ kind: 'agent', id: meta.id }, message, writer.context)).join('\n') + (input.messages.length ? '\n' : '')
      const current = read(dest)
      if (current !== undefined && current !== bytes) throw new Error('LAYOUT_IMPORT_CONFLICT')
      if (sessionLayout.kind === 'project' && current === undefined) {
        if (existing || !sessionLayout.dataDir) throw new Error('LAYOUT_IMPORT_CONFLICT')
        const dataDir = assertResourcePath(sessionLayout.dataDir), parent = dirname(dataDir)
        const stageRoot = assertResourcePath(join(workspace.rootPath!, '.profer', 'core-layout-staging'))
        mkdirSync(stageRoot, { recursive: true, mode: 0o700 }); mkdirSync(parent, { recursive: true, mode: 0o700 })
        const stage = join(stageRoot, randomUUID())
        mkdirSync(stage, { mode: 0o700 })
        write(join(stage, 'messages.jsonl'), bytes, false)
        write(join(stage, 'session.json'), JSON.stringify(meta), false)
        if (existsSync(dataDir)) throw new Error('LAYOUT_IMPORT_CONFLICT')
        renameSync(stage, dataDir)
        syncDirectory(parent); syncDirectory(stageRoot)
      } else if (current === undefined) {
        if (existing) throw new Error('LAYOUT_IMPORT_CONFLICT')
        write(dest, bytes, false)
      }
      if (!existing) ports.publish(meta)
      writer.complete()
      write(path, JSON.stringify({ ...intent, status: 'completed' }), true)
      return ports.getMeta(meta.id) ?? meta
    } finally { writer.release() }
  }
}
