import type { createStore } from 'jotai'
import type { CoreMessagePayload, SDKMessage, SDKUserMessage } from '@profer/shared'
import { isUserInputMessage } from '@profer/session-core'
import { agentSDKMessagesCacheAtom, agentSessionsAtom, agentStreamingStatesAtom, agentPersistenceMapAtom, agentMessageRefreshAtom, liveMessagesMapAtom, resolvedBlobMessagesAtom, setSessionMessagesCache } from '../atoms/agent-atoms'
import { coreTargetsAtom } from '../atoms/core-target-atoms'
import { canReplaceAgentHistory, decideAgentHistoryLoad } from './agent-persistence'
import { normalizeAgentHistoryResult, normalizeAgentHistoryRefresh, prependAgentCoreHistoryWindow, refreshAgentCoreHistoryWindow } from '../components/agent/agent-history-pagination'
import { AGENT_HISTORY_PAGE_TURNS, retainedTurnOffset, historyScope, sameHistoryScope, pendingHistoryEntry, retainedHistoryEntry, projectedHistoryMessages, storedHistoryMessages, historyCursor, messageUuid, type AgentHistoryCacheEntry } from './agent-history-state'
import { isTaskProgressTool } from '../components/agent/task-progress'

type Store = ReturnType<typeof createStore>
export interface HistoryPorts {
  readPage: (id: string, options: { turns?: number; tail?: number; before?: number }) => Promise<unknown>
  resolvePayload: (id: string, input: { messageUuid: string; expectedRevision: string }) => Promise<CoreMessagePayload>
  readLegacyPayload: (message: SDKMessage) => Promise<unknown>
  legacyHasMore?: (id: string) => boolean
  /** Renderer refresh only: retain the prior user turn if a raw tail starts at assistant output. */
  alignRefreshToUserTurn?: boolean
}
export interface HistorySnapshot {
  entry?: AgentHistoryCacheEntry
  messages: SDKMessage[]
  loaded: boolean; loadingEarlier: boolean; error?: string
}
/** Agent-only controller: each await owns a live store slot and a scope epoch. */
export function createAgentHistoryController(options: HistoryPorts & {
  store: Store; sessionId: string; workspaceId: string | null; pageSize?: number
}) {
  const { store } = options
  const pageSize = options.pageSize ?? 60
  // 首屏按“对话组”切：用户一句 + AI 回复算一组；向上每次再补同样组数。
  const turnsPerPage = AGENT_HISTORY_PAGE_TURNS
  /** tail 模式用于刷新已展开窗口；上限与 Core 的 tail 校验保持一致。 */
  const MAX_TAIL = 1000
  let inputs = { sessionId: options.sessionId, workspaceId: options.workspaceId }
  let disposed = false, epoch = 0, scan = 0
  let active: AgentHistoryCacheEntry | undefined
  let snapshot: HistorySnapshot = { messages: [], loaded: false, loadingEarlier: false }
  const listeners = new Set<() => void>()
  const attempts = new Map<string, object>()
  let sessionRemoved = false
  function scope() {
    if (sessionRemoved) return null
    const session = store.get(agentSessionsAtom).find(item => item.id === inputs.sessionId)
    return historyScope(store.get(coreTargetsAtom), inputs.sessionId, session ? session.workspaceId ?? null : inputs.workspaceId)
  }
  function routeKey() {
    const target = store.get(coreTargetsAtom)
    const selected = target.targets.find(item => item.id === target.currentId)
    return JSON.stringify([scope(), selected?.status, selected?.executionOwner])
  }
  let route = routeKey()
  let knownSession = store.get(agentSessionsAtom).some(item => item.id === inputs.sessionId)
  function emit(patch: Partial<HistorySnapshot> = {}) {
    snapshot = { ...snapshot, entry: active, messages: projectedHistoryMessages(active), ...patch }
    for (const listener of listeners) listener()
  }
  function adoptCache() {
    const currentScope = scope(), cached = store.get(agentSDKMessagesCacheAtom).get(inputs.sessionId)
    active = currentScope && cached && sameHistoryScope(currentScope, cached.scope) ? cached : undefined
    emit({ loaded: !!(active?.kind === 'core' ? active.window : active?.history), loadingEarlier: false, error: undefined })
  }
  function invalidate() { epoch++; scan++; attempts.clear(); active = undefined; adoptCache() }
  let disconnect: (() => void) | undefined
  function connect() {
    if (disconnect) return
    disposed = false
    route = routeKey()
    const unsubscribeRoute = store.sub(coreTargetsAtom, () => {
    const next = routeKey()
    if (next !== route) { route = next; invalidate() }
  })
    const unsubscribeSessions = store.sub(agentSessionsAtom, () => {
    const exists = store.get(agentSessionsAtom).some(item => item.id === inputs.sessionId)
    sessionRemoved = knownSession && !exists || sessionRemoved && !exists
    if (knownSession && !exists) {
      store.set(agentSDKMessagesCacheAtom, prev => { const next = new Map(prev); next.delete(inputs.sessionId); return next })
    }
    knownSession = exists
    const next = routeKey()
    if (next !== route) { route = next; invalidate() }
  })
    const unsubscribeCache = store.sub(agentSDKMessagesCacheAtom, () => {
    const cached = store.get(agentSDKMessagesCacheAtom).get(inputs.sessionId)
    if (active && (cached?.slot !== active.slot || cached?.kind === 'core' && active.kind === 'core' && cached.window?.revision !== active.window?.revision)) {
      invalidate()
    } else if (active && cached && active.optimistic !== cached.optimistic) {
      active = { ...active, optimistic: cached.optimistic }; emit()
    }
  })
    disconnect = () => { unsubscribeRoute(); unsubscribeSessions(); unsubscribeCache() }
  }
  adoptCache()
  function ensure() {
    if (disposed) throw new Error('会话视图已释放')
    const currentScope = scope()
    if (!currentScope) throw new Error('当前会话执行归属尚未确认；不会回退桌面。')
    const target = store.get(coreTargetsAtom)
    if (currentScope.owner === 'core' && target.targets.find(item => item.id === target.currentId)?.status !== 'connected') throw new Error('当前 Core 未连接')
    let cached = store.get(agentSDKMessagesCacheAtom).get(inputs.sessionId)
    if (!cached || !sameHistoryScope(cached.scope, currentScope)) {
      cached = pendingHistoryEntry(currentScope)
      store.set(agentSDKMessagesCacheAtom, prev => setSessionMessagesCache(prev, inputs.sessionId, cached!))
    }
    if (!active || active.slot !== cached.slot) active = cached
    else if (active.historySeq !== cached.historySeq) active = { ...active, historySeq: cached.historySeq }
    return cached
  }
  function ticket(entry: AgentHistoryCacheEntry, seq = entry.historySeq) {
    const capturedEpoch = epoch, capturedInputs = inputs, capturedScope = entry.scope
    return () => {
      const latestScope = scope(), latest = store.get(agentSDKMessagesCacheAtom).get(capturedScope.sessionId)
      return !disposed && epoch === capturedEpoch && inputs === capturedInputs && !!latestScope && sameHistoryScope(capturedScope, latestScope)
        && latest?.slot === entry.slot && latest.historySeq === seq
    }
  }
  function commit(entry: AgentHistoryCacheEntry, valid: () => boolean) {
    let accepted = false
    store.set(agentSDKMessagesCacheAtom, prev => {
      if (!valid()) return prev
      // Set active first so our synchronous cache subscription does not mistake our commit for a foreign revision.
      active = entry; accepted = true
      return setSessionMessagesCache(prev, entry.scope.sessionId, retainedHistoryEntry(entry))
    })
    return accepted
  }
  async function load(earlier: boolean): Promise<boolean> {
    if (disposed || earlier && snapshot.loadingEarlier) return false
    let entry: AgentHistoryCacheEntry
    try { entry = ensure() } catch (error) { emit({ loaded: true, error: String(error) }); return false }
    const base = active!
    const cursor = historyCursor(base)
    if (earlier && !cursor.hasMore) return false
    if (!earlier) scan++
    const seq = entry.historySeq + 1
    entry = { ...entry, historySeq: seq }
    active = { ...base, historySeq: seq }
    store.set(agentSDKMessagesCacheAtom, prev => setSessionMessagesCache(prev, entry.scope.sessionId, entry))
    const valid = ticket(entry, seq)
    const before = earlier ? cursor.startIndex : undefined
    const span = base.kind === 'core' ? base.window ? base.window.endIndex - base.window.startIndex : 0 : base.history?.messages.length ?? 0
    const persistenceAtLoad = store.get(agentPersistenceMapAtom).get(inputs.sessionId)
    const generationAtLoad = store.get(agentStreamingStatesAtom).get(inputs.sessionId)?.startedAt
    emit({ loadingEarlier: earlier, error: undefined })
    try {
      const refreshExpandedWindow = !earlier && retainedTurnOffset(storedHistoryMessages(base)) > 0
      const value = await options.readPage(entry.scope.sessionId,
        earlier ? { turns: turnsPerPage, before }
          : refreshExpandedWindow ? { tail: Math.min(MAX_TAIL, Math.max(pageSize, span + 100)) }
            : { turns: turnsPerPage })
      if (!valid()) return false
      const streamNow = store.get(agentStreamingStatesAtom).get(entry.scope.sessionId)
      const persistenceNow = store.get(agentPersistenceMapAtom).get(entry.scope.sessionId)
      const decision = decideAgentHistoryLoad({ generationAtLoad, generationNow: streamNow?.startedAt, persistenceAtLoad, persistenceNow, streamNow })
      if (decision !== 'apply') {
        // 刷新窗口时，终态回放可能先填入 startedAt；此时没有下一轮终态来触发补读。
        // 仍拒绝旧请求，只在首屏尚无历史时按新代际再读一次。
        const missingInitialPage = !earlier && !snapshot.loaded && generationAtLoad !== streamNow?.startedAt
        if (decision === 'retry' || missingInitialPage) store.set(agentMessageRefreshAtom, prev => new Map(prev).set(entry.scope.sessionId, (prev.get(entry.scope.sessionId) ?? 0) + 1))
        return false
      }
      let normalized = normalizeAgentHistoryResult(value, cursor, entry.kind === 'legacy' ? options.legacyHasMore?.(entry.scope.sessionId) : undefined)
      if (normalized.kind !== entry.kind) throw new Error('会话历史协议与执行归属不匹配；不会回退桌面。')
      // Raw-tail refresh can start in the middle of a turn. If that leaves the visible
      // window without any real user input, prepend the immediately preceding complete
      // turn so the renderer never presents the assistant as the start of the conversation.
      const firstConversationMessage = normalized.kind === 'core'
        ? normalized.messages.find(message => message.type === 'assistant'
          || message.type === 'user' && isUserInputMessage(message as SDKUserMessage))
        : undefined
      if (!earlier && options.alignRefreshToUserTurn && normalized.kind === 'core' && firstConversationMessage?.type === 'assistant'
        && normalized.window.startIndex > 0) {
        const previousValue = await options.readPage(entry.scope.sessionId, {
          turns: 1,
          before: normalized.window.startIndex,
        })
        if (!valid()) return false
        const previous = normalizeAgentHistoryResult(previousValue, normalized.cursor)
        if (previous.kind !== 'core') throw new Error('会话历史协议与执行归属不匹配；不会回退桌面。')
        normalized = prependAgentCoreHistoryWindow(previous.window, normalized.window)
      }
      // Keep optimistic updates made while the read was in flight.
      const optimistic = new Map(store.get(agentSDKMessagesCacheAtom).get(entry.scope.sessionId)!.optimistic)
      for (const message of normalized.messages) { const id = messageUuid(message); if (id) optimistic.delete(id) }
      let next: AgentHistoryCacheEntry
      if (normalized.kind === 'core' && base.kind === 'core') {
        const window = earlier && base.window ? prependAgentCoreHistoryWindow(normalized.window, base.window).window
          : refreshAgentCoreHistoryWindow(normalized.window, refreshExpandedWindow ? base.window : null).window
        next = { ...entry, kind: 'core', window, optimistic,
          hydration: base.window?.revision === window.revision ? base.hydration : new Map() }
      } else if (normalized.kind === 'legacy' && base.kind === 'legacy') {
        const history = earlier ? { ...normalized, messages: [...normalized.messages, ...storedHistoryMessages(base)] }
          : normalizeAgentHistoryRefresh(normalized, refreshExpandedWindow ? base.history?.cursor.startIndex ?? null : null)
        if (history.kind !== 'legacy') throw new Error('INVALID_LEGACY_HISTORY')
        next = { ...entry, kind: 'legacy', history, optimistic }
      } else throw new Error('INVALID_HISTORY_OWNER')
      if (!commit(next, valid)) return false
      emit({ loaded: true })
      if (!earlier && valid() && canReplaceAgentHistory(persistenceNow, streamNow) && !streamNow?.running && !streamNow?.awaitingOwnerTerminal) {
        store.set(agentStreamingStatesAtom, prev => {
          if (!valid()) return prev
          const state = prev.get(entry.scope.sessionId)
          if (!state || state.running || state.awaitingOwnerTerminal || !canReplaceAgentHistory(store.get(agentPersistenceMapAtom).get(entry.scope.sessionId), state)) return prev
          const map = new Map(prev)
          map.set(entry.scope.sessionId, { ...state, content: '',
            toolActivities: state.toolActivities.filter(item => isTaskProgressTool(item.toolName)) })
          return map
        })
        store.set(liveMessagesMapAtom, prev => {
          if (!valid()) return prev
          const now = store.get(agentStreamingStatesAtom).get(entry.scope.sessionId)
          if (now?.running || now?.awaitingOwnerTerminal || !canReplaceAgentHistory(store.get(agentPersistenceMapAtom).get(entry.scope.sessionId), now)) return prev
          const next = new Map(prev); next.delete(entry.scope.sessionId); return next
        })
      }
      return true
    } catch (error) {
      if (valid()) emit({ loaded: true, error: error instanceof Error ? error.message : String(error) })
      return false
    } finally { if (valid()) emit({ loadingEarlier: false }) }
  }
  function optimistic(message: SDKMessage | undefined, removeId?: string) {
    if (disposed) return
    const cached = ensure(), current = active!
    const values = new Map(cached.optimistic)
    const id = message && messageUuid(message)
    if (message && id) values.set(id, message)
    if (removeId) values.delete(removeId)
    const valid = ticket(cached)
    if (commit({ ...current, optimistic: values }, valid)) emit()
  }
  async function hydrate(message: SDKMessage): Promise<void> {
    const entry = ensure(), base = active!, id = messageUuid(message)
    if (!id) throw new Error('缺少稳定消息标识，无法加载全文')
    if (base.kind === 'core' && (!base.window || base.window.messages.filter(row => messageUuid(row) === id).length !== 1)) throw new Error('消息标识不唯一或不属于当前持久化窗口')
    const validScope = ticket(entry), attempt = {}, revision = base.kind === 'core' ? base.window?.revision : undefined
    attempts.set(id, attempt)
    const valid = () => validScope() && attempts.get(id) === attempt && (active?.kind !== 'core' || active.window?.revision === revision)
    if (base.kind === 'legacy') {
      const resolved = await options.readLegacyPayload(message)
      if (!valid()) return
      if (!resolved || typeof resolved !== 'object' || messageUuid(resolved as SDKMessage) !== id) throw new Error('INVALID_LEGACY_PAYLOAD')
      store.set(resolvedBlobMessagesAtom, prev => {
        if (!valid()) return prev
        return new Map(prev).set(entry.scope.sessionId, new Map(prev.get(entry.scope.sessionId)).set(id, resolved as SDKMessage))
      })
      return
    }
    const result = await options.resolvePayload(entry.scope.sessionId, { messageUuid: id, expectedRevision: revision! })
    if (!valid()) return
    if (result.revision !== revision || messageUuid(result.message) !== id || typeof result.message?.type !== 'string' || !Array.isArray(result.issues)
      || result.issues.some(issue => !issue || typeof issue.path !== 'string' || typeof issue.code !== 'string')) throw new Error('INVALID_CORE_PAYLOAD')
    if (active?.kind !== 'core') return
    const hydration = new Map(active.hydration).set(id, { message: result.message, issues: result.issues })
    if (commit({ ...active, hydration }, valid)) emit()
    if (result.issues.length) throw new Error(`${result.issues.length} 段原文不可用；已显示可验证内容`)
  }
  return {
    connect,
    captureCurrent: () => active ? ticket(active) : () => false,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: () => load(false), loadEarlier: () => load(true), hydrate,
    appendOptimistic: (message: SDKMessage) => optimistic(message),
    removeOptimistic: (id: string) => optimistic(undefined, id),
    isCurrent: () => !disposed && routeKey() === route && !!active && store.get(agentSDKMessagesCacheAtom).get(inputs.sessionId)?.slot === active.slot,
    /**
     * 回退已提交：Core 已经截断会话，当前窗口内容属于旧版本。
     *
     * 不清缓存、不把视图打成「加载中」——保留已显示的消息与滚动位置，
     * 只作废在途读取/水合（它们带着旧 revision）。随后由外部 refresh 用
     * 权威窗口原地替换，避免整页重载。
     */
    discardStaleReadsAfterRewind() {
      epoch++; scan++; attempts.clear(); emit({ loadingEarlier: false })
    },
    setScopeInputs(next: typeof inputs) {
      if (next.sessionId === inputs.sessionId && next.workspaceId === inputs.workspaceId) return
      sessionRemoved = false; inputs = next; route = routeKey(); invalidate()
    },
    async ensureExplorationAnchor(id: string) {
      const handle = ++scan
      while (!disposed && handle === scan && active && !storedHistoryMessages(active).some(row => messageUuid(row) === id) && historyCursor(active).hasMore) {
        if (!await load(true)) break
      }
    },
    cancelExplorationScan() { scan++ },
    dispose() { disposed = true; epoch++; scan++; attempts.clear(); disconnect?.(); disconnect = undefined; listeners.clear() },
  }
}
export type AgentHistoryController = ReturnType<typeof createAgentHistoryController>
