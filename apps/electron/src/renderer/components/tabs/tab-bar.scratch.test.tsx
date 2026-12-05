import { expect, spyOn, test } from 'bun:test'
import * as React from 'react'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentSessionMeta } from '@profer/shared'
import { activeSessionIdAtom, activeTabIdAtom, ensureScratchPadTab, scratchPadOriginTabIdAtom, SCRATCH_PAD_ID, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { currentAgentSessionIdAtom, currentAgentWorkspaceIdAtom, agentSessionsAtom } from '@/atoms/agent-atoms'
import { currentConversationIdAtom } from '@/atoms/chat-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import * as TabBarItemModule from './TabBarItem'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { TabBar } from './TabBar'

/**
 * 回归：草稿是全局固定入口。
 * 曾经 `contextTabs` 按当前会话上下文过滤顶栏 Tab，草稿（sessionId=__scratch-pad__）
 * 被一起过滤掉，Agent 会话激活时顶栏只剩会话 Tab，草稿入口整个消失。
 */

const agentTab = (id: string): TabItem => ({ id, type: 'agent', sessionId: id, title: id })
const session = (id: string): AgentSessionMeta =>
  ({ id, title: id, createdAt: 1, updatedAt: 1 }) as AgentSessionMeta

function renderTabBar(tabs: TabItem[], activeTabId: string | null): string {
  const store = createStore()
  store.set(tabsAtom, tabs)
  store.set(activeTabIdAtom, activeTabId)
  store.set(agentSessionsAtom, [session('a1')])
  return renderToStaticMarkup(
    <Provider store={store}>
      <TooltipProvider>
        <TabBar />
      </TooltipProvider>
    </Provider>,
  )
}

test('Agent 会话激活时顶栏仍渲染草稿入口，且排在会话 Tab 之前', () => {
  const html = renderTabBar([agentTab('a1')], 'a1')
  expect(html).toContain('aria-label="草稿"')
  expect(html.indexOf('aria-label="草稿"')).toBeLessThan(html.indexOf('>a1<'))
})

test('草稿在 Tab 列表里缺失时也会补出入口', () => {
  const html = renderTabBar([agentTab('a1')], 'a1')
  expect(html.match(/aria-label="草稿"/g)).toHaveLength(1)
})

test.each([null, 'removed-tab'])('Given 混合后台 Tab 且活动 ID 为 %s When 渲染顶栏 Then 不泄露任何后台会话', (activeId) => {
  const html = renderTabBar([
    agentTab('后台Agent'),
    { id: 'chat-1', type: 'chat', sessionId: 'chat-1', title: '后台Chat' },
  ], activeId)
  expect(html).toContain('aria-label="草稿"')
  expect(html).not.toContain('后台Agent')
  expect(html).not.toContain('后台Chat')
})

test.each(['agent', 'chat', 'preview', 'browser', 'terminal'] as const)('Given %s 页 When 点击生产草稿入口 Then 只切主区且保留侧栏上下文', (type) => {
  const store = createStore()
  const origin: TabItem = { id: 'origin', type, sessionId: 'owner', title: '来源页' }
  const mode = type === 'chat' ? 'chat' : 'agent'
  store.set(tabsAtom, ensureScratchPadTab([origin]))
  store.set(activeTabIdAtom, origin.id)
  store.set(appModeAtom, mode)
  store.set(currentConversationIdAtom, mode === 'chat' ? 'owner' : null)
  store.set(currentAgentSessionIdAtom, mode === 'agent' ? 'owner' : null)
  store.set(currentAgentWorkspaceIdAtom, 'workspace')
  let activate!: () => void
  const original = TabBarItemModule.TabBarItem
  const spy = spyOn(TabBarItemModule, 'TabBarItem').mockImplementation(props => {
    if (props.id === SCRATCH_PAD_ID) activate = props.onActivate
    return original(props)
  })
  const previousWindow = globalThis.window
  try {
    globalThis.window = { electronAPI: {} } as unknown as typeof window
    renderToStaticMarkup(<Provider store={store}><TooltipProvider><TabBar /></TooltipProvider></Provider>)
    expect(activate).toBeFunction()
    activate()
    expect(store.get(activeTabIdAtom)).toBe(SCRATCH_PAD_ID)
    expect(store.get(scratchPadOriginTabIdAtom)).toBe(origin.id)
    expect(store.get(appModeAtom)).toBe(mode)
    expect(store.get(activeSessionIdAtom)).toBe('owner')
    expect(store.get(currentConversationIdAtom)).toBe(mode === 'chat' ? 'owner' : null)
    expect(store.get(currentAgentSessionIdAtom)).toBe(mode === 'agent' ? 'owner' : null)
    expect(store.get(currentAgentWorkspaceIdAtom)).toBe('workspace')
    const html = renderToStaticMarkup(<Provider store={store}><TooltipProvider><TabBar /></TooltipProvider></Provider>)
    expect(html).toContain('来源页')
  } finally {
    spy.mockRestore()
    globalThis.window = previousWindow
  }
})
