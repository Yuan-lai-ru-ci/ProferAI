import { useAtomValue, useStore } from 'jotai'
import { coreTargetsAtom, ownsCoreResources } from '@/atoms/core-target-atoms'
import { agentSessionContextUsageEpochAtomFamily, agentSessionStreamingStateAtomFamily, agentStreamingStatesAtom } from '@/atoms/agent-atoms'
import { useEffect, useMemo, useState } from 'react'
import type { AgentContextUsageSnapshot } from '@profer/shared'
import type { CoreTargetsSnapshot } from '@/types/settings'

type LiveUsage = Partial<AgentContextUsageSnapshot> & { isCompacting?: boolean; running?: boolean; runId?: string; startedAt?: number }
type CoreReading = AgentContextUsageSnapshot & { coreId?: unknown; sessionId?: unknown; runId?: unknown; startedAt?: unknown }

/** 每次读取独占回调；切换会话或实时读数到达后的迟到响应直接丢弃。 */
export function readSessionContextUsage(
  sessionId: string,
  read: ((id: string) => Promise<AgentContextUsageSnapshot | null>) | undefined,
  publish: (snapshot: AgentContextUsageSnapshot) => void,
): () => void {
  let active = true
  let pending: Promise<AgentContextUsageSnapshot | null> | undefined
  try { pending = read?.(sessionId) } catch { return () => { active = false } }
  void pending?.then(usage => {
    if (active && usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens > 0) publish(usage)
  }).catch(() => { /* Core/旧宿主不可读时保持隐藏，绝不回退桌面。 */ })
  return () => { active = false }
}

function routeKey(target: CoreTargetsSnapshot): string {
  const selected = target.targets.find(item => item.id === target.currentId)
  return JSON.stringify([target.currentId, target.generation, selected?.coreId, selected?.status, selected?.executionOwner, ownsCoreResources(target)])
}

function liveKey(live?: LiveUsage | null): string {
  return JSON.stringify([live?.runId, live?.startedAt, live?.running, live?.isCompacting,
    live?.inputTokens, live?.outputTokens, live?.contextWindow, live?.cacheReadTokens, live?.cacheCreationTokens, live?.usageUpdatedAt])
}

function coreSessionId(sessionId: string, target: CoreTargetsSnapshot): string | null {
  if (target.currentId === 'local') return sessionId.startsWith('core:') ? null : sessionId
  const selected = target.targets.find(item => item.id === target.currentId)
  const prefix = `core:${encodeURIComponent(selected?.coreId ?? '')}:`
  return selected?.coreId && sessionId.startsWith(prefix) ? sessionId.slice(prefix.length) || null : null
}

/** 同一份读数：token 完全一致时，只剩时间戳差异（Core 持久化时钟 vs 桌面事件时钟）。 */
function sameReading(usage: CoreReading, live: LiveUsage): boolean {
  return usage.inputTokens === live.inputTokens && usage.outputTokens === live.outputTokens
    && usage.cacheReadTokens === live.cacheReadTokens && usage.cacheCreationTokens === live.cacheCreationTokens
}

export function acceptsCoreReading(usage: CoreReading, coreId: string, sessionId: string, live?: LiveUsage | null): boolean {
  if (usage.coreId !== coreId || usage.sessionId !== sessionId || typeof usage.runId !== 'string' || !usage.runId
    || typeof usage.startedAt !== 'number' || !Number.isFinite(usage.startedAt) || usage.startedAt <= 0) return false
  if (live?.runId && (usage.runId !== live.runId || usage.startedAt !== live.startedAt)) return false
  // 乐观发送还没有 Core 确认身份，不能用上轮快照填充本轮。
  if (live?.running && !live.runId) return false
  // 读数本身相同就不要拿墙钟比新旧：Core 持久化与桌面事件各用自己进程的 Date.now()，
  // 同一份读数会差几毫秒，按「旧」丢掉会让本轮读数永远不显示（上下文用量按钮消失）。
  if (live && live.usageUpdatedAt != null && !sameReading(usage, live)
    && (usage.usageUpdatedAt == null || usage.usageUpdatedAt < live.usageUpdatedAt)) return false
  return true
}

export function useSessionContextUsage(sessionId: string, live?: LiveUsage | null): AgentContextUsageSnapshot | null {
  const store = useStore()
  const target = useAtomValue(coreTargetsAtom)
  const observed = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const usageLive = observed ?? live
  const coreOwned = ownsCoreResources(target)
  const route = routeKey(target)
  const readingKey = liveKey(usageLive)
  const selected = target.targets.find(item => item.id === target.currentId)
  const legacy = target.currentId === 'local' && selected?.executionOwner === 'legacy' && !coreOwned
  const usageEpoch = useAtomValue(agentSessionContextUsageEpochAtomFamily(sessionId))
  const rawSessionId = coreOwned ? coreSessionId(sessionId, target) : sessionId
  const { inputTokens, outputTokens, contextWindow, cacheReadTokens, cacheCreationTokens, usageUpdatedAt } = usageLive ?? {}
  const current = useMemo(() => legacy && inputTokens != null && Number.isSafeInteger(inputTokens) && inputTokens > 0
    ? { inputTokens, outputTokens, contextWindow, cacheReadTokens, cacheCreationTokens, usageUpdatedAt }
    : null, [legacy, inputTokens, outputTokens, contextWindow, cacheReadTokens, cacheCreationTokens, usageUpdatedAt])
  // AgentView 的扁平 usage 不保留 Core/session 来源，Core 数值只从带身份的 IPC 快照采纳。
  // live 的读数/生命周期变化负责刷新；无 token 的 compact 结果不能复用旧 saved。
  const request = useMemo(() => ({ sessionId, route, readingKey, usageEpoch }), [sessionId, route, readingKey, usageEpoch])
  const [saved, setSaved] = useState<{ request: typeof request; usage: AgentContextUsageSnapshot } | null>(null)
  useEffect(() => {
    if ((!coreOwned && !legacy) || current || !rawSessionId || usageLive?.isCompacting) return
    if (coreOwned && (!selected?.coreId || selected.status !== 'connected')) return
    // 回执先检查实时 store，不能只等 React effect cleanup：切 Core/新 usage 可先于重渲染。
    const capturedLive = liveKey(store.get(agentStreamingStatesAtom).get(sessionId))
    return readSessionContextUsage(sessionId, window.electronAPI.getAgentContextUsageSnapshot, usage => {
      if (routeKey(store.get(coreTargetsAtom)) !== route
        || store.get(agentSessionContextUsageEpochAtomFamily(sessionId)) !== usageEpoch
        || liveKey(store.get(agentStreamingStatesAtom).get(sessionId)) !== capturedLive) return
      if (coreOwned && !acceptsCoreReading(usage, selected!.coreId!, rawSessionId, usageLive)) return
      setSaved({ request, usage })
    })
  }, [request, current, rawSessionId, coreOwned, legacy, store])
  return current ?? (saved?.request === request ? saved.usage : null)
}
