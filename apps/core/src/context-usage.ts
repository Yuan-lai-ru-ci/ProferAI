import { mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { assertValidProjectSessionId, assertProjectPathSafe } from '@profer/session-store/project-session-paths'
import { join } from 'node:path'
import type { AgentContextUsageSnapshot, SDKMessage } from '@profer/shared'
import { nextContextUsageReading } from './context-usage-reading'

export interface CoreContextUsageIdentity { coreId: string; sessionId: string; runId: string; startedAt: number }
interface Stored extends CoreContextUsageIdentity { snapshot?: AgentContextUsageSnapshot }

const CONTEXT_USAGE_CACHE_LIMIT = 128
const CONTEXT_USAGE_FLUSH_INTERVAL_MS = 1000

/** Core-owned latest context reading. Identity is persisted with the reading to prevent cross-run/session reuse. */
export function createCoreContextUsageStore(configDir: string, coreId: string, clock = Date.now) {
  const directory = (sessionId: string) => join(configDir, 'session-workspaces', assertValidProjectSessionId(sessionId), '.context')
  const file = (sessionId: string) => {
    const path = join(directory(sessionId), 'context-usage.json')
    assertProjectPathSafe(configDir, path)
    return path
  }
  const cache = new Map<string, Stored>()
  const pendingWrites = new Map<string, Stored>()
  const flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const lastFlushAt = new Map<string, number>()
  const remember = (sessionId: string, value: Stored): void => {
    if (cache.has(sessionId)) cache.delete(sessionId)
    cache.set(sessionId, value)
    if (cache.size > CONTEXT_USAGE_CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined && !pendingWrites.has(oldest) && !active.has(oldest)) {
        cache.delete(oldest)
        lastFlushAt.delete(oldest)
      }
    }
  }
  const readFromDisk = (sessionId: string): Stored | undefined => {
    const path = file(sessionId)
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as Stored
      const snapshot = value.snapshot
      if (value.coreId !== coreId || value.sessionId !== sessionId || typeof value.runId !== 'string' || !value.runId || !Number.isFinite(value.startedAt) || value.startedAt <= 0) return
      if (snapshot && (!Number.isSafeInteger(snapshot.inputTokens) || snapshot.inputTokens <= 0 || [snapshot.outputTokens, snapshot.cacheReadTokens, snapshot.cacheCreationTokens, snapshot.usageUpdatedAt, snapshot.contextWindow].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))) return
      remember(sessionId, value)
      return value
    } catch { return undefined }
  }
  const read = (sessionId: string): Stored | undefined => {
    const cached = cache.get(sessionId)
    if (cached) return cached
    return readFromDisk(sessionId)
  }
  const clearFlushTimer = (sessionId: string): void => {
    const timer = flushTimers.get(sessionId)
    if (timer) { clearTimeout(timer); flushTimers.delete(sessionId) }
  }
  const writeAtomic = (value: Stored): void => {
    const target = file(value.sessionId)
    mkdirSync(directory(value.sessionId), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try { writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(temporary, target) }
    finally { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
  }
  const flush = (sessionId: string): void => {
    clearFlushTimer(sessionId)
    const pending = pendingWrites.get(sessionId)
    if (!pending) return
    pendingWrites.delete(sessionId)
    writeAtomic(pending)
    lastFlushAt.set(sessionId, clock())
  }
  const remove = (sessionId: string): void => {
    clearFlushTimer(sessionId)
    pendingWrites.delete(sessionId)
    cache.delete(sessionId)
    lastFlushAt.delete(sessionId)
    const path = file(sessionId)
    try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  const save = (value: Stored, immediate = false): void => {
    remember(value.sessionId, value)
    const now = clock()
    const elapsed = now - (lastFlushAt.get(value.sessionId) ?? 0)
    if (immediate || elapsed >= CONTEXT_USAGE_FLUSH_INTERVAL_MS) {
      clearFlushTimer(value.sessionId)
      pendingWrites.delete(value.sessionId)
      writeAtomic(value)
      lastFlushAt.set(value.sessionId, now)
      return
    }
    pendingWrites.set(value.sessionId, value)
    if (!flushTimers.has(value.sessionId)) {
      const delay = Math.max(10, CONTEXT_USAGE_FLUSH_INTERVAL_MS - elapsed)
      const timer = setTimeout(() => { flush(value.sessionId) }, delay)
      timer.unref?.()
      flushTimers.set(value.sessionId, timer)
    }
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
    if (next) save({ ...identity, snapshot: next }, !existing || mainBoundary)
    return next ?? existing?.snapshot
  }
  const finish = (identity: CoreContextUsageIdentity): void => {
    flush(identity.sessionId)
    if (active.get(identity.sessionId)?.runId === identity.runId) active.delete(identity.sessionId)
  }
  return { begin, observe, get, remove, finish }
}
