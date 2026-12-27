/**
 * 手动压缩命令的解析（`/compact` 与 `/compact <自定义摘要指令>`）。
 *
 * 三端（旧编排器 / 新 runtime 入口 / Core）必须用同一判据，否则同一条输入在不同入口
 * 会一边走 Pi 原生 session.compact()、一边当成普通 prompt 发给模型。
 * 指令部分原样保留（含换行），只裁掉首尾空白；纯 `/compact` 不产生空指令字段。
 */
export interface CompactCommand {
  /** 是否为手动压缩命令。 */
  request: true
  /** 自定义摘要指令；纯 `/compact` 时为 undefined。 */
  instructions?: string
}

const COMPACT_PATTERN = /^\/compact(?:\s+([\s\S]*))?$/

/** 解析整条消息；不是压缩命令返回 undefined（`explain /compact`、`/compactx` 都不算）。 */
export function parseCompactCommand(text: string): CompactCommand | undefined {
  const match = COMPACT_PATTERN.exec(text.trim())
  if (!match) return undefined
  const instructions = match[1]?.trim()
  return { request: true, ...(instructions ? { instructions } : {}) }
}

/** 供 provider 透传的字段（不产生 undefined 键）。 */
export function compactProviderFields(text: string): { compactRequest?: boolean; compactInstructions?: string } {
  const parsed = parseCompactCommand(text)
  if (!parsed) return {}
  return { compactRequest: true, ...(parsed.instructions ? { compactInstructions: parsed.instructions } : {}) }
}
