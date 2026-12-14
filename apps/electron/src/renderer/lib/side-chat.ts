import { atom } from 'jotai/vanilla'
import { agentSidePanelOpenAtom, currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import { openTab, tabsAtom } from '@/atoms/tab-atoms'
import { conversationModelsAtom } from '@/atoms/chat-atoms'
import { canOpenRightWorkspace, recentRightSideChat, selectRightWorkspace, type WorkspaceStore } from './right-workspace'

export const pendingSideQuotesAtom = atom(new Map<string, QuotedSelection[]>())

// 首条引用尚在创建侧聊时，后续引用共用同一请求。显式新建始终独立。
type Creation = ReturnType<typeof window.electronAPI.createConversation>
const creatingAtom = atom(new Map<string, Creation>())

export async function openSideChat(store: WorkspaceStore, sessionId: string, quote?: QuotedSelection): Promise<void> {
  if (store.get(currentAgentSessionIdAtom) !== sessionId) return
  if (!canOpenRightWorkspace(store, sessionId)) throw new Error('请扩大窗口并返回当前 Agent 会话后再打开侧聊')
  const recent = quote && recentRightSideChat(store)
  let conversationId = recent?.conversationId
  let tabId = recent?.id
  if (!conversationId || !tabId) {
    const core = store.get(coreTargetsAtom)
    const key = JSON.stringify([core.currentId, core.generation, sessionId])
    const request: Creation = (quote && store.get(creatingAtom).get(key)) ?? window.electronAPI.createSideChat(sessionId)
    if (quote) store.set(creatingAtom, prev => new Map(prev).set(key, request))
    const meta = await request.finally(() => {
      if (store.get(creatingAtom).get(key) !== request) return
      const next = new Map(store.get(creatingAtom))
      next.delete(key)
      store.set(creatingAtom, next)
    })
    const current = store.get(coreTargetsAtom)
    if (current.currentId !== core.currentId || current.generation !== core.generation
      || store.get(currentAgentSessionIdAtom) !== sessionId) return
    conversationId = meta.id
    if (meta.channelId && meta.modelId) {
      const model = { channelId: meta.channelId, modelId: meta.modelId }
      store.set(conversationModelsAtom, previous => new Map(previous).set(conversationId!, model))
    }
    const opened = openTab(store.get(tabsAtom), { type: 'side-chat', sessionId, conversationId, title: meta.title || '侧聊' })
    store.set(tabsAtom, opened.tabs)
    tabId = opened.activeTabId
  }
  if (quote) {
    const pending = store.get(pendingSideQuotesAtom)
    store.set(pendingSideQuotesAtom, new Map(pending).set(conversationId, [...(pending.get(conversationId) ?? []), quote]))
  }
  store.set(agentSidePanelOpenAtom, true)
  selectRightWorkspace(store, tabId)
}
