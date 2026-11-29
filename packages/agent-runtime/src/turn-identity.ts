/**
 * 轮次身份的唯一定义处。
 *
 * 一个 run 的 `trigger.id` 会被写进归属记录（`turns.jsonl`）、Pi tracker、恢复计划，
 * 回退时再拿它和「用户消息 uuid」对齐。历史上这里出现过三种写法：
 *
 * - `message:<sessionId>:<uuid>`（当前标准形状）
 * - 裸 `<uuid>`（2026-11-24 之前的记录）
 * - `delegation:<id>` / `delegation:<id>:<uuid>` / `goal:<id>:<runId>`
 *
 * 只要生成与解析各自拼字符串，就会出现「写进去的 id 读的时候匹配不上」这类错位。
 * 所以所有拼接、解析、候选匹配都必须经过本模块。
 */

/** message 形状的前缀；其余形状只做解析，不鼓励新增。 */
export const MESSAGE_TURN_PREFIX = 'message'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type TurnIdKind = 'message' | 'delegation' | 'goal' | 'legacy' | 'opaque'

export interface ParsedTurnId {
  kind: TurnIdKind
  /** message 形状里的会话 id（用于校验 id 属于哪个会话）。 */
  sessionId?: string
  /** delegation/goal 形状里的所有者 id（delegationId / goalId）。 */
  ownerId?: string
  /** message 形状的消息 uuid；legacy 为裸 uuid；其他形状无法从 id 反推消息。 */
  messageUuid?: string
}

/** 用户消息轮次的标准 id。生成侧必须用它，不要自己拼字符串。 */
export function messageTurnId(sessionId: string, messageUuid: string): string {
  return `${MESSAGE_TURN_PREFIX}:${sessionId}:${messageUuid}`
}

/** delegation 触发的 run：初始轮两段，续跑带 turn uuid。 */
export function delegationTurnId(delegationId: string, turnUuid?: string): string {
  return turnUuid ? `delegation:${delegationId}:${turnUuid}` : `delegation:${delegationId}`
}

/** delegation 回传触发的 run。没有自己的 turn 身份，回退时按无法定位处理。 */
export function delegationReturnTurnId(parentSessionId: string, key: string): string {
  return `delegation-return:${parentSessionId}:${key}`
}

/** goal 触发的 run。 */
export function goalTurnId(goalId: string, runId: string): string {
  return `goal:${goalId}:${runId}`
}

/** 解析任意历史形状；不认识的一律 `opaque`，调用方必须显式拒绝而不是猜。 */
export function parseTurnId(id: string): ParsedTurnId {
  if (!id) return { kind: 'opaque' }
  if (UUID_PATTERN.test(id)) return { kind: 'legacy', messageUuid: id }
  const separator = id.indexOf(':')
  if (separator <= 0) return { kind: 'opaque' }
  const head = id.slice(0, separator)
  const body = id.slice(separator + 1)
  if (head === MESSAGE_TURN_PREFIX) {
    const lastSeparator = body.lastIndexOf(':')
    if (lastSeparator <= 0) return { kind: 'opaque' }
    const sessionId = body.slice(0, lastSeparator)
    const uuid = body.slice(lastSeparator + 1)
    return { kind: 'message', sessionId, ...(UUID_PATTERN.test(uuid) ? { messageUuid: uuid } : {}) }
  }
  if (head === 'delegation' || head === 'goal' || head === 'delegation-return') {
    const parts = body.split(':')
    const ownerId = parts[0]
    if (!ownerId) return { kind: 'opaque' }
    return { kind: head === 'goal' ? 'goal' : 'delegation', ownerId }
  }
  return { kind: 'opaque' }
}

/**
 * 同一条用户消息在归属记录里可能出现的全部 turnId。
 *
 * 新记录用标准形状，旧记录是裸 uuid；两种都要认，否则某一侧的记录永远定位不到。
 * 同一形状只出现一次，顺序固定（新形状在前）。
 */
export function turnIdCandidatesForMessage(sessionId: string, messageUuid: string): string[] {
  if (!sessionId || !messageUuid) return []
  const standard = messageTurnId(sessionId, messageUuid)
  return standard === messageUuid ? [standard] : [standard, messageUuid]
}

/** 该 turnId 是否属于指定会话（legacy 无法判断归属，返回 undefined）。 */
export function turnIdBelongsToSession(id: string, sessionId: string): boolean | undefined {
  const parsed = parseTurnId(id)
  if (parsed.kind === 'message') return parsed.sessionId === sessionId
  if (parsed.kind === 'legacy') return undefined
  return undefined
}
