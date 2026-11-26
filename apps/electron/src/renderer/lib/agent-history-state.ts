import type { CoreMessagePage, CoreMessagePayload, SDKMessage } from '@profer/shared'
import type { CoreTargetsSnapshot } from '../../types/settings'
import type { AgentHistoryLoadResult } from '../components/agent/agent-history-pagination'
import { trimAgentCoreHistoryWindow } from '../components/agent/agent-history-pagination'
import { ownsCoreResources } from '../atoms/core-target-atoms'

export interface AgentHistoryScope {
  targetId: string; coreId: string | null; generation: number
  sessionId: string; workspaceId: string | null; owner: 'core' | 'legacy'
}
export interface CoreHydration { message: SDKMessage; issues: CoreMessagePayload['issues'] }
interface EntryBase {
  scope: AgentHistoryScope
  /** Unique pending/cache incarnation. Removed identities can never be republished. */
  slot: object
  historySeq: number
  optimistic: Map<string, SDKMessage>
}
export type AgentHistoryCacheEntry = EntryBase & (
  | { kind: 'core'; window: CoreMessagePage | null; hydration: Map<string, CoreHydration> }
  | { kind: 'legacy'; history: Extract<AgentHistoryLoadResult, { kind: 'legacy' }> | null }
)
/**
 * 历史缓存身份只认「哪个 Core 权威 + 哪个会话」，不看 `generation`。
 *
 * 传输层重连也会推进 generation（native 预检依赖它拒绝旧代际写入），
 * 但重连不改变 Core 权威、也不改变磁盘上的会话内容。把 generation 算进身份，
 * 会让每次断线重连都丢弃历史窗口：视图回到空态、再整页重读一次。
 * 内容一致性由窗口 revision 对齐（revision 变化时 refresh 整窗替换）。
 */
export const sameHistoryScope = (a: AgentHistoryScope, b: AgentHistoryScope): boolean =>
  a.targetId === b.targetId && a.coreId === b.coreId
  && a.sessionId === b.sessionId && a.workspaceId === b.workspaceId && a.owner === b.owner

export function historyScope(target: CoreTargetsSnapshot, sessionId: string, workspaceId: string | null): AgentHistoryScope | null {
  const selected = target.targets.find(item => item.id === target.currentId)
  const core = ownsCoreResources(target)
  if (!core && !(target.currentId === 'local' && selected?.executionOwner === 'legacy')) return null
  if (core && !selected?.coreId) return null
  return { targetId: target.currentId, coreId: selected?.coreId ?? null, generation: target.generation,
    sessionId, workspaceId, owner: core ? 'core' : 'legacy' }
}
export function pendingHistoryEntry(scope: AgentHistoryScope): AgentHistoryCacheEntry {
  const base = { scope, slot: {}, historySeq: 0, optimistic: new Map<string, SDKMessage>() }
  return scope.owner === 'core' ? { ...base, kind: 'core', window: null, hydration: new Map() }
    : { ...base, kind: 'legacy', history: null }
}
export function storedHistoryMessages(entry: AgentHistoryCacheEntry | undefined): SDKMessage[] {
  return entry?.kind === 'core' ? entry.window?.messages ?? [] : entry?.history?.messages ?? []
}
export function historyCursor(entry: AgentHistoryCacheEntry | undefined) {
  return entry?.kind === 'core' ? { startIndex: entry.window?.startIndex ?? 0, hasMore: entry.window?.hasMore ?? false }
    : entry?.history?.cursor ?? { startIndex: 0, hasMore: false }
}
export function retainedHistoryEntry(entry: AgentHistoryCacheEntry): AgentHistoryCacheEntry {
  if (entry.kind === 'legacy') {
    if (!entry.history) return entry
    const dropped = Math.max(0, entry.history.messages.length - 160)
    const startIndex = entry.history.cursor.startIndex + dropped
    return { ...entry, history: { ...entry.history, messages: entry.history.messages.slice(-160),
      cursor: { startIndex, hasMore: entry.history.cursor.hasMore || dropped > 0 } } }
  }
  if (!entry.window) return entry
  const window = trimAgentCoreHistoryWindow(entry.window, 160).window
  const ids = new Set(window.messages.map(messageUuid))
  return { ...entry, window, hydration: new Map([...entry.hydration].filter(([id]) => ids.has(id))) }
}
export function messageUuid(message: SDKMessage): string | undefined {
  const uuid = (message as { uuid?: unknown }).uuid
  return typeof uuid === 'string' && uuid ? uuid : undefined
}
/** Hydration is a render projection of stored rows, never a replacement CoreWindow. */
export function projectedHistoryMessages(entry: AgentHistoryCacheEntry | undefined): SDKMessage[] {
  const stored = storedHistoryMessages(entry)
  const counts = new Map<string, number>()
  for (const message of stored) { const id = messageUuid(message); if (id) counts.set(id, (counts.get(id) ?? 0) + 1) }
  const hydrated = entry?.kind === 'core' ? stored.map(message => {
    const id = messageUuid(message)
    return id && counts.get(id) === 1 ? entry.hydration.get(id)?.message ?? message : message
  }) : stored
  return entry?.optimistic.size ? [...hydrated, ...entry.optimistic.values()] : hydrated
}
