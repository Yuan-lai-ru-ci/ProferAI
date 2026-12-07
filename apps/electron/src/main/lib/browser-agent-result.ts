/** 仅在 Agent 输出边界移除 UI 会话账本；小结果（含脚本返回值）不递归改写。 */
export function projectBrowserAgentResult(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('trace' in value) || !Array.isArray(value.trace)
    || !('tabs' in value) || !Array.isArray(value.tabs) || !('activity' in value) || !('sessionId' in value)) return value

  const { trace: _trace, activity, ...page } = value
  // 关闭返回的是剩余显示页，没有动作 tabId，也没有关闭事件可确认。
  const sameTab = 'tabId' in page && typeof page.tabId === 'string'
    && activity && typeof activity === 'object' && 'tabId' in activity && activity.tabId === page.tabId
  return { ...page, activity: sameTab ? activity : null }
}
