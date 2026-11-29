/**
 * 会话轮次 → 工作区归属记录边界的唯一换算点。
 *
 * 背景：归属记录（`turns.jsonl`）的 `turnId` 在历史上出现过两种形状：
 * - 裸用户消息 uuid（2026-11-24 之前写入的记录）；
 * - `message:<sessionId>:<uuid>`（`createAgentRunContext` 生成的稳定 trigger id，之后一直用它）。
 *
 * 而对话侧解析出的边界是**裸用户消息 uuid**（`SDKMessage.uuid`）。如果这里只做严格相等，
 * 新记录永远匹配不到，`shadowFromTurnIndex` 落空 → 文件回退被判为「无法按轮次定位」→
 * 用户点回退只截断对话、文件不动，且界面显示成功。因此两种形状必须都认。
 *
 * 只认 `message:` 形状：`delegation:` / `automation:` 的 id 段不是用户消息 uuid，
 * 无法从对话边界反推，必须显式不匹配（由调用方给出「只回退对话」的原因），
 * 不能拿 assistant 下标兜底——那会撤错轮。
 */

import type { ShadowTurnAttributionRecord } from '@profer/session-store'
import { turnIdCandidatesForMessage } from '@profer/agent-runtime'

/** 同一用户消息在归属记录里可能出现的全部 turnId 形状（新形状在前）。 */
export function shadowTurnIdCandidates(sessionId: string, messageUuid: string): string[] {
  return turnIdCandidatesForMessage(sessionId, messageUuid)
}

/**
 * 返回「要保留的归属记录条数」（= 目标轮下标 + 1），定位不到返回 undefined。
 *
 * 语义与 `fromTurnIndex` 对齐：调用方直接把它当切片起点使用。
 * 记录数组按 append 顺序（= 时间顺序）排列，同一 turnId 只应出现一次；
 * 若因重试出现重复，以第一条为准（更早的边界更安全，不会多撤）。
 */
export function shadowTurnBoundaryIndex(
  records: readonly Pick<ShadowTurnAttributionRecord, 'turnId'>[],
  sessionId: string,
  messageUuid: string,
): number | undefined {
  const candidates = new Set(shadowTurnIdCandidates(sessionId, messageUuid))
  if (candidates.size === 0) return undefined
  const index = records.findIndex(record => candidates.has(record.turnId))
  return index < 0 ? undefined : index + 1
}
