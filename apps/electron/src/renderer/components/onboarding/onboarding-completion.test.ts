import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import type { ConversationMeta } from '@profer/shared'
import {
  applyOnboardingCompletion,
  normalizeSampleDraft,
  shouldScheduleCoachTour,
  type OnboardingCompletionDeps,
} from './onboarding-completion'
import {
  conversationsAtom,
  conversationDraftsAtom,
  currentConversationIdAtom,
} from '@/atoms/chat-atoms'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { activeTabIdAtom, tabsAtom } from '@/atoms/tab-atoms'

const SAMPLE = '请帮我整理这份会议记录，输出决定、负责人和截止日期。'

const welcomeMeta = (id: string): ConversationMeta =>
  ({ id, title: '了解 Profer', isWelcome: true, createdAt: 1, updatedAt: 1 })

function setup(overrides: Partial<OnboardingCompletionDeps> = {}) {
  const store = createStore()
  const calls = { createWelcome: 0, createChat: 0 }
  const deps: OnboardingCompletionDeps = {
    store,
    createWelcomeConversation: async () => {
      calls.createWelcome += 1
      return welcomeMeta('welcome-1')
    },
    createConversation: async () => {
      calls.createChat++
      return { id: 'chat-1', title: '新对话', createdAt: 1, updatedAt: 1 }
    },
    ...overrides,
  }
  return { store, calls, deps }
}

describe('示例草稿归一', () => {
  test('未提供或纯空白归为 null；完整要求与材料原样保留', () => {
    expect(normalizeSampleDraft(undefined)).toBeNull()
    expect(normalizeSampleDraft('')).toBeNull()
    expect(normalizeSampleDraft('   \n\t')).toBeNull()
    expect(normalizeSampleDraft(SAMPLE)).toBe(SAMPLE)
    // 不改写用户可见内容（首尾空白属于用户草稿本身）
    expect(normalizeSampleDraft(` ${SAMPLE}\n`)).toBe(` ${SAMPLE}\n`)
  })
})

describe('首次采用示例草稿接力', () => {
  test('创建欢迎会话成功后写入草稿并激活 Chat 语义，返回带示例的结果', async () => {
    const { store, calls, deps } = setup()
    const result = await applyOnboardingCompletion(deps, {
      persistCompletion: true,
      openTutorial: false,
      draft: SAMPLE,
    })
    expect(result).toEqual({ status: 'activated', conversationId: 'welcome-1', sampleDraft: SAMPLE })
    expect(calls.createWelcome).toBe(1)
    expect(calls.createChat).toBe(0)
    expect(store.get(conversationsAtom).map(c => c.id)).toEqual(['welcome-1'])
    expect(store.get(conversationDraftsAtom).get('welcome-1')).toBe(SAMPLE)
    expect(store.get(currentConversationIdAtom)).toBe('welcome-1')
    expect(store.get(currentAgentSessionIdAtom)).toBeNull()
    expect(store.get(appModeAtom)).toBe('chat')
    expect(store.get(activeViewAtom)).toBe('conversations')
    expect(store.get(tabsAtom).find(tab => tab.id === 'welcome-1')?.type).toBe('chat')
    expect(store.get(activeTabIdAtom)).toBe('welcome-1')
  })

  test('采用示例时不安排 coach 遮罩（编辑优先）；未采用示例时沿用旧节奏安排一次', () => {
    const sampleResult = { status: 'activated', conversationId: 'welcome-1', sampleDraft: SAMPLE } as const
    expect(shouldScheduleCoachTour({ persistCompletion: true, openTutorial: false, draft: SAMPLE }, sampleResult)).toBe(false)

    const plainResult = { status: 'activated', conversationId: 'welcome-1', sampleDraft: null } as const
    expect(shouldScheduleCoachTour({ persistCompletion: true, openTutorial: false }, plainResult)).toBe(true)
  })
})

describe('预览路径不产生副作用', () => {
  test('测试预览或重播（persistCompletion=false）即便误传 draft 也跳过', async () => {
    const { store, calls, deps } = setup()
    const result = await applyOnboardingCompletion(deps, {
      persistCompletion: false,
      openTutorial: false,
      draft: SAMPLE,
    })
    expect(result).toEqual({ status: 'skipped' })
    expect(calls.createWelcome).toBe(0)
    expect(store.get(tabsAtom)).toHaveLength(0)
    expect(store.get(conversationDraftsAtom).size).toBe(0)
    expect(shouldScheduleCoachTour({ persistCompletion: false, openTutorial: false, draft: SAMPLE }, result)).toBe(false)
  })

  test('openTutorial 旧语义：只开教程 Tab，不创建欢迎会话、不写草稿、不安排 coach', async () => {
    const { store, calls, deps } = setup()
    const result = await applyOnboardingCompletion(deps, { persistCompletion: true, openTutorial: true })
    expect(result).toEqual({ status: 'tutorial' })
    expect(calls.createWelcome).toBe(0)
    expect(store.get(conversationDraftsAtom).size).toBe(0)
    expect(store.get(tabsAtom).some(tab => tab.type === 'tutorial')).toBe(true)
    expect(shouldScheduleCoachTour({ persistCompletion: true, openTutorial: true }, result)).toBe(false)
  })
})

describe('异常与回退语义', () => {
  test('Core 没有桌面教程，采用示例时使用当前 Core 的普通 Chat，不请求本机欢迎会话', async () => {
    const { store, deps, calls } = setup()
    store.set(coreTargetsAtom, { currentId: 'remote', generation: 5, targets: [] })
    const result = await applyOnboardingCompletion(deps, { persistCompletion: true, draft: SAMPLE })
    expect(result.status).toBe('activated')
    expect(calls).toEqual({ createChat: 1, createWelcome: 0 })
    expect(store.get(conversationDraftsAtom).get('chat-1')).toBe(SAMPLE)
  })

  test('Core 切换时不把旧响应写进新目标，也不重复创建会话', async () => {
    const { store, deps, calls } = setup()
    deps.createWelcomeConversation = async () => {
      store.set(coreTargetsAtom, { currentId: 'remote', generation: 7, targets: [] })
      return welcomeMeta('old')
    }
    const result = await applyOnboardingCompletion(deps, { persistCompletion: true, draft: SAMPLE })
    expect(result.status).toBe('failed')
    expect(calls.createChat).toBe(0)
    expect(store.get(tabsAtom)).toHaveLength(0)
    expect(store.get(conversationDraftsAtom).size).toBe(0)
  })

  test('缺少本机教程时，主动采用的示例仍带入新 Chat', async () => {
    const { store, deps, calls } = setup({ createWelcomeConversation: async () => null })
    const result = await applyOnboardingCompletion(deps, { persistCompletion: true, draft: SAMPLE })
    expect(result.status).toBe('activated')
    expect(calls.createChat).toBe(1)
    expect(store.get(conversationDraftsAtom).get('chat-1')).toBe(SAMPLE)
  })

  test('欢迎会话与新 Chat 都不可用时不污染现有输入', async () => {
    const { store, deps } = setup({
      createWelcomeConversation: async () => null,
      createConversation: async () => { throw new Error('离线') },
    })
    const result = await applyOnboardingCompletion(deps, {
      persistCompletion: true,
      openTutorial: false,
      draft: SAMPLE,
    })
    expect(result).toEqual({ status: 'failed' })
    expect(store.get(conversationsAtom)).toHaveLength(0)
    expect(store.get(conversationDraftsAtom).size).toBe(0)
    expect(store.get(tabsAtom)).toHaveLength(0)
    expect(store.get(currentConversationIdAtom)).toBeNull()
    expect(shouldScheduleCoachTour({ persistCompletion: true, openTutorial: false, draft: SAMPLE }, result)).toBe(false)
  })

  test('欢迎会话抛异常时不向上炸；返回 failed 且不产生任何状态', async () => {
    const { store, deps } = setup({
      createWelcomeConversation: async () => { throw new Error('IPC 失败') },
    })
    const result = await applyOnboardingCompletion(deps, {
      persistCompletion: true,
      openTutorial: false,
      draft: SAMPLE,
    })
    expect(result).toEqual({ status: 'failed' })
    expect(store.get(conversationsAtom)).toHaveLength(0)
    expect(store.get(conversationDraftsAtom).size).toBe(0)
    expect(store.get(tabsAtom)).toHaveLength(0)
  })
})

describe('原有成功路径与草稿保护', () => {
  test('非示例路径保持旧行为：创建欢迎会话、激活 Chat，且 isWelcome 标记原样保留', async () => {
    const { store, deps } = setup()
    const result = await applyOnboardingCompletion(deps, { persistCompletion: true, openTutorial: false })
    expect(result).toEqual({ status: 'activated', conversationId: 'welcome-1', sampleDraft: null })
    expect(store.get(conversationDraftsAtom).size).toBe(0)
    expect(store.get(currentConversationIdAtom)).toBe('welcome-1')
    expect(store.get(conversationsAtom)[0]?.isWelcome).toBe(true)
    expect(shouldScheduleCoachTour({ persistCompletion: true, openTutorial: false }, result)).toBe(true)
  })

  test('已有非空草稿不覆盖：同一会话重复完成时保留用户原草稿', async () => {
    const { store, deps } = setup()
    store.set(conversationDraftsAtom, new Map([['welcome-1', '用户已经写的内容']]))
    const result = await applyOnboardingCompletion(deps, {
      persistCompletion: true,
      openTutorial: false,
      draft: SAMPLE,
    })
    expect(result.status).toBe('activated')
    expect(store.get(conversationDraftsAtom).get('welcome-1')).toBe('用户已经写的内容')
  })

  test('草稿接力的「不覆盖」是写入时判断：全新会话仍得到示例草稿', async () => {
    const { store, deps } = setup()
    // 另一个会话有草稿，不应影响新欢迎会话
    store.set(conversationDraftsAtom, new Map([['other-chat', '别处草稿']]))
    await applyOnboardingCompletion(deps, { persistCompletion: true, openTutorial: false, draft: SAMPLE })
    expect(store.get(conversationDraftsAtom).get('other-chat')).toBe('别处草稿')
    expect(store.get(conversationDraftsAtom).get('welcome-1')).toBe(SAMPLE)
  })
})
