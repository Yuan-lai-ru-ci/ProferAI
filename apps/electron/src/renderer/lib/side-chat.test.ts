import { afterEach, expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { windowWidthAtom } from '@/atoms/panel-layout-atoms'
import { conversationModelsAtom } from '@/atoms/chat-atoms'
import { activeTabIdAtom, getPersistableTabState, tabsAtom } from '@/atoms/tab-atoms'
import { rightWorkspaceSelectionAtom, rightWorkspaceTabsAtom, selectRightWorkspace } from './right-workspace'
import { openSideChat, pendingSideQuotesAtom } from './side-chat'

const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else Reflect.deleteProperty(globalThis, 'window')
})

function setup() {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 'a')
  store.set(activeTabIdAtom, 'a')
  store.set(tabsAtom, [{ id: 'a', sessionId: 'a', type: 'agent', title: 'A' }])
  store.set(windowWidthAtom, 1600)
  let count = 0
  const electronAPI = { createSideChat: async () => ({ id: `chat${++count}`, title: '侧聊', channelId: 'channel', modelId: 'model' }) }
  Object.defineProperty(globalThis, 'window', { value: { electronAPI }, configurable: true })
  return store
}

const quote = { text: '选区', filePath: 'a.md', capturedAt: 1 }

test('显式新建相互独立；从文件页引用复用最近访问的侧聊，不改变主区', async () => {
  const store = setup()
  await openSideChat(store, 'a')
  await openSideChat(store, 'a')
  const tabs = store.get(rightWorkspaceTabsAtom)
  expect(tabs.map(tab => tab.conversationId)).toEqual(['chat1', 'chat2'])
  expect(store.get(conversationModelsAtom).get('chat1')).toEqual({ channelId: 'channel', modelId: 'model' })
  expect(store.get(conversationModelsAtom).get('chat1')).toEqual({ channelId: 'channel', modelId: 'model' })
  selectRightWorkspace(store, tabs[0]!.id)
  selectRightWorkspace(store, null)
  await openSideChat(store, 'a', quote)
  expect(store.get(pendingSideQuotesAtom)).toEqual(new Map([['chat1', [quote]]]))
  expect(store.get(activeTabIdAtom)).toBe('a')
  expect(getPersistableTabState(store.get(tabsAtom), 'a').tabs.map(tab => tab.id)).toEqual(['a'])
  store.set(currentAgentSessionIdAtom, 'b')
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  store.set(currentAgentSessionIdAtom, 'a')
  expect(store.get(rightWorkspaceSelectionAtom)).toEqual(tabs[0]!)
})

test('并发首条引用只创建一个侧聊并按序累积', async () => {
  const store = setup()
  const second = { ...quote, text: '第二段' }
  await Promise.all([openSideChat(store, 'a', quote), openSideChat(store, 'a', second)])
  expect(store.get(rightWorkspaceTabsAtom)).toHaveLength(1)
  expect(store.get(pendingSideQuotesAtom).get('chat1')).toEqual([quote, second])
})

test('创建过程中切换会话不抢占新会话，也不投递引用', async () => {
  const store = setup()
  const pending = openSideChat(store, 'a', quote)
  store.set(currentAgentSessionIdAtom, 'b')
  await pending
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(store.get(pendingSideQuotesAtom).size).toBe(0)
})
