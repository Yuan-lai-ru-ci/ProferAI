import type { AgentContextBreakdown } from '../types/agent'

/**
 * 上下文占用率计算工具 — 主进程与渲染进程共用的纯函数。
 *
 * `usedTokens` 是"已占用上下文"的 token 总量，调用方需自行按
 * input_tokens + cache_read_input_tokens + cache_creation_input_tokens 聚合后传入
 * （SDK 的 usage 中这三者是分开计数的，input_tokens 不含 cache 部分）。
 */

/**
 * 计算上下文占用率（0-1）。
 *
 * 任一输入无效（非有限数、缺失、非正）时返回 undefined。
 * 调用方应将 undefined 解释为「占用率未知」，而不是 0%——这通常意味着
 * session 还没有任何流式结果，或 contextWindow 无法推断，应保守处理。
 */
export function calculateContextUsageRatio(
  usedTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (
    usedTokens === undefined ||
    contextWindow === undefined ||
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(contextWindow) ||
    usedTokens < 0 ||
    contextWindow <= 0
  ) {
    return undefined
  }
  return usedTokens / contextWindow
}

const CONTEXT_BREAKDOWN_KEYS = ['systemInstructions', 'toolDefinitions', 'messages', 'toolResults'] as const

/**
 * 校验输入构成明细：四项必须是非负安全整数，且合计等于含缓存读写的实测 inputTokens。
 * 返回只包含四项的白名单副本；无效时返回 undefined，调用方只丢弃明细、保留原有总量。
 */
export function normalizeAgentContextBreakdown(value: unknown, inputTokens: number): AgentContextBreakdown | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return undefined
  const record = value as Record<string, unknown>
  const breakdown = {} as AgentContextBreakdown
  let total = 0
  for (const key of CONTEXT_BREAKDOWN_KEYS) {
    const n = record[key]
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return undefined
    total += n
    breakdown[key] = n
  }
  if (!Number.isSafeInteger(total) || total !== inputTokens) return undefined
  return breakdown
}
