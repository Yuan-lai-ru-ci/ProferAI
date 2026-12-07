import { expect, test } from 'bun:test'
import { projectBrowserAgentResult } from './browser-agent-result'

const base = { sessionId: 's', activeTabId: 'ui', agentTabId: 'agent', tabs: [], manualControlTabId: 'ui', loadError: 'network' }
for (const status of ['dispatched', 'verified', 'unknown', 'failed']) {
  test(`保留原样的 ${status} 动作和页面状态，不修改 UI 账本`, () => {
    const activity = { tabId: 'agent', status, success: !['unknown', 'failed'].includes(status) }
    const state = { ...base, tabId: 'agent', activity, trace: [{ tabId: 'ui' }, activity] }
    expect(projectBrowserAgentResult(state)).toEqual({ ...base, tabId: 'agent', activity })
    expect(state.trace).toHaveLength(2)
  })
}
test('不将其他标签或关闭前的活动标为当前动作', () => {
  const activity = { tabId: 'ui', status: 'verified' }
  for (const target of [{ tabId: 'agent' }, {}]) {
    expect(projectBrowserAgentResult({ ...base, ...target, trace: [activity], activity })).toEqual({ ...base, ...target, activity: null })
  }
})
test('非页面状态、小结果和最后一页关闭原样返回', () => {
  for (const value of [null, { ...base, exists: true }, { tabId: 'agent', result: { trace: [1] } }]) expect(projectBrowserAgentResult(value)).toBe(value)
})
