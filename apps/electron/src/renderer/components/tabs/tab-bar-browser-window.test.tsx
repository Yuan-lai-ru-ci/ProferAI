import { expect, mock, spyOn, test } from 'bun:test'
import * as React from 'react'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BrowserViewState } from '@profer/shared'
import { Button, type ButtonProps } from '@profer/ui/primitives/button'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { activeTabIdAtom, createBrowserTabId, tabsAtom } from '@/atoms/tab-atoms'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { appModeAtom } from '@/atoms/app-mode'
import { windowBootstrapAtom } from '@/atoms/app-windows'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import { rightWorkspaceSelectionAtom } from '@/lib/right-workspace'
import { publishBrowserState } from '@/lib/browser-tab'
import { BrowserTabContent } from '@/components/browser/BrowserTabContent'
import { browserGuestSlotId } from '@/components/browser/BrowserGuestHost'
import { TabBar } from './TabBar'

for (const isPrimary of [true, false]) {
  test(`${isPrimary ? '主窗口' : '新窗口'}从顶栏打开、聚焦浏览器，并从只读页返回历史或关闭真实页`, async () => {
    const store = createStore()
    const sessionId = 'agent-1'
    const tabId = 'page-1'
    const topId = createBrowserTabId(sessionId, tabId)
    store.set(windowBootstrapAtom, { windowId: isPrimary ? 'primary' : 'secondary', kind: 'main', isPrimary, initialTab: null, openWindows: [] })
    store.set(appModeAtom, 'agent')
    store.set(activeViewAtom, 'conversations')
    store.set(currentAgentSessionIdAtom, sessionId)
    store.set(tabsAtom, [{ id: sessionId, type: 'agent', sessionId, title: '会话' }])
    store.set(activeTabIdAtom, sessionId)
    const page = { tabId, url: '', title: '示例文件', localFile: { name: '示例.txt', readOnly: true as const }, loading: false, zoomFactor: 1, openedByAgent: false }
    const state: BrowserViewState = { ...page, sessionId, executionSource: 'user', activeTabId: tabId, tabs: [page], agentTabId: null,
      visible: true, translated: false, canGoBack: true, canGoForward: false, loadError: null, trace: [], activity: null }
    const open = mock(async (_id: string) => { publishBrowserState(store, state); return state })
    const select = mock(async (_input: unknown) => state)
    const back = mock(async (_session: string, _page: string) => state)
    const close = mock(async (_input: unknown) => {
      const empty = { ...state, activeTabId: '', tabs: [] }
      publishBrowserState(store, empty)
      return empty
    })
    const previous = globalThis.window
    // 取生产 Button 的可点击回调，不替换 TabBar、BrowserTabContent 或 useCloseTab。
    const button = Button as unknown as { render: (props: ButtonProps, ref: React.Ref<HTMLButtonElement>) => React.ReactElement }
    const original = button.render
    const buttons = new Map<string, NonNullable<ButtonProps['onClick']>>()
    const spy = spyOn(button, 'render').mockImplementation((props, ref) => {
      if (props['aria-label'] && props.onClick && !props.disabled) buttons.set(props['aria-label'], props.onClick)
      return original(props, ref)
    })
    const render = (element: React.ReactElement) => {
      buttons.clear()
      return renderToStaticMarkup(<Provider store={store}><TooltipProvider>{element}</TooltipProvider></Provider>)
    }
    const click = (label: string) => {
      expect(buttons.has(label)).toBe(true)
      buttons.get(label)!({} as React.MouseEvent<HTMLButtonElement>)
    }
    try {
      globalThis.window = { clearTimeout, electronAPI: { openAgentBrowser: open, selectAgentBrowserTab: select, goBackAgentBrowser: back, closeAgentBrowserTab: close } } as unknown as typeof window
      render(<TabBar />)
      click('打开受管浏览器')
      await Promise.resolve()
      expect(open).toHaveBeenCalledWith(sessionId)
      // 合并后的右栏工作页模型：打开的浏览器页落在右栏选中，顶栏激活页不变。
      expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(topId)
      expect(store.get(activeTabIdAtom)).toBe(sessionId)
      expect(store.get(browserStateMapAtom).get(sessionId)).toBe(state)
      store.set(activeTabIdAtom, sessionId)
      render(<TabBar />)
      click('打开受管浏览器')
      expect(open).toHaveBeenCalledTimes(1)
      // 已有页 Tab：走统一激活路径（右栏聚焦 + 主进程前台同步），不新建页。
      expect(select).toHaveBeenCalledWith({ sessionId, tabId })
      expect(store.get(activeTabIdAtom)).toBe(sessionId)
      const content = <BrowserTabContent tabId={topId} sessionId={sessionId} browserTabId={tabId} />
      const markup = render(content)
      expect(markup).toContain('示例.txt')
      expect(markup).toContain(`id="${browserGuestSlotId(sessionId, tabId)}"`)
      expect(markup).toContain('data-browser-guest-visible="true"')
      click('返回浏览器')
      expect(back).toHaveBeenCalledWith(sessionId, tabId)
      expect(close).not.toHaveBeenCalled()
      publishBrowserState(store, { ...state, canGoBack: false })
      render(content)
      click('返回浏览器')
      expect(close).toHaveBeenCalledWith({ sessionId, tabId })
      expect(store.get(tabsAtom).some(tab => tab.id === topId)).toBe(false)
      expect(store.get(browserStateMapAtom).has(sessionId)).toBe(false)
      expect(store.get(activeTabIdAtom)).toBe(sessionId)
    } finally {
      spy.mockRestore()
      globalThis.window = previous
    }
  })
}
