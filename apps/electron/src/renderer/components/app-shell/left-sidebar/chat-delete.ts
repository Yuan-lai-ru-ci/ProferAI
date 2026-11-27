import type { createStore } from 'jotai/vanilla'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { sidebarViewModeAtom } from '@/atoms/sidebar-atoms'
import { activeTabIdAtom, closeTab, tabMruAtom, tabsAtom, type TabItem } from '@/atoms/tab-atoms'

type Store = ReturnType<typeof createStore>
export type DeleteConfirmation = { readonly id: string; readonly targetId?: string; readonly generation?: number }

export function closeDeletedSessionTabs(store: Store, ids: Iterable<string>, syncActiveTab: (tab: TabItem | null) => void): void {
  const activeTabId = store.get(activeTabIdAtom)
  let result = { tabs: store.get(tabsAtom), activeTabId, mru: store.get(tabMruAtom) }
  for (const id of ids) result = closeTab(result.tabs, result.activeTabId, id, result.mru)
  store.set(tabsAtom, result.tabs)
  store.set(tabMruAtom, result.mru)
  if (result.activeTabId !== activeTabId) {
    store.set(activeTabIdAtom, result.activeTabId)
    syncActiveTab(result.tabs.find(tab => tab.id === result.activeTabId) ?? null)
  }
}

export async function deleteChatConversation(options: {
  store: Store
  confirmation: DeleteConfirmation
  api: Pick<Window['electronAPI'], 'deleteConversation' | 'listConversations'>
  onDeleted: () => void
  onError: (message: string, error: unknown) => void
  setConfirmation: (update: (current: DeleteConfirmation | null) => DeleteConfirmation | null) => void
}): Promise<void> {
  const { store, confirmation, api } = options
  const target = store.get(coreTargetsAtom)
  const view = store.get(sidebarViewModeAtom)
  const isCurrent = (): boolean => {
    const current = store.get(coreTargetsAtom)
    return current.currentId === target.currentId && current.generation === target.generation && store.get(sidebarViewModeAtom) === view
  }

  try {
    try {
      await api.deleteConversation(confirmation.id)
    } catch (error) {
      if (isCurrent()) options.onError('删除对话失败', error)
      return
    }
    if (!isCurrent()) return
    store.set(conversationsAtom, items => items.filter(item => item.id !== confirmation.id))
    options.onDeleted()

    let items
    try {
      items = await api.listConversations(view === 'archived')
    } catch (error) {
      if (isCurrent()) options.onError('删除成功，但刷新对话列表失败', error)
      return
    }
    if (isCurrent()) store.set(conversationsAtom, items)
  } finally {
    // 同一 ID 可再次打开确认框，每次打开都有独立的对象身份。
    options.setConfirmation(current => current === confirmation ? null : current)
  }
}
