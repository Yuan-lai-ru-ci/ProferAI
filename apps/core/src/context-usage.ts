import { mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { assertValidProjectSessionId, assertProjectPathSafe } from '@profer/session-store/project-session-paths'
import { join } from 'node:path'
import type { AgentContextUsageSnapshot, SDKMessage } from '@profer/shared'
import { nextContextUsageReading } from './context-usage-reading'

export interface CoreContextUsageIdentity { coreId: string; sessionId: string; runId: string; startedAt: number }
interface Stored extends CoreContextUsageIdentity { snapshot?: AgentContextUsageSnapshot }

/** Core-owned latest context reading. Identity is persisted with the reading to prevent cross-run/session reuse. */
export function createCoreContextUsageStore(configDir: string, coreId: string, clock = Date.now) {
  const directory = (sessionId: string) => join(configDir, 'session-workspaces', assertValidProjectSessionId(sessionId), '.context')
  const file = (sessionId: string) => {
    const path = join(directory(sessionId), 'context-usage.json')
    assertProjectPathSafe(configDir, path)
    return path
  }
  const read = (sessionId: string): Stored | undefined => {
    const path = file(sessionId)
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as Stored
      const snapshot = value.snapshot
      if (value.coreId !== coreId || value.sessionId !== sessionId || typeof value.runId !== 'string' || !value.runId || !Number.isFinite(value.startedAt) || value.startedAt <= 0) return
      if (snapshot && (!Number.isSafeInteger(snapshot.inputTokens) || snapshot.inputTokens <= 0 || [snapshot.outputTokens, snapshot.cacheReadTokens, snapshot.cacheCreationTokens, snapshot.usageUpdatedAt, snapshot.contextWindow].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))) return
      return value
    } catch { return undefined }
  }
  const remove = (sessionId: string): void => { const path = file(sessionId); try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  const save = (value: Stored): void => {
    const target = file(value.sessionId)
    mkdirSync(directory(value.sessionId), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try { writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(temporary, target) }
    finally { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  }
  const get = (sessionId: string): (AgentContextUsageSnapshot & CoreContextUsageIdentity) | null => {
    const value = read(sessionId)
    return value?.coreId === coreId && value.snapshot ? { ...value.snapshot, coreId: value.coreId, sessionId: value.sessionId, runId: value.runId, startedAt: value.startedAt } : null
  }
  const active = new Map<string, CoreContextUsageIdentity>()
  const begin = (identity: CoreContextUsageIdentity): void => { if (identity.coreId !== coreId) throw new Error('context usage Core identity mismatch'); active.set(identity.sessionId, identity) }
  const observe = (identity: CoreContextUsageIdentity, message: SDKMessage, runtimeWindow?: number): AgentContextUsageSnapshot | undefined => {
    if (identity.coreId !== coreId) throw new Error('context usage Core identity mismatch')
    const current = active.get(identity.sessionId)
    if (!current || current.runId !== identity.runId || current.startedAt !== identity.startedAt) return read(identity.sessionId)?.snapshot
    const persisted = read(identity.sessionId)
    const existing = persisted && persisted.coreId === coreId && persisted.runId === identity.runId && persisted.startedAt === identity.startedAt ? persisted : undefined
    const next = nextContextUsageReading(existing?.snapshot, message, runtimeWindow, clock())
    const mainBoundary = message.type === 'system' && message.subtype === 'compact_boundary' && !(message as { parent_tool_use_id?: string; isReplay?: boolean }).parent_tool_use_id && !(message as { isReplay?: boolean }).isReplay
    if (mainBoundary && !next) {
      remove(identity.sessionId)
      return undefined
    }
    if (next) save({ ...identity, snapshot: next })
    return next ?? existing?.snapshot
  }
  const finish = (identity: CoreContextUsageIdentity): void => { if (active.get(identity.sessionId)?.runId === identity.runId) active.delete(identity.sessionId) }
  return { begin, observe, get, remove, finish }
}
