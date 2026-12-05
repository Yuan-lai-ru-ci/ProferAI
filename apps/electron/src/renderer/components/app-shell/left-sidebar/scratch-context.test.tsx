import { expect, test } from 'bun:test'
import * as React from 'react'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { appModeAtom } from '@/atoms/app-mode'
import { agentSessionsAtom, agentWorkspacesAtom, currentAgentSessionIdAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { conversationsAtom, currentConversationIdAtom } from '@/atoms/chat-atoms'
import { activeTabIdAtom, ensureScratchPadTab, SCRATCH_PAD_ID, scratchPadOriginTabIdAtom, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { useLeftSidebar } from './use-left-sidebar'
import { ExpandedSidebar } from './expanded-sidebar'

function Sidebar() { return <ExpandedSidebar s={useLeftSidebar()} /> }

test.each(['agent', 'chat'] as const)('Given %s 列表 When 激活草稿 Then 生产侧栏仍渲染原列表和当前选择', (type) => {
  const store = createStore()
  const now = Date.now()
  const origin: TabItem = { id: 'origin', type, sessionId: 'origin', title: '保留的会话' }
  store.set(tabsAtom, ensureScratchPadTab([origin]))
  store.set(activeTabIdAtom, origin.id)
  store.set(appModeAtom, type)
  store.set(currentAgentWorkspaceIdAtom, 'workspace')
  store.set(agentWorkspacesAtom, [{ id: 'workspace', name: '保留的项目', slug: 'workspace', createdAt: now, updatedAt: now }])
  store.set(agentSessionsAtom, [{ id: 'origin', title: '保留的会话', workspaceId: 'workspace', createdAt: now, updatedAt: now }])
  store.set(conversationsAtom, [{ id: 'origin', title: '保留的会话', createdAt: now, updatedAt: now }])
  store.set(currentAgentSessionIdAtom, type === 'agent' ? origin.id : null)
  store.set(currentConversationIdAtom, type === 'chat' ? origin.id : null)
  const render = () => renderToStaticMarkup(<Provider store={store}><TooltipProvider><Sidebar /></TooltipProvider></Provider>)
  const before = render()
  store.set(scratchPadOriginTabIdAtom, origin.id)
  store.set(activeTabIdAtom, SCRATCH_PAD_ID)
  const after = render()
  expect(after).toContain('保留的会话')
  expect(after).toContain(type === 'agent' ? '保留的项目' : '>对话<')
  expect(after).toContain(type === 'agent' ? 'agent-session-item-active' : 'session-item-selected')
  expect(after).toBe(before)
})
