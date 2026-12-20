/**
 * 桌面操作工具返回文本的硬顶。
 *
 * AX 树可能把终端等节点的完整回滚缓冲一起返回（实测一个 Ghostty 窗口 18,886 行、
 * 2.24M 字符），单条工具结果就能一步顶穿模型上下文窗口。截断放在桌面侧结果出口，
 * 不依赖模型事先判断返回大小；提示用 query 或更小的 maxElements/maxDepth 精确观察。
 */

/** 单次桌面操作返回的文本上限（字符）。 */
export const MAX_COMPUTER_TOOL_TEXT_CHARS = 30_000

export function boundComputerToolText(text: string, maxChars = MAX_COMPUTER_TOOL_TEXT_CHARS): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  const marker = `\n\n[Profer context budget: 桌面操作返回文本已省略 ${omitted} 个字符；如需定位元素，请用 query 只保留匹配元素，或缩小 maxElements/maxDepth 后重新观察。]\n\n`
  const budget = maxChars - marker.length
  if (budget <= 0) return text.slice(0, maxChars)
  const headChars = Math.floor(budget * 0.7)
  const tailChars = budget - headChars
  const tail = tailChars > 0 ? text.slice(-tailChars) : ''
  return `${text.slice(0, headChars)}${marker}${tail}`
}
