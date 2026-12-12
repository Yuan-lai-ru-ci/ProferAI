/**
 * Goal 启动 toast 的文案构造。
 *
 * 目标本身可能是多段、几千字的科研/工程描述；整段塞进 sonner 的 description
 * 会把 toast 撑成覆盖整个窗口的巨型卡片（sonner 不限制 description 高度，
 * 也没有滚动区）。这里压缩成单行摘要，完整目标仍可在会话消息与 Goal 状态条里查看。
 */

/** 摘要保留的最大字符数；超出折叠为省略号。 */
export const GOAL_TOAST_SUMMARY_LENGTH = 120

/** 把多行目标折叠成单行摘要，并追加固定的启动说明。 */
export function buildGoalToastDescription(goal: string): string {
  const compact = goal.replace(/\s+/g, ' ').trim()
  const summary = compact.length > GOAL_TOAST_SUMMARY_LENGTH
    ? `${compact.slice(0, GOAL_TOAST_SUMMARY_LENGTH).trimEnd()}…`
    : compact
  return `${summary} · 沿用当前会话上下文与工作历史`
}
