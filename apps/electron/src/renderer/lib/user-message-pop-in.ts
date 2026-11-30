/**
 * 用户消息「Q 弹」入场判定
 *
 * 只在「本端刚发出的那条 user 消息」上播放入场动画，判定分三条路：
 *
 * 1. **发送意图**（主路）：发送动作发生时按消息 id 登记（`markUserMessageEntering`），
 *    消息首次渲染时消费。确定、不受落库延迟影响——先上屏的是乐观气泡还是落盘副本，
 *    只要 id 对得上就必播。
 * 2. **重挂载重播**：同一 id 在 `REPLAY_TTL_MS` 内再次挂载也允许重播。Agent 模式下
 *    乐观气泡常被落盘副本替换导致整行重新挂载，如果只认「首次挂载」，那一下重挂载
 *    会把动画吞掉（class 消失 = 动画被取消）。
 * 3. **时间戳兜底**：意图没登记到（另一窗口发出、走了没登记的链路）时，
 *    用「创建时间在 5s 内」兜一层；历史消息、切会话、加载更多都不会误播。
 *
 * 注意：判定带副作用（消费意图 / 记账），每个组件只能用 `useState`
 * 惰性初始化调用一次，不要在 render 里反复调用。
 */

/**
 * 兜底阈值：消息创建到上屏的允许时差，超过即视为历史消息。
 * 取 5s 是为了容住跨窗口/落库刷新晚到的情况，历史消息仍远大于这个量级。
 */
export const USER_MESSAGE_POP_IN_FRESH_MS = 5000

/** 重挂载重播窗口：同一条消息在这段时间内重新挂载仍会弹（覆盖乐观→落盘的替换）。 */
export const USER_MESSAGE_POP_IN_REPLAY_MS = 10_000

/** 记账上限：只用于去重与重播判定，不能不设边界。 */
const REGISTRY_LIMIT = 300

/** 已登记但还没上屏的「刚发出」消息 id。 */
const pendingEnterIds = new Set<string>()
const PENDING_ID_LIMIT = 20

/** 可重播窗口：id → 截止时间戳。 */
const replayableUntil = new Map<string, number>()

/** 明确禁止播放的 id（乐观 temp 被落盘消息替换时迁移抑制）：TTL 内重挂载也不再弹。 */
const suppressedUntil = new Map<string, number>()

export interface UserMessagePopInInput {
  /** 身份按消息 id（chat）或 uuid（agent）；缺失时无法去重，直接不播放。 */
  id: string | undefined
  /** 消息角色，仅 user 消息播放。 */
  role: string
  /** 消息创建时间戳（毫秒），仅用于兜底判定。 */
  createdAt: number | undefined
  /** 当前时间，仅测试注入。 */
  now?: number
}

export type UserMessagePopInReason = 'intent' | 'replay' | 'fresh' | 'none'

/** 发送动作发生时登记：这条消息上屏（含重挂载）时要弹一下。 */
export function markUserMessageEntering(id: string | undefined): void {
  if (!id) return
  pendingEnterIds.add(id)
  // 发送失败等情况下意图可能没人消费，超出上限就丢最旧的，避免无界增长
  if (pendingEnterIds.size > PENDING_ID_LIMIT) {
    const oldest = pendingEnterIds.values().next().value
    if (oldest !== undefined) pendingEnterIds.delete(oldest)
  }
}

function ensureReplayCapacity(now: number): void {
  if (replayableUntil.size <= REGISTRY_LIMIT) return
  for (const [key, expiry] of replayableUntil) {
    if (expiry <= now) replayableUntil.delete(key)
  }
  while (replayableUntil.size > REGISTRY_LIMIT) {
    const oldest = replayableUntil.keys().next().value
    if (oldest === undefined) break
    replayableUntil.delete(oldest)
  }
}

/**
 * 乐观 temp 消息被落盘消息原位替换时迁移「已播」状态：
 * 抑制新 id 的动画（同一视觉消息不弹两次），替换后立即重挂载也不再弹。
 */
export function transferUserMessagePopIn(oldId: string | undefined, newId: string | undefined): void {
  if (!oldId || !newId || oldId === newId) return
  pendingEnterIds.delete(oldId)
  replayableUntil.delete(oldId)
  suppressedUntil.set(newId, Date.now() + USER_MESSAGE_POP_IN_REPLAY_MS)
  if (suppressedUntil.size > REGISTRY_LIMIT) {
    for (const [key, expiry] of suppressedUntil) {
      if (expiry <= Date.now()) suppressedUntil.delete(key)
    }
    while (suppressedUntil.size > REGISTRY_LIMIT) {
      const oldest = suppressedUntil.keys().next().value
      if (oldest === undefined) break
      suppressedUntil.delete(oldest)
    }
  }
}

/** 记录一次播放：在 TTL 内同一 id 重新挂载仍可重播。 */
function markPlayed(id: string, now: number): void {
  replayableUntil.set(id, now + USER_MESSAGE_POP_IN_REPLAY_MS)
  ensureReplayCapacity(now)
}

/**
 * 判定这条 user 消息是否播放入场动画，并返回原因（暴露为 `data-pop-in` 便于排查）。
 */
export function resolveUserMessagePopIn({
  id,
  role,
  createdAt,
  now,
}: UserMessagePopInInput): UserMessagePopInReason {
  if (role !== 'user' || !id) return 'none'
  const current = now ?? Date.now()

  // 显式抑制（temp→落盘替换）优先：抑制期内连 replay 都不弹。
  const suppression = suppressedUntil.get(id)
  if (suppression !== undefined) {
    if (suppression > current) return 'none'
    suppressedUntil.delete(id)
  }

  const hadIntent = pendingEnterIds.delete(id)
  if (!hadIntent) {
    const expiry = replayableUntil.get(id)
    if (expiry !== undefined) {
      if (expiry > current) return 'replay'
      replayableUntil.delete(id)
    }
  }

  const age = createdAt === undefined ? Number.POSITIVE_INFINITY : current - createdAt
  // age < 0：时间戳在未来（时钟异常），不当成新消息
  const isFresh = age >= 0 && age <= USER_MESSAGE_POP_IN_FRESH_MS
  if (!hadIntent && !isFresh) return 'none'

  markPlayed(id, current)
  return hadIntent ? 'intent' : 'fresh'
}

/** 清空内部状态（单元测试隔离用）。 */
export function resetUserMessagePopInState(): void {
  pendingEnterIds.clear()
  replayableUntil.clear()
  suppressedUntil.clear()
}
