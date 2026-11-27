import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import { activeTabIdAtom } from '@/atoms/tab-atoms'
import { focusedRightWorkTabAtom, rightWorkspaceFocusAtom, rightWorkspaceVisibleAtom, workSurfacesUncoveredAtom } from '@/lib/right-workspace'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import { useCloseTab } from '@/hooks/useCloseTab'
import type { BrowserViewState } from '@profer/shared'
import { BrowserPanel } from './BrowserPanel'

/** 每个可见 Pane 投影自己的页面；同一会话可以同时展示两页，不改变 Agent 工作指针。 */
export function browserPageState(state: BrowserViewState | null, tabId: string): BrowserViewState | null {
  if (!state) return null
  const page = state.tabs.find(page => page.tabId === tabId)
  if (!page) return null
  return { ...state, ...page, activeTabId: tabId,
    visible: page.visible ?? false,
    canGoBack: page.canGoBack ?? (state.activeTabId === tabId && state.canGoBack),
    canGoForward: page.canGoForward ?? (state.activeTabId === tabId && state.canGoForward),
    translated: page.translated ?? false,
    loadError: page.loadError ?? null,
    find: page.find ?? null,
    dialog: page.dialog ?? null,
  }
}

export function BrowserTabContent({ tabId, sessionId, browserTabId, surface = 'main' }: { tabId: string; sessionId: string; browserTabId: string; surface?: 'main' | 'right' }): React.ReactElement {
  const browserState = useAtomValue(browserStateMapAtom).get(sessionId) ?? null
  const state = React.useMemo(() => browserPageState(browserState, browserTabId), [browserState, browserTabId])
  const activeId = useAtomValue(activeTabIdAtom)
  const store = useStore()
  const rightFocus = useAtomValue(focusedRightWorkTabAtom)
  const rightVisible = useAtomValue(rightWorkspaceVisibleAtom)
  const uncovered = useAtomValue(workSurfacesUncoveredAtom)
  const visible = surface === 'right' ? rightVisible : uncovered
  const ownsShortcuts = visible && (surface === 'right' ? rightFocus?.id === tabId : !rightFocus && activeId === tabId)
  const { requestClose } = useCloseTab()
  return <div onFocusCapture={() => store.set(rightWorkspaceFocusAtom, surface === 'right' ? tabId : null)} className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-content-area">
    <BrowserPanel sessionId={sessionId} state={state} visible={visible} active={ownsShortcuts} onClose={() => requestClose(tabId)} />
  </div>
}
