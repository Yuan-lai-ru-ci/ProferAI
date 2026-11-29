/**
 * useCreateSession — 共享的创建 Chat 对话 / Agent 会话逻辑
 *
 * 从 LeftSidebar 提取，供 WelcomeView 模式切换和侧边栏共同使用。
 */

import { toast } from 'sonner'
import { upsertAgentSession } from '@/lib/agent-session-list'
import { ownsCoreChat, ownsCoreResources, coreTargetsAtom, coreChannelsAtom } from '@/atoms/core-target-atoms'
import { useAtomValue, useSetAtom, useStore } from 'jotai'

import {
  conversationsAtom,
  selectedModelAtom,
} from '@/atoms/chat-atoms'
import {
  agentSessionsAtom,
  agentChannelIdAtom,
  agentModelIdAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { promptConfigAtom, selectedPromptIdAtom } from '@/atoms/system-prompt-atoms'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { useOpenSession } from './useOpenSession'

interface CreateSessionOptions {
  /** 标记为草稿会话（不在侧边栏显示，发送首条消息后自动取消） */
  draft?: boolean
  /** 覆盖默认渠道 ID（仅 Agent 会话） */
  channelId?: string
  /** 覆盖默认模型 ID（仅 Agent 会话） */
  modelId?: string
}

interface CreateSessionActions {
  /** 创建新 Chat 对话并打开标签页 */
  createChat: (options?: CreateSessionOptions) => Promise<string | undefined>
  /** 创建新 Agent 会话并打开标签页 */
  createAgent: (options?: CreateSessionOptions) => Promise<string | undefined>
}

export function useCreateSession(): CreateSessionActions {
  const store = useStore()
  const openSession = useOpenSession()
  const setActiveView = useSetAtom(activeViewAtom)
  const setDraftSessionIds = useSetAtom(draftSessionIdsAtom)

  // Chat
  const setConversations = useSetAtom(conversationsAtom)
  const selectedModel = useAtomValue(selectedModelAtom)
  const promptConfig = useAtomValue(promptConfigAtom)
  const setSelectedPromptId = useSetAtom(selectedPromptIdAtom)

  // Agent
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const agentChannelId = useAtomValue(agentChannelIdAtom)
  const agentModelId = useAtomValue(agentModelIdAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)

  const createChat = async (options?: CreateSessionOptions): Promise<string | undefined> => {
    const target = store.get(coreTargetsAtom)
    const model = !ownsCoreChat(target) || store.get(coreChannelsAtom).some(channel => channel.id === selectedModel?.channelId && channel.models.some(item => item.id === selectedModel?.modelId)) ? selectedModel : null
    try {
      const meta = await window.electronAPI.createConversation(
        undefined,
        model?.modelId,
        model?.channelId,
      )
      if (store.get(coreTargetsAtom).currentId !== target.currentId || store.get(coreTargetsAtom).generation !== target.generation) return undefined
      setConversations((prev) => [meta, ...prev])
      if (await openSession('chat', meta.id, meta.title) !== 'local') return undefined
      setActiveView('conversations')
      if (promptConfig.defaultPromptId) {
        setSelectedPromptId(promptConfig.defaultPromptId)
      }
      if (options?.draft) {
        setDraftSessionIds((prev: Set<string>) => { const next = new Set(prev); next.add(meta.id); return next })
      }
      return meta.id
    } catch (error) {
      console.error('[创建会话] 创建 Chat 对话失败:', error)
      toast.error(error instanceof Error ? error.message : '创建 Chat 对话失败，请重试')
      return undefined
    }
  }

  const createAgent = async (options?: CreateSessionOptions): Promise<string | undefined> => {
    const target = store.get(coreTargetsAtom)
    // Core 持有渠道目录时，桌面默认渠道/模型 ID 不能当作有效选择传给 Core
    // （远程/独立内核的目录与桌面不同），缺省交给 Core 自己的默认配置。
    const coreOwnsCatalog = ownsCoreResources(target)
    try {
      const meta = await window.electronAPI.createAgentSession(
        undefined,
        options?.channelId ?? (coreOwnsCatalog ? undefined : agentChannelId ?? undefined),
        currentWorkspaceId || undefined,
        options?.modelId ?? (coreOwnsCatalog ? undefined : agentModelId ?? undefined),
      )
      if (store.get(coreTargetsAtom).currentId !== target.currentId || store.get(coreTargetsAtom).generation !== target.generation) return undefined
      setAgentSessions((prev) => upsertAgentSession(prev, meta))
      if (await openSession('agent', meta.id, meta.title) !== 'local') return undefined
      setActiveView('conversations')
      if (options?.draft) {
        setDraftSessionIds((prev: Set<string>) => { const next = new Set(prev); next.add(meta.id); return next })
      }
      return meta.id
    } catch (error) {
      console.error('[创建会话] 创建 Agent 会话失败:', error)
      toast.error(error instanceof Error ? error.message : '创建 Agent 会话失败，请重试')
      return undefined
    }
  }

  return { createChat, createAgent }
}
