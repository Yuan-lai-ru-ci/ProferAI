import { previewFilesByTabAtom } from '@/atoms/preview-atoms'
import { automationFormAtom } from '@/atoms/automation-atoms'
import { atom, type createStore } from 'jotai/vanilla'
import { activeTabIdAtom, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { findTabGroup, groupTabIds, tabGroupsAtom } from '@/atoms/tab-group-atoms'
import { agentSidePanelOpenAtom, currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { panelVisibilityAtom, layoutScopeActiveAtom } from '@/atoms/panel-layout-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { activeViewAtom } from '@/atoms/active-view'
import { settingsOpenAtom } from '@/atoms/settings-tab'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { canRevealRightPanel } from '@/hooks/usePanelAutoLayout'

export type WorkspaceStore = ReturnType<typeof createStore>

// null 表示固定「文件」入口。登记资源或刷新标题不会改动用户的选择。
const rightWorkspaceRecentsAtom = atom(new Map<string, readonly (string | null)[]>())
export const rightWorkspaceFocusAtom = atom<string | null>(null)

function workspaceScope(store: WorkspaceStore): string {
  const core = store.get(coreTargetsAtom)
  return JSON.stringify([core.currentId, core.generation, store.get(currentAgentSessionIdAtom)])
}

export const rightWorkspaceTabsAtom = atom(get => {
  const sessionId = get(currentAgentSessionIdAtom)
  return get(tabsAtom).filter(tab => tab.workSurface === 'right' && tab.sessionId === sessionId)
})

export const rightWorkspaceSelectionAtom = atom(get => {
  const core = get(coreTargetsAtom)
  const key = JSON.stringify([core.currentId, core.generation, get(currentAgentSessionIdAtom)])
  const items = get(rightWorkspaceTabsAtom)
  for (const id of get(rightWorkspaceRecentsAtom).get(key) ?? []) {
    if (id === null) return null
    const tab = items.find(item => item.id === id)
    if (tab) return tab
  }
  return null
})

// Radix Popover 也有 role="dialog"；只有显式标记的对话框才阻塞全局，单页加载失败的 role="alert" 不算。
export const browserModalSelector = '[role="dialog"][data-browser-blocking][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"][aria-modal="true"]:not([data-state="closed"])'

export const workSurfacesUncoveredAtom = atom(get => get(appModeAtom) === 'agent'
  && get(activeViewAtom) === 'conversations' && !get(automationFormAtom).open && !get(settingsOpenAtom) && !get(searchDialogOpenAtom))

export const rightWorkspaceVisibleAtom = atom(get => get(workSurfacesUncoveredAtom)
  && get(layoutScopeActiveAtom) && get(agentSidePanelOpenAtom) && get(panelVisibilityAtom).filePanel)

export const focusedRightWorkTabAtom = atom(get => {
  const selection = get(rightWorkspaceSelectionAtom)
  return get(rightWorkspaceVisibleAtom) && selection?.id === get(rightWorkspaceFocusAtom) ? selection : null
})

export function recentRightSideChat(store: WorkspaceStore): TabItem | undefined {
  const tabs = store.get(rightWorkspaceTabsAtom)
  for (const id of store.get(rightWorkspaceRecentsAtom).get(workspaceScope(store)) ?? []) {
    const tab = tabs.find(item => item.id === id && item.type === 'side-chat')
    if (tab) return tab
  }
  return undefined
}

export function selectRightWorkspace(store: WorkspaceStore, tabId: string | null): void {
  if (tabId && !store.get(rightWorkspaceTabsAtom).some(tab => tab.id === tabId)) return
  const scope = workspaceScope(store)
  const valid = new Set(store.get(rightWorkspaceTabsAtom).map(tab => tab.id))
  store.set(rightWorkspaceFocusAtom, null)
  store.set(rightWorkspaceRecentsAtom, previous => {
    const recent = previous.get(scope) ?? []
    // 「文件」是固定回退而不是工作页；不截断已经访问的有效项。
    return new Map(previous).set(scope, [tabId, ...recent.filter(id => id !== tabId && id !== null && valid.has(id))])
  })
}

/** 删除注册时从 MRU 移除；相同路径的后台文件重现不能重新抢占选中项。 */
export function forgetRightWorkTabs(store: WorkspaceStore, tabIds: readonly string[]): void {
  if (!tabIds.length) return
  const removed = new Set(tabIds)
  const focus = store.get(rightWorkspaceFocusAtom)
  if (focus && removed.has(focus)) store.set(rightWorkspaceFocusAtom, null)
  store.set(rightWorkspaceRecentsAtom, previous => {
    const next = new Map(previous)
    for (const [scope, entries] of previous) {
      const remaining = entries.filter(id => id === null || !removed.has(id))
      if (remaining.length !== entries.length) {
        if (remaining.length) next.set(scope, remaining)
        else next.delete(scope)
      }
    }
    return next
  })
}

export function resetRightWorkspace(store: WorkspaceStore): void {
  store.set(rightWorkspaceFocusAtom, null)
  store.set(rightWorkspaceRecentsAtom, new Map())
}

export function changeWorkSurface(store: WorkspaceStore, tabId: string, workSurface: 'main' | 'right'): boolean {
  const tabs = store.get(tabsAtom)
  const target = tabs.find(tab => tab.id === tabId)
  if (!target || (target.type !== 'browser' && target.type !== 'preview' && target.type !== 'terminal')) return false
  if ((target.workSurface ?? 'main') === workSurface) return true
  if (target.type === 'preview') {
    if (workSurface === 'right' && store.get(previewFilesByTabAtom).get(tabId)?.previewRequestId) return false
    if (typeof document !== 'undefined' && Array.from(document.querySelectorAll<HTMLElement>('[data-preview-tab-id]'))
      .some(element => element.dataset.previewTabId === tabId && element.querySelector('[data-preview-editing=true]'))) {
      return false
    }
  }
  if (workSurface === 'right') {
    // 先从主区组合移除，不动真实页面/文件。活动项回到同一会话的入口。
    const groups = store.get(tabGroupsAtom)
    const group = findTabGroup(groups, tabId)
    if (group) store.set(tabGroupsAtom, groups.filter(item => item !== group))
    if (store.get(activeTabIdAtom) === tabId) {
      store.set(activeTabIdAtom, tabs.find(tab => tab.type === 'agent' && tab.sessionId === target.sessionId)?.id ?? null)
    }
  }
  // 迁移后该 id 已不属于原栏：清掉焦点与最近访问记录。
  // 否则工作页以后在右栏重建时会命中陈旧 MRU，让后台同路径文件重新抢占选中项。
  forgetRightWorkTabs(store, [tabId])
  store.set(tabsAtom, tabs.map(tab => tab.id === tabId ? { ...tab, workSurface } : tab))
  return true
}

/**
 * 调整右栏内容标签的先后顺序。
 *
 * 右栏只展示 `workSurface === 'right'` 的标签，但顺序仍由全局 `tabsAtom` 决定；
 * 这里把「移除被拖项后的目标位置」映射回全局数组，只移动被拖项，其余标签的
 * 相对顺序（包括主区标签）不变。
 */
export function reorderRightWorkspaceTab(
  store: WorkspaceStore,
  tabId: string,
  targetIndex: number,
): boolean {
  const tabs = store.get(tabsAtom)
  const target = tabs.find(tab => tab.id === tabId)
  if (!target || target.workSurface !== 'right') return false

  const rightIds = store.get(rightWorkspaceTabsAtom).map(tab => tab.id)
  const fromIndex = rightIds.indexOf(tabId)
  if (fromIndex === -1) return false

  const ordered = rightIds.filter(id => id !== tabId)
  const clamped = Math.max(0, Math.min(Math.trunc(targetIndex), ordered.length))
  if (clamped === fromIndex) return false

  const next = tabs.filter(tab => tab.id !== tabId)
  const anchorId = ordered[clamped]
  const lastId = ordered[ordered.length - 1]
  const insertAt = anchorId
    ? next.findIndex(tab => tab.id === anchorId)
    : lastId
      ? next.findIndex(tab => tab.id === lastId) + 1
      : next.length
  if (insertAt < 0) return false

  next.splice(insertAt, 0, target)
  store.set(tabsAtom, next)
  return true
}

export function canOpenRightWorkspace(store: WorkspaceStore, sessionId: string): boolean {
  return store.get(workSurfacesUncoveredAtom) && store.get(currentAgentSessionIdAtom) === sessionId && canRevealRightPanel(store)
}

export function showRightWorkTab(store: WorkspaceStore, tab: TabItem): boolean {
  if (!canOpenRightWorkspace(store, tab.sessionId)) return false
  if (!changeWorkSurface(store, tab.id, 'right')) return false
  store.set(agentSidePanelOpenAtom, true)
  selectRightWorkspace(store, tab.id)
  return true
}

export function isWorkTabVisible(store: WorkspaceStore, tabId: string): boolean {
  if (!store.get(workSurfacesUncoveredAtom)) return false
  if (typeof document !== 'undefined' && document.querySelector(browserModalSelector)) return false
  const tab = store.get(tabsAtom).find(item => item.id === tabId)
  if (!tab) return false
  if (tab.workSurface === 'right') {
    return store.get(rightWorkspaceVisibleAtom) && store.get(rightWorkspaceSelectionAtom)?.id === tabId
  }
  const active = store.get(activeTabIdAtom)
  return active === tabId || groupTabIds(findTabGroup(store.get(tabGroupsAtom), active)).includes(tabId)
}

/** 从受管 guest 收到的快捷键仍必须对应实际可见、持有快捷键的页。 */
export function getBrowserShortcutTab(store: WorkspaceStore): TabItem | undefined {
  const tab = store.get(focusedRightWorkTabAtom) ?? store.get(tabsAtom).find(item => item.id === store.get(activeTabIdAtom))
  return tab?.type === 'browser' && isWorkTabVisible(store, tab.id) ? tab : undefined
}
