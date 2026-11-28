/**
 * 删除项目后的标签收束策略。
 *
 * 草稿页（Scratch Pad）等常驻文档标签固定在标签列表首位，历史上删除项目后
 * 直接拿 `tabs[0]` 兜底，于是「删掉正在看的项目」会把用户甩到草稿页。
 * 这里把规则收敛成纯函数：优先保留仍然存在的标签，绝不主动跳到常驻文档页，
 * 视图真的空了则交回调用方（落回兜底项目的新会话）。
 */

import { FRP_GUIDE_TAB_ID, SCRATCH_PAD_ID, TUTORIAL_TAB_ID, type TabItem } from '@/atoms/tab-atoms'

/** 常驻文档标签：用户没有主动点选时，不应成为删除后的落点 */
const PINNED_DOCUMENT_TAB_IDS = new Set([SCRATCH_PAD_ID, TUTORIAL_TAB_ID, FRP_GUIDE_TAB_ID])

/** 会随会话一起消失的标签类型（预览/浏览器/终端标签的 sessionId 就是会话 id；
 *  chat 标签挂在 conversationId 上，不在本函数的删除范围内） */
const SESSION_BOUND_TAB_TYPES = new Set<TabItem['type']>(['agent', 'preview', 'browser', 'terminal'])

export interface TabsAfterWorkspaceDelete {
  tabs: TabItem[]
  activeTabId: string | null
  /** 原激活标签仍在：视图没被打断，不需要另找落点 */
  activeTabKept: boolean
  /** 除常驻文档标签外，还有可停留的真实标签 */
  hasSessionTab: boolean
}

export function resolveTabsAfterWorkspaceDelete(input: {
  tabs: readonly TabItem[]
  activeTabId: string | null
  deletedSessionIds: ReadonlySet<string>
}): TabsAfterWorkspaceDelete {
  const { tabs, activeTabId, deletedSessionIds } = input
  const nextTabs = tabs.filter((tab) => (
    !SESSION_BOUND_TAB_TYPES.has(tab.type) || !deletedSessionIds.has(tab.sessionId)
  ))
  const activeTabKept = activeTabId !== null && nextTabs.some((tab) => tab.id === activeTabId)
  const sessionTab = nextTabs.find((tab) => !PINNED_DOCUMENT_TAB_IDS.has(tab.id))
  return {
    tabs: nextTabs,
    activeTabId: activeTabKept ? activeTabId : sessionTab?.id ?? null,
    activeTabKept,
    hasSessionTab: sessionTab !== undefined,
  }
}
