import type { AgentSessionMeta, AgentSessionUiProjection } from '@profer/shared'

/**
 * 草稿标记集合的幂等增删。
 *
 * 草稿可见性由两处状态共同决定：主进程持久化的 `AgentSessionMeta.draft`，与 renderer
 * 内存里的 `draftSessionIdsAtom`。两者必须保持一致，否则会话会卡在错误的可见性上
 * （典型：主进程已晋升为正式，内存标记没清，项目列表就一直把它当草稿藏着）。
 */
export function addDraftSessionId(
  ids: Set<string>,
  sessionId: string,
): Set<string> {
  if (ids.has(sessionId)) return ids
  const next = new Set(ids)
  next.add(sessionId)
  return next
}

export function removeDraftSessionId(
  ids: Set<string>,
  sessionId: string,
): Set<string> {
  if (!ids.has(sessionId)) return ids
  const next = new Set(ids)
  next.delete(sessionId)
  return next
}

/** 按会话的持久化 draft 标记同步内存草稿集：是草稿则标记，已晋升则清除。 */
export function syncDraftSessionId(
  ids: Set<string>,
  session: Pick<AgentSessionMeta, 'id' | 'draft'>,
): Set<string> {
  return session.draft === true
    ? addDraftSessionId(ids, session.id)
    : removeDraftSessionId(ids, session.id)
}

/** 按最近更新时间排序 Agent 会话，保持与主进程 listAgentSessions 一致。 */
export function sortAgentSessionsByUpdatedAtDesc(
  sessions: readonly AgentSessionMeta[],
): AgentSessionMeta[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 用后端返回的新元数据替换本地条目，并按最近更新时间重新排序。 */
export function replaceAgentSessionInFreshnessOrder(
  sessions: readonly AgentSessionMeta[],
  updated: AgentSessionMeta,
): AgentSessionMeta[] {
  const existing = sessions.find((session) => session.id === updated.id)
  if (existing && (updated.revision ?? 0) < (existing.revision ?? 0)) return [...sessions]
  const others = sessions.filter((session) => session.id !== updated.id)
  return sortAgentSessionsByUpdatedAtDesc([updated, ...others])
}

/**
 * 仅插入或更新单个会话条目，保留其余条目原样。
 *
 * 用于 external_run_started 等「我只知道这一个会话的新状态」的场景：
 * 绝不删除其它会话。这避免了用一份可能陈旧的全量快照整体覆盖
 * agentSessionsAtom 时，把刚结束 turn 的父会话等条目意外冲掉的竞态。
 */
export function upsertAgentSessionProjection(
  sessions: readonly AgentSessionMeta[],
  projection: AgentSessionUiProjection,
): AgentSessionMeta[] {
  const existing = sessions.find((session) => session.id === projection.id)
  if (existing && projection.revision < (existing.revision ?? 0)) return [...sessions]
  const next: AgentSessionMeta = {
    ...(existing ?? {}),
    id: projection.id,
    revision: projection.revision,
    title: projection.title,
    createdAt: projection.createdAt,
    updatedAt: projection.updatedAt,
    channelId: projection.channelId ?? undefined,
    modelId: projection.modelId ?? undefined,
    agentRuntime: projection.agentRuntime,
    agentRuntimeLocked: projection.agentRuntimeLocked !== false,
    permissionMode: projection.permissionMode,
    permissionModeSource: projection.permissionModeSource,
    presetId: projection.presetId ?? undefined,
    presetReference: projection.presetReference ?? undefined,
    openAIThinkingLevel: projection.openAIThinkingLevel ?? undefined,
    codexFastMode: projection.codexFastMode,
    workspaceId: projection.workspaceId ?? undefined,
    pinned: projection.pinned,
    archived: projection.archived,
    draft: projection.draft,
    parentSessionId: projection.parentSessionId ?? undefined,
    rootSessionId: projection.rootSessionId ?? undefined,
    sourceDelegationId: projection.sourceDelegationId ?? undefined,
    // 必须带过来：`placement=independent` 的委派没有 parentSessionId，
    // 血缘只存在 sourceSessionId 上。丢掉它会让这类子会话在渲染层
    // 既认不出是委派子会话，也拿不到运行态（表现为「子会话没有 runtime、过程区一直折叠」）。
    sourceSessionId: projection.sourceSessionId ?? undefined,
    sourceRunId: projection.sourceRunId ?? undefined,
    delegationRelation: projection.delegationRelation ?? undefined,
    delegationPlacement: projection.delegationPlacement ?? undefined,
    explorationParentSessionId: projection.explorationParentSessionId ?? undefined,
    explorationSourceMessageId: projection.explorationSourceMessageId ?? undefined,
    explorationSourceLabel: projection.explorationSourceLabel ?? undefined,
    delegationRole: projection.delegationRole ?? undefined,
    delegationStatus: projection.delegationStatus ?? undefined,
    delegationDepth: projection.delegationDepth ?? undefined,
    sourceAutomationId: projection.sourceAutomationId ?? undefined,
    automationGraduated: projection.automationGraduated,
    completedButUnconfirmed: projection.completedButUnconfirmed,
    stoppedByUser: projection.stoppedByUser,
    lastInterruptReason: projection.lastInterruptReason ?? undefined,
    lastInterruptLabel: projection.lastInterruptLabel ?? undefined,
    lastInterruptAt: projection.lastInterruptAt ?? undefined,
  }
  const others = sessions.filter((session) => session.id !== projection.id)
  return sortAgentSessionsByUpdatedAtDesc([next, ...others])
}

export function upsertAgentSession(
  sessions: readonly AgentSessionMeta[],
  incoming: AgentSessionMeta,
): AgentSessionMeta[] {
  const existing = sessions.find((session) => session.id === incoming.id)
  if (existing && (incoming.revision ?? 0) < (existing.revision ?? 0)) return [...sessions]
  const merged: AgentSessionMeta = existing
    ? { ...existing, ...incoming }
    : incoming
  const others = sessions.filter((session) => session.id !== incoming.id)
  return sortAgentSessionsByUpdatedAtDesc([merged, ...others])
}

/**
 * 按 id 去重，同 id 取 revision 更高的副本（revision 相同取后出现的）。
 *
 * 列表链路上「同一条会话出现两次」的后果不是排错方便与否，而是**渲染层直接崩约定**：
 * 侧栏用 session.id 当 React key，重复即 duplicate key，且删除/归档只处理命中的第一条，
 * 另一条要等下次整表替换才消失。这里作为边界兜底，任何来源（Core 目录、缓存、并发 prepend）
 * 送进来的重复都在入口被收敛成一条。
 */
export function dedupeAgentSessionsById(
  sessions: readonly AgentSessionMeta[],
): AgentSessionMeta[] {
  const byId = new Map<string, AgentSessionMeta>()
  for (const session of sessions) {
    const existing = byId.get(session.id)
    if (!existing || (session.revision ?? 0) >= (existing.revision ?? 0)) byId.set(session.id, session)
  }
  return [...byId.values()]
}

/**
 * 把后端权威全量快照合并进本地列表。
 *
 * `fetched` 来自 listAgentSessions()，是后端权威全量列表，天然携带「删除」语义。
 * 但高并发场景下（一次派发多个子会话），多个回调各自异步 listAgentSessions()
 * 再整体 set，谁后 resolve 谁覆盖；某回调 fetch 时刻若早于另一新会话落盘，其
 * 快照就缺这个会话，整体覆盖会把它冲掉且不再写回——这正是父会话「从列表消失
 * 且不回来」的根因。
 *
 * 折中：以 fetched 为基底（保留删除语义），但对本地存在、fetched 缺失、且本地
 * updatedAt 不早于本次快照最大 updatedAt 的条目予以保留（视为「比快照更新、尚未
 * 被 fetch 看到」的乐观条目）。既反映真实删除，又抵御陈旧快照回冲。
 */
export function mergeFetchedAgentSessions(
  prev: readonly AgentSessionMeta[],
  fetched: readonly AgentSessionMeta[],
): AgentSessionMeta[] {
  // 两侧都先按 id 收敛：快照自带重复、或本地因并发 prepend 已经重复时，
  // 合并结果不能把重复继续传下去（下游以 id 作为 React key / 唯一索引）。
  const dedupedFetched = dedupeAgentSessionsById(fetched)
  const dedupedPrev = dedupeAgentSessionsById(prev)
  const fetchedIds = new Set(dedupedFetched.map((session) => session.id))
  const localById = new Map(dedupedPrev.map((session) => [session.id, session]))
  const acceptedFetched = dedupedFetched.map((session) => {
    const local = localById.get(session.id)
    return local && (session.revision ?? 0) < (local.revision ?? 0) ? local : session
  })
  const snapshotWatermark = dedupedFetched.reduce(
    (max, session) => Math.max(max, session.updatedAt),
    0,
  )
  const survivingLocalOnly = dedupedPrev.filter(
    (session) =>
      !fetchedIds.has(session.id) && session.updatedAt >= snapshotWatermark,
  )
  return sortAgentSessionsByUpdatedAtDesc([...acceptedFetched, ...survivingLocalOnly])
}
