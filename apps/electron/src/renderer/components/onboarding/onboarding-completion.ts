/** 欢迎页到主壳的交接。只创建/打开会话与填入草稿，发送始终由编辑器负责。 */
import type { createStore } from 'jotai/vanilla'
import type { ConversationMeta } from '@profer/shared'
import { conversationsAtom, conversationDraftsAtom, currentConversationIdAtom } from '@/atoms/chat-atoms'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { activeViewAtom } from '@/atoms/active-view'
import { coreTargetsAtom, ownsCoreChat } from '@/atoms/core-target-atoms'
import { activeTabIdAtom, openTab, tabsAtom, TUTORIAL_TAB_ID, TUTORIAL_TAB_TITLE } from '@/atoms/tab-atoms'

interface CompletionInput {
  persistCompletion: boolean
  openTutorial?: boolean
  draft?: string
}

export interface OnboardingCompletionDeps {
  store: ReturnType<typeof createStore>
  createWelcomeConversation: () => Promise<ConversationMeta | null>
  createConversation: () => Promise<ConversationMeta>
}

type CompletionResult =
  | { status: 'skipped' | 'tutorial' | 'failed' }
  | { status: 'activated'; conversationId: string; sampleDraft: string | null }

export function normalizeSampleDraft(draft?: string): string | null {
  return draft?.trim() ? draft : null
}

/** 自己选择了示例时让用户立即编辑，不要随后又盖上界面引导。 */
export function shouldScheduleCoachTour(input: CompletionInput, result: CompletionResult): boolean {
  return result.status === 'activated' && !normalizeSampleDraft(input.draft)
}

export async function applyOnboardingCompletion(
  { store, createWelcomeConversation, createConversation }: OnboardingCompletionDeps,
  input: CompletionInput,
): Promise<CompletionResult> {
  if (!input.persistCompletion) return { status: 'skipped' }
  if (input.openTutorial) {
    const tab = openTab(store.get(tabsAtom), { type: 'tutorial', sessionId: TUTORIAL_TAB_ID, title: TUTORIAL_TAB_TITLE })
    store.set(tabsAtom, tab.tabs)
    store.set(activeTabIdAtom, tab.activeTabId)
    return { status: 'tutorial' }
  }

  const sampleDraft = normalizeSampleDraft(input.draft)
  const origin = store.get(coreTargetsAtom)
  const stillCurrent = () => {
    const current = store.get(coreTargetsAtom)
    return current.currentId === origin.currentId && current.generation === origin.generation
  }
  // 教程附件只在本机提供。Core 或本机缺教程时，只有已选示例才需要创建普通 Chat。
  // IPC 异常时无法判断写入是否完成，不能盲目再创建一次。
  let meta: ConversationMeta | null
  try {
    meta = ownsCoreChat(origin) ? null : await createWelcomeConversation()
    if (!meta && sampleDraft && stillCurrent()) meta = await createConversation()
  } catch (error) {
    console.error('[首次引导] 创建对话失败:', error)
    return { status: 'failed' }
  }
  if (!meta || !stillCurrent()) return { status: 'failed' }

  const { id, title } = meta
  store.set(conversationsAtom, [meta, ...store.get(conversationsAtom).filter(item => item.id !== id)])
  if (sampleDraft) {
    store.set(conversationDraftsAtom, previous => previous.has(id) ? previous : new Map(previous).set(id, sampleDraft))
  }
  const tab = openTab(store.get(tabsAtom), { type: 'chat', sessionId: id, title })
  store.set(tabsAtom, tab.tabs)
  store.set(activeTabIdAtom, tab.activeTabId)
  store.set(appModeAtom, 'chat')
  store.set(activeViewAtom, 'conversations')
  store.set(currentConversationIdAtom, id)
  store.set(currentAgentSessionIdAtom, null)
  return { status: 'activated', conversationId: id, sampleDraft }
}
