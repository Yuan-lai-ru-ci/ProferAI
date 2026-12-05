import { expect, test } from 'bun:test'
import * as React from 'react'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import { appModeAtom, appModeIntentAtom } from '@/atoms/app-mode'
import { currentConversationIdAtom } from '@/atoms/chat-atoms'
import { currentAgentSessionIdAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { activeSessionIdAtom, activeTabIdAtom, SCRATCH_PAD_ID, scratchPadOriginTabIdAtom, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { selectContextTabs } from '@/components/tabs/tab-context'
import { useSyncActiveTabSideEffects } from './useSyncActiveTabSideEffects'

const scratch: TabItem = { id: SCRATCH_PAD_ID, type: 'scratch', sessionId: SCRATCH_PAD_ID, title: '草稿' }

test.each(['agent', 'chat'] as const)('Given %s 会话 When 切入草稿并返回 Then 模式、会话高亮与上下文不丢失', (type) => {
  const store = createStore()
  const origin: TabItem = { id: 'origin', type, sessionId: 'origin', title: '原会话' }
  const tabs = [scratch, origin]
  store.set(tabsAtom, tabs)
  store.set(activeTabIdAtom, origin.id)
  store.set(appModeIntentAtom, type)
  store.set(currentConversationIdAtom, type === 'chat' ? origin.id : null)
  store.set(currentAgentSessionIdAtom, type === 'agent' ? origin.id : null)
  store.set(currentAgentWorkspaceIdAtom, 'workspace')
  let sync!: ReturnType<typeof useSyncActiveTabSideEffects>
  function Harness() { sync = useSyncActiveTabSideEffects(); return null }
  renderToStaticMarkup(<Provider store={store}><Harness /></Provider>)

  const before = [store.get(currentConversationIdAtom), store.get(currentAgentSessionIdAtom), store.get(currentAgentWorkspaceIdAtom)]
  store.set(scratchPadOriginTabIdAtom, origin.id)
  store.set(activeTabIdAtom, scratch.id)
  sync(scratch)

  expect(store.get(appModeAtom)).toBe(type)
  expect(store.get(activeSessionIdAtom)).toBe(origin.sessionId)
  expect([store.get(currentConversationIdAtom), store.get(currentAgentSessionIdAtom), store.get(currentAgentWorkspaceIdAtom)]).toEqual(before)
  expect(selectContextTabs(tabs, scratch.id, [], origin.id).map(tab => tab.id)).toEqual([scratch.id, origin.id])
  store.set(activeTabIdAtom, origin.id)
  expect(store.get(appModeAtom)).toBe(type)
  expect(store.get(activeSessionIdAtom)).toBe(origin.sessionId)
  expect(store.get(tabsAtom)).toEqual(tabs)
})

test('Given 草稿来源已关闭 When 读取会话高亮 Then 不使用草稿 ID 冒充会话', () => {
  const store = createStore()
  store.set(tabsAtom, [scratch])
  store.set(scratchPadOriginTabIdAtom, 'removed-tab')
  store.set(activeTabIdAtom, scratch.id)
  expect(store.get(activeSessionIdAtom)).toBeNull()
})
