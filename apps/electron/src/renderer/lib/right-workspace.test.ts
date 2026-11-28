import { expect, test } from 'bun:test'
import type { BrowserViewState } from '@profer/shared'
import { confirmBrowserTabClose } from './browser-tab-close'
import { createStore } from 'jotai/vanilla'
import { activeTabIdAtom, createBrowserTabId, createPreviewTabId, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { agentDiffPanelTabAtom, agentSidePanelOpenAtom, currentAgentSessionIdAtom, fileBrowserAutoRevealAtom } from '@/atoms/agent-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { panelVisibilityAtom, windowWidthAtom } from '@/atoms/panel-layout-atoms'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { selectContextTabs } from '@/components/tabs/tab-context'
import { changeWorkSurface, forgetRightWorkTabs, getBrowserShortcutTab, isWorkTabVisible, reorderRightWorkspaceTab, rightWorkspaceFocusAtom, rightWorkspaceSelectionAtom, rightWorkspaceTabsAtom, selectRightWorkspace, showRightWorkTab } from './right-workspace'

function setup() {
  const store = createStore()
  const sessionId = 'one'
  const owner: TabItem = { type: 'agent', id: sessionId, sessionId, title: '会话' }
  const page: TabItem = { type: 'browser', id: createBrowserTabId(sessionId, 't1'), sessionId, browserTabId: 't1', title: '网页', workSurface: 'right' }
  const file: TabItem = { type: 'preview', id: createPreviewTabId(sessionId, '/tmp/a.md'), sessionId, title: '文件', filePath: '/tmp/a.md', workSurface: 'right' }
  store.set(appModeAtom, 'agent')
  store.set(tabsAtom, [owner, page, file])
  store.set(activeTabIdAtom, owner.id)
  store.set(currentAgentSessionIdAtom, sessionId)
  store.set(agentSidePanelOpenAtom, true)
  store.set(windowWidthAtom, 1600)
  return { store, owner, page, file }
}

test('在右栏和主区之间移动复用同一注册和网页 ID，主区列表与右栏选择互斥', () => {
  const { store, owner, page } = setup()
  const topTabs = () => selectContextTabs(store.get(tabsAtom), store.get(activeTabIdAtom), []).map(tab => tab.id)
  expect(showRightWorkTab(store, page)).toBe(true)
  expect(topTabs()).not.toContain(page.id)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
  expect(changeWorkSurface(store, page.id, 'main')).toBe(true)
  store.set(activeTabIdAtom, page.id)
  expect(topTabs()).toContain(page.id)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(showRightWorkTab(store, page)).toBe(true)
  expect(store.get(activeTabIdAtom)).toBe(owner.id)
  const pages = store.get(tabsAtom).filter(tab => tab.type === 'browser')
  expect(pages).toEqual([page])
})

test('右栏选中不等于焦点；收起、窄窗、搜索及返回会话只影响可见与快捷键', () => {
  const { store, owner, page } = setup()
  selectRightWorkspace(store, page.id)
  expect(getBrowserShortcutTab(store)).toBeUndefined()
  store.set(rightWorkspaceFocusAtom, page.id)
  expect(getBrowserShortcutTab(store)?.id).toBe(page.id)
  store.set(searchDialogOpenAtom, true)
  expect(getBrowserShortcutTab(store)).toBeUndefined()
  store.set(searchDialogOpenAtom, false)
  store.set(panelVisibilityAtom, { filePanel: false })
  expect(isWorkTabVisible(store, page.id)).toBe(false)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
  expect(store.get(agentSidePanelOpenAtom)).toBe(true)
  store.set(currentAgentSessionIdAtom, 'two')
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  store.set(currentAgentSessionIdAtom, owner.id)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
  store.set(coreTargetsAtom, { currentId: 'another', generation: 2, targets: [] })
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})

test('真实移除后回退最近有效工作页，全部关闭则回文件；文件树自动定位不切外层', () => {
  const { store, owner, page, file } = setup()
  selectRightWorkspace(store, file.id)
  selectRightWorkspace(store, page.id)
  store.set(fileBrowserAutoRevealAtom, { sessionId: owner.id, path: '/tmp/a.md', ts: 1 })
  store.set(agentDiffPanelTabAtom, new Map([[owner.id, 'workspace']]))
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
  forgetRightWorkTabs(store, [page.id])
  store.set(tabsAtom, [owner, file])
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(file.id)
  store.set(tabsAtom, [owner, page, file])
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(file.id)
  store.set(tabsAtom, [owner])
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(store.get(activeTabIdAtom)).toBe(owner.id)
})

test('迁到主区即清右栏 MRU，同路径工作页重建不会抢占选中项', () => {
  const { store, file } = setup()
  selectRightWorkspace(store, file.id)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(file.id)
  expect(changeWorkSurface(store, file.id, 'main')).toBe(true)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  // 同 id 重新落到右栏（后台再次写同一文件、自动预览重建），不应命中陈旧记录。
  store.set(tabsAtom, (tabs) => tabs.map(tab => tab.id === file.id ? { ...tab, workSurface: 'right' } : tab))
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})

test('确认关闭前保持选中；IPC 拒绝或返回仍存在的网页时不移除', async () => {
  const { store, owner, page, file } = setup()
  selectRightWorkspace(store, page.id)
  const cancelled = new Error('关闭已取消')
  await expect(confirmBrowserTabClose(page, async () => { throw cancelled })).rejects.toThrow(cancelled.message)
  await expect(confirmBrowserTabClose(page, async () => ({ tabs: [{ tabId: page.browserTabId }] }) as BrowserViewState)).rejects.toThrow('网页未关闭')
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
  await confirmBrowserTabClose(page, async input => {
    expect(input).toEqual({ sessionId: page.sessionId, tabId: page.browserTabId! })
    expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(page.id)
    return null
  })
  store.set(tabsAtom, [owner, file])
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})

test('右栏标签拖动排序只改右栏相对顺序，主区标签位置保持', () => {
  const { store, owner, page, file } = setup()
  expect(store.get(rightWorkspaceTabsAtom).map(tab => tab.id)).toEqual([page.id, file.id])

  expect(reorderRightWorkspaceTab(store, page.id, 1)).toBe(true)
  expect(store.get(rightWorkspaceTabsAtom).map(tab => tab.id)).toEqual([file.id, page.id])
  expect(store.get(tabsAtom).map(tab => tab.id)).toEqual([owner.id, file.id, page.id])

  expect(reorderRightWorkspaceTab(store, page.id, 0)).toBe(true)
  expect(store.get(rightWorkspaceTabsAtom).map(tab => tab.id)).toEqual([page.id, file.id])
  expect(store.get(tabsAtom).map(tab => tab.id)).toEqual([owner.id, page.id, file.id])

  // 同一位置、非右栏标签、越界位置都不产生无效写入。
  expect(reorderRightWorkspaceTab(store, page.id, 0)).toBe(false)
  expect(reorderRightWorkspaceTab(store, owner.id, 0)).toBe(false)
  expect(reorderRightWorkspaceTab(store, page.id, 99)).toBe(true)
  expect(store.get(rightWorkspaceTabsAtom).map(tab => tab.id)).toEqual([file.id, page.id])
})

test('终端工作页可以在主区与右栏之间迁移', () => {
  const store = createStore()
  const sessionId = 'one'
  const owner: TabItem = { type: 'agent', id: sessionId, sessionId, title: '会话' }
  const terminal: TabItem = { type: 'terminal', id: '__terminal__:one:t1', sessionId, terminalId: 't1', title: '终端', workSurface: 'right' }
  store.set(appModeAtom, 'agent')
  store.set(tabsAtom, [owner, terminal])
  store.set(activeTabIdAtom, owner.id)
  store.set(currentAgentSessionIdAtom, sessionId)
  store.set(agentSidePanelOpenAtom, true)

  expect(changeWorkSurface(store, terminal.id, 'main')).toBe(true)
  expect(store.get(tabsAtom).find(tab => tab.id === terminal.id)?.workSurface).toBe('main')
  expect(changeWorkSurface(store, terminal.id, 'right')).toBe(true)
  expect(store.get(tabsAtom).find(tab => tab.id === terminal.id)?.workSurface).toBe('right')
})
