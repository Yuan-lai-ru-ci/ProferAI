import { randomUUID } from 'node:crypto'
import { constants, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncDirectoryBestEffortSync } from '../../../packages/session-store/src/atomic-write'
import { dirname, join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@profer/shared'
import { assertResourcePath } from './resource-paths'

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
export interface ManagedSessionMoveEntry { id: string; from: string; revision: number }
type MoveEntry = ManagedSessionMoveEntry

/** Pure whole-index CAS; the runtime persists its return value once via its existing writeIndex path. */
export function stageManagedSessionMove(current: readonly AgentSessionMeta[], entries: readonly MoveEntry[], to: string): AgentSessionMeta[] {
  const ids = new Map(entries.map(entry => [entry.id, entry]))
  if (ids.size !== entries.length || entries.some(entry => !current.some(meta => meta.id === entry.id && meta.workspaceId === entry.from
    && (meta.revision ?? 0) === entry.revision && meta.storageLayout !== 'project'))) throw new Error('WORKSPACE_MOVE_CONFLICT')
  return current.map(meta => ids.has(meta.id) ? { ...meta, revision: (meta.revision ?? 0) + 1, workspaceId: to, storageLayout: 'managed' } : meta)
}
interface WorkspaceMoveRecord { version: 1; operationId: string; to: string; phase: 'pending' | 'completed'; entries: MoveEntry[] }

/** Managed→managed is an index-only transfer: message/blob/workbench roots are keyed by Core and session.
 * Native histories have their own cwd semantics; refuse rather than publish stale resume state. */
export function createCoreManagedSessionMove(input: {
  configDir: string
  list(): readonly AgentSessionMeta[]
  workspace(id: string): AgentWorkspace | undefined
  busy(id: string): boolean
  blocked(workspaceId: string): boolean
  /** Atomic authoritative index CAS across the whole subtree, not updateMeta(id) in a loop. */
  commit(entries: readonly MoveEntry[], to: string): void
}) {
  function pathFor(operationId: string): string { return assertResourcePath(join(input.configDir, 'core-layout-transfers', `${operationId}.json`)) }
  function read(operationId: string): WorkspaceMoveRecord | undefined {
    const path = pathFor(operationId)
    if (!existsSync(path)) return
    const st = lstatSync(path)
    if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) throw new Error('WORKSPACE_MOVE_JOURNAL_INVALID')
    const record = JSON.parse(readFileSync(path, 'utf8')) as WorkspaceMoveRecord
    if (!record || record.version !== 1 || record.operationId !== operationId || !validId(record.to) || !['pending', 'completed'].includes(record.phase)
      || !Array.isArray(record.entries) || !record.entries.length || record.entries.some(item => !item || !validId(item.id) || !validId(item.from) || !Number.isSafeInteger(item.revision) || item.revision < 0 || item.from === record.to)
      || new Set(record.entries.map(entry => entry.id)).size !== record.entries.length) throw new Error('WORKSPACE_MOVE_JOURNAL_INVALID')
    return record
  }
  function write(record: WorkspaceMoveRecord): void {
    const path = pathFor(record.operationId), folder = dirname(path), tmp = `${path}.${randomUUID()}.tmp`
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    try {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(tmp, path)
      syncDirectoryBestEffortSync(folder)
    } finally { try { unlinkSync(tmp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  }
  function checkWorkspace(id: string): void {
    const workspace = input.workspace(id)
    if (!workspace || workspace.storageMode === 'project' || workspace.isDeleted || input.blocked(id)) throw new Error('WORKSPACE_MOVE_UNSUPPORTED_LAYOUT')
  }
  function checkSession(session: AgentSessionMeta): void {
    if (input.busy(session.id)) throw new Error('WORKSPACE_MOVE_BUSY')
    if (session.storageLayout === 'project' || session.sdkSessionId || session.piSessionFile || session.forkSourceSdkSessionId || session.forkSourceDir || session.pendingRewindNotice
      || Object.keys(session.piFileCheckpoints ?? {}).length || Object.keys(session.piEntryBindings ?? {}).length || session.presetReference?.presetScope === 'workspace') throw new Error('WORKSPACE_MOVE_UNSUPPORTED_LAYOUT')
  }
  function move(sessionId: unknown, to: unknown, operationId: unknown) {
    if (!validId(sessionId) || !validId(to) || !validId(operationId)) throw new Error('INVALID_DOMAIN_REQUEST')
    const metas = input.list(), byId = new Map(metas.map(meta => [meta.id, meta])), current = byId.get(sessionId)
    if (!current?.workspaceId) throw new Error('SESSION_NOT_FOUND')
    let intent = read(operationId)
    if (intent && (intent.to !== to || intent.entries[0]?.id !== sessionId)) throw new Error('WORKSPACE_MOVE_CONFLICT')
    if (intent?.phase === 'completed') {
      if (current.workspaceId !== to) throw new Error('WORKSPACE_MOVE_CONFLICT')
      return current
    }
    checkWorkspace(to)
    if (!intent) {
      if (current.workspaceId === to) return current
      checkWorkspace(current.workspaceId)
      if (current.parentSessionId && current.sourceDelegationId && current.delegationRelation !== 'independent') throw new Error('WORKSPACE_MOVE_REQUIRES_PARENT')
      const entries: MoveEntry[] = [], seen = new Set<string>()
      function walk(meta: AgentSessionMeta): void {
        if (seen.has(meta.id) || entries.length >= 500 || meta.workspaceId !== current!.workspaceId) throw new Error('WORKSPACE_MOVE_CONFLICT')
        seen.add(meta.id); checkSession(meta)
        entries.push({ id: meta.id, from: meta.workspaceId!, revision: meta.revision ?? 0 })
        for (const child of metas) if (child.parentSessionId === meta.id && child.sourceDelegationId && child.delegationRelation !== 'independent') walk(child)
      }
      walk(current)
      intent = { version: 1, phase: 'pending', operationId, to, entries }
      write(intent)
    }
    const applied = intent.entries.every(entry => byId.get(entry.id)?.workspaceId === to && (byId.get(entry.id)?.revision ?? 0) === entry.revision + 1)
    if (!applied) {
      const selection = new Set(intent.entries.map(entry => entry.id))
      if (metas.some(meta => meta.parentSessionId && selection.has(meta.parentSessionId) && meta.sourceDelegationId && meta.delegationRelation !== 'independent' && !selection.has(meta.id))) throw new Error('WORKSPACE_MOVE_CONFLICT')
      for (const entry of intent.entries) {
        const meta = byId.get(entry.id)
        if (!meta || meta.workspaceId !== entry.from || (meta.revision ?? 0) !== entry.revision) throw new Error('WORKSPACE_MOVE_CONFLICT')
        checkWorkspace(entry.from); checkSession(meta)
      }
      input.commit(intent.entries, to)
    }
    write({ ...intent, phase: 'completed' })
    const result = input.list().find(item => item.id === sessionId)
    if (!result || result.workspaceId !== to) throw new Error('WORKSPACE_MOVE_CONFLICT')
    return result
  }
  return { move }
}
