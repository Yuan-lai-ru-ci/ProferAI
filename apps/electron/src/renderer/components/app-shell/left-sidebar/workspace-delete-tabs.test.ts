import { describe, expect, test } from 'bun:test'
import { FRP_GUIDE_TAB_ID, SCRATCH_PAD_ID, TUTORIAL_TAB_ID, type TabItem } from '@/atoms/tab-atoms'
import { resolveTabsAfterWorkspaceDelete } from './workspace-delete-tabs'

/**
 * 删除项目后的落点契约：
 * - 常驻文档标签（草稿页/教程）固定在首位，绝不能被拿来当兜底；
 * - 别的项目还有会话在开，就留在那个会话上；
 * - 视图真的空了（activeTabId=null、hasSessionTab=false），由调用方落回兜底项目。
 */

const scratchTab: TabItem = { id: SCRATCH_PAD_ID, type: 'scratch', sessionId: SCRATCH_PAD_ID, title: 'Scratch Pad' }
const tutorialTab: TabItem = { id: TUTORIAL_TAB_ID, type: 'tutorial', sessionId: TUTORIAL_TAB_ID, title: 'Profer 使用教程' }
const frpTab: TabItem = { id: FRP_GUIDE_TAB_ID, type: 'frp-guide', sessionId: FRP_GUIDE_TAB_ID, title: '自建 FRP 服务器教程' }

const agentTab = (sessionId: string): TabItem => ({ id: sessionId, type: 'agent', sessionId, title: sessionId })
const chatTab = (conversationId: string): TabItem => ({ id: conversationId, type: 'chat', sessionId: conversationId, title: conversationId })

describe('resolveTabsAfterWorkspaceDelete', () => {
  test('删掉正在看的项目后不会被草稿页抢占，而是留在别的项目会话上', () => {
    const result = resolveTabsAfterWorkspaceDelete({
      tabs: [scratchTab, agentTab('deleted-session'), agentTab('alive-session')],
      activeTabId: 'deleted-session',
      deletedSessionIds: new Set(['deleted-session']),
    })

    expect(result.tabs.map((tab) => tab.id)).toEqual([SCRATCH_PAD_ID, 'alive-session'])
    expect(result.activeTabId).toBe('alive-session')
    expect(result.activeTabKept).toBe(false)
    expect(result.hasSessionTab).toBe(true)
  })

  test('只剩草稿页时把落点交回调用方，不返回草稿页', () => {
    const result = resolveTabsAfterWorkspaceDelete({
      tabs: [scratchTab, tutorialTab, frpTab, agentTab('deleted-session')],
      activeTabId: 'deleted-session',
      deletedSessionIds: new Set(['deleted-session']),
    })

    expect(result.tabs.map((tab) => tab.id)).toEqual([SCRATCH_PAD_ID, TUTORIAL_TAB_ID, FRP_GUIDE_TAB_ID])
    expect(result.activeTabId).toBeNull()
    expect(result.activeTabKept).toBe(false)
    expect(result.hasSessionTab).toBe(false)
  })

  test('用户主动停在草稿页时保持不动（activeTabKept=true）', () => {
    const result = resolveTabsAfterWorkspaceDelete({
      tabs: [scratchTab, agentTab('deleted-session')],
      activeTabId: SCRATCH_PAD_ID,
      deletedSessionIds: new Set(['deleted-session']),
    })

    expect(result.activeTabId).toBe(SCRATCH_PAD_ID)
    expect(result.activeTabKept).toBe(true)
    expect(result.hasSessionTab).toBe(false)
  })

  test('对话标签不受项目删除影响，仍然优先于常驻文档页', () => {
    const result = resolveTabsAfterWorkspaceDelete({
      tabs: [scratchTab, agentTab('deleted-session'), chatTab('conversation-1')],
      activeTabId: 'deleted-session',
      deletedSessionIds: new Set(['deleted-session']),
    })

    expect(result.activeTabId).toBe('conversation-1')
    expect(result.hasSessionTab).toBe(true)
  })

  test('预览与浏览器标签随会话一起消失，不残留空壳标签', () => {
    const tabs: TabItem[] = [
      scratchTab,
      agentTab('deleted-session'),
      { id: '__preview__:/tmp/a.png', type: 'preview', sessionId: 'deleted-session', title: 'a.png', filePath: '/tmp/a.png' },
      { id: '__browser__:deleted-session:b1', type: 'browser', sessionId: 'deleted-session', title: 'docs', browserTabId: 'b1' },
      agentTab('alive-session'),
    ]
    const result = resolveTabsAfterWorkspaceDelete({
      tabs,
      activeTabId: 'alive-session',
      deletedSessionIds: new Set(['deleted-session']),
    })

    expect(result.tabs.map((tab) => tab.id)).toEqual([SCRATCH_PAD_ID, 'alive-session'])
    expect(result.activeTabId).toBe('alive-session')
    expect(result.activeTabKept).toBe(true)
  })
})
