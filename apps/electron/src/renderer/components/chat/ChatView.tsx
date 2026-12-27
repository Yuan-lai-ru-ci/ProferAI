import { forgetChatRequest, pendingChatRequests, rememberChatRequest, type ChatRequestIdentity } from '@/lib/core-chat-request-identity'
import { describeChatRequestStatus } from '@/lib/chat-request-delivery-copy'
/**
 * ChatView - 主聊天视图容器（参数化版本）
 *
 * 职责：
 * - 接受 conversationId prop，不依赖全局单例 atom
 * - 加载对话消息和上下文分隔线（本地 state）
 * - 处理消息发送、删除、编辑、重发
 * - 管理上下文清除/删除
 * - 监听 chatMessageRefreshAtom 版本号变化自动重载消息
 *
 * 注意：流式 IPC 事件监听已迁移到 useGlobalChatListeners（全局挂载）
 *
 * 布局：三段式 ChatHeader | ChatMessages | ChatInput
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { AlertCircle, MessageCircle, X, Wallet } from 'lucide-react'
import { ChatHeader } from './ChatHeader'
import { ChatMessages } from './ChatMessages'
import { ChatInput } from './ChatInput'
import { BranchTreeView } from './HistoryDrawer'
import { AgentRecommendBanner } from './AgentRecommendBanner'
import { WelcomeEmptyState } from '@/components/welcome/WelcomeEmptyState'
import { PromptEditorSidebar } from './PromptEditorSidebar'
import type { InlineEditSubmitPayload } from './ChatMessageItem'
import {
  conversationsAtom,
  streamingStatesAtom,
  conversationStreamStateAtomFamily,
  chatStreamErrorsAtom,
  chatStreamErrorCodesAtom,
  chatMessageRefreshAtom,
  chatExternalUserMessagesAtom,
  pendingAgentRecommendationAtom,
  conversationModelAtomFamily,
  chatPendingMessageAtom,
  INITIAL_MESSAGE_LIMIT,
} from '@/atoms/chat-atoms'
import type { PendingAttachment, ChatPendingMessage } from '@/atoms/chat-atoms'
import { promptConfigAtom, promptSidebarOpenAtom, conversationPromptIdAtom, resolveSystemMessage, selectedPromptIdAtom } from '@/atoms/system-prompt-atoms'
import { activeToolIdsAtom } from '@/atoms/chat-tool-atoms'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { userProfileAtom } from '@/atoms/user-profile'
import { ConversationProvider } from '@/contexts/session-context'
import {
  useConversationModel,
  useConversationContextLength,
  useConversationThinkingEnabled,
  useConversationPromptId,
  useConversationParallelMode,
} from '@/hooks/useConversationSettings'
import { registerPendingTitle } from '@/hooks/useGlobalChatListeners'
import { chatContentWidthAtom } from '@/atoms/ui-preferences'
import { ComposerWidthGrip } from './ComposerWidthGrip'
import { RAIL_INSET_STYLE } from '@/components/ai-elements/scroll-minimap'
import { markUserMessageEntering, transferUserMessagePopIn } from '@/lib/user-message-pop-in'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { cn } from '@/lib/utils'
import { requestConversationFollowAtom } from '@/atoms/conversation-scroll-intents'
import type {
  ChatMessage,
  ChatSendInput,
  FileAttachment,
  AttachmentSaveInput,
} from '@profer/shared'

interface ChatViewProps {
  conversationId: string
  /** 独立会话窗口：不渲染跨模式迁移等依赖主窗口 Tab 的入口 */
  standalone?: boolean
  sideChat?: boolean
}

/** 稳定空数组引用，避免每次渲染生成新数组触发 effect 重跑 */
const EMPTY_CHAT_MESSAGES: ChatMessage[] = []

export function ChatView({ conversationId, ...options }: ChatViewProps): React.ReactElement {
  return (
    <ConversationProvider conversationId={conversationId}>
      <ChatViewInner conversationId={conversationId} {...options} />
    </ConversationProvider>
  )
}

function coreTargetsForChat(store: ReturnType<typeof useStore>, conversationId: string) {
  const { currentId: targetId, generation, targets } = store.get(coreTargetsAtom)
  const target = targets.find(item => item.id === targetId)
  const owner = target?.coreId && target.capabilities?.includes('chat.requests.v1')
    && conversationId.startsWith(`core-chat:${encodeURIComponent(target.coreId)}:`)
    ? { targetId, coreId: target.coreId, conversationId } : undefined
  return { targetId, generation, owner, status: target?.status }
}

function ChatViewInner({ conversationId, standalone = false, sideChat = false }: ChatViewProps): React.ReactElement {
  const minimapHostRef = React.useRef<HTMLDivElement>(null)
  // ===== 本地状态（每个实例独立） =====
  const [messages, setMessages] = React.useState<ChatMessage[]>([])
  const [contextDividers, setContextDividers] = React.useState<string[]>([])
  const [pendingAttachments, setPendingAttachments] = React.useState<PendingAttachment[]>([])
  const [hasMoreMessages, setHasMoreMessages] = React.useState(false)
  const [messagesLoaded, setMessagesLoaded] = React.useState(false)
  const [inlineEditingMessageId, setInlineEditingMessageId] = React.useState<string | null>(null)
  const [historyDrawerOpen, setHistoryDrawerOpen] = React.useState(false)
  const requestFollow = useSetAtom(requestConversationFollowAtom)
  const [branchTree, setBranchTree] = React.useState<import('@profer/shared').BranchTreeSnapshot | null>(null)

  // ===== Per-conversation hooks（分屏独立） =====
  const [selectedModel] = useConversationModel()
  const store = useStore()
  const [delivery, setDelivery] = React.useState<{ runId: string; label: string } | null>(null)
  const scope = coreTargetsForChat(store, conversationId)
  const requestOwner = scope.owner
  const targetId = scope.targetId
  const generation = scope.generation
  const operationScope = React.useMemo(() => ({ targetId, generation }), [targetId, generation])
  const ownerCoreId = requestOwner?.coreId
  const isCurrentOperation = React.useCallback(() => {
    const latest = store.get(coreTargetsAtom)
    return latest.currentId === targetId && latest.generation === generation
  }, [store, targetId, generation])
  const [receiptRefresh, setReceiptRefresh] = React.useState(0)
  const submissionInFlight = React.useRef(new Set<string>())
  React.useEffect(() => { setDelivery(null) }, [targetId, ownerCoreId, conversationId])
  React.useEffect(() => {
    if (!ownerCoreId || scope.status !== 'connected') return
    const owner = { targetId, coreId: ownerCoreId, conversationId }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function reconcile(): Promise<void> {
      try {
        const requests = pendingChatRequests(window.localStorage, owner)
        for (const request of requests) {
          if (disposed || !isCurrentOperation()) return
          const status = await window.electronAPI.getChatRequestStatus({ conversationId, runId: request.runId }, operationScope).catch(() => null)
          if (disposed || !isCurrentOperation()) return
          if (!status?.found) {
            const shownRun = store.get(streamingStatesAtom).get(conversationId)?.runId
            if (!submissionInFlight.current.has(request.runId) && (!shownRun || shownRun === request.runId)) {
              setDelivery(previous => previous?.runId === request.runId && previous.label.includes('已受理') ? previous : { runId: request.runId, label: '原请求回执未确认；未自动重发' })
              if (status?.found === false && shownRun === request.runId) {
                // A missing receipt is not permission to retry, but it is not a live run either.
                store.set(streamingStatesAtom, previous => {
                  const state = previous.get(conversationId)
                  return state?.runId === request.runId ? new Map(previous).set(conversationId, { ...state, streaming: false }) : previous
                })
              }
            }
            continue
          }
          const copy = describeChatRequestStatus(status)
          const terminal = copy.terminal
          const shownRun = store.get(streamingStatesAtom).get(conversationId)?.runId
          if (!shownRun || shownRun === request.runId) {
            // 已确认保存的回执不再占用界面；未确认/未收敛的警告保留直到真正解决。
            setDelivery(previous => copy.dismiss
              ? previous?.runId === request.runId ? null : previous
              : previous?.runId === request.runId && previous.label === copy.label ? previous : { runId: request.runId, label: copy.label })
          }
          if (terminal && !status.live) {
            forgetChatRequest(window.localStorage, request)
            store.set(chatMessageRefreshAtom, previous => new Map(previous).set(conversationId, (previous.get(conversationId) ?? 0) + 1))
            store.set(streamingStatesAtom, previous => {
              const state = previous.get(conversationId)
              return state?.runId === request.runId ? new Map(previous).set(conversationId, { ...state, streaming: false }) : previous
            })
          }
        }
      } finally {
        if (!disposed) timer = setTimeout(() => { void reconcile().catch(console.error) }, 4000)
      }
    }
    void reconcile().catch(console.error)
    return () => { disposed = true; if (timer) clearTimeout(timer) }
  }, [store, conversationId, targetId, ownerCoreId, scope.status, isCurrentOperation, receiptRefresh, operationScope])
  const [contextLength] = useConversationContextLength()
  const [thinkingEnabled] = useConversationThinkingEnabled()
  const [conversationPromptId] = useConversationPromptId()
  const [parallelMode] = useConversationParallelMode()
  const chatContentWidth = useAtomValue(chatContentWidthAtom)

  // ===== 全局 atoms（Map 结构，按 conversationId 读取） =====
  const conversations = useAtomValue(conversationsAtom)
  const coreTargets = useAtomValue(coreTargetsAtom)
  const setConversations = useSetAtom(conversationsAtom)
  const setDraftSessionIds = useSetAtom(draftSessionIdsAtom)
  const setStreamingStates = useSetAtom(streamingStatesAtom)
  const setChatStreamErrors = useSetAtom(chatStreamErrorsAtom)
  const chatStreamErrors = useAtomValue(chatStreamErrorsAtom)
  const chatStreamErrorCodes = useAtomValue(chatStreamErrorCodesAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const refreshMap = useAtomValue(chatMessageRefreshAtom)
  const promptConfig = useAtomValue(promptConfigAtom)
  const userProfile = useAtomValue(userProfileAtom)
  const promptSidebarOpen = useAtomValue(promptSidebarOpenAtom)
  const activeToolIds = useAtomValue(activeToolIdsAtom)
  const setPendingRecommendation = useSetAtom(pendingAgentRecommendationAtom)
  const [chatPendingMessage, setChatPendingMessage] = React.useState<ChatPendingMessage | null>(null)

  // 从全局 atom 读取快速任务待发送消息
  const globalChatPending = useAtomValue(chatPendingMessageAtom)
  const setGlobalChatPending = useSetAtom(chatPendingMessageAtom)

  // 检测到当前对话的待发送消息时，捕获到本地状态
  React.useEffect(() => {
    if (!globalChatPending) return
    if (globalChatPending.conversationId !== conversationId) return
    setChatPendingMessage(globalChatPending)
    setGlobalChatPending(null)
  }, [globalChatPending, conversationId, setGlobalChatPending])

  // ===== 从 Map 派生当前对话状态 =====
  // 按 conversationId 切片订阅：其他对话（分屏 pane、后台会话）的增量不再唤醒本视图。
  const streamState = useAtomValue(conversationStreamStateAtomFamily(conversationId))
  const conversation = conversations.find((c) => c.id === conversationId) ?? null
  const isStreaming = streamState?.streaming ?? false
  const streamingContent = streamState?.content ?? ''
  const streamingReasoning = streamState?.reasoning ?? ''
  const streamingModel = streamState?.model ?? null
  const toolActivities = streamState?.toolActivities ?? []
  const chatError = chatStreamErrors.get(conversationId) ?? null
  const chatErrorCode = chatStreamErrorCodes.get(conversationId) ?? null
  const isInsufficientCredits = chatErrorCode === 'insufficient_credits'
  const refreshVersion = refreshMap.get(conversationId) ?? 0

  // ===== 对话切换时重置状态 =====
  React.useEffect(() => {
    setInlineEditingMessageId(null)
    if (!sideChat) setPendingRecommendation(null)

    // 清空附件列表和缓存
    setPendingAttachments((prev) => {
      // 释放 blob URLs
      prev.forEach((att) => {
        if (att.previewUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(att.previewUrl)
        }
      })
      return []
    })

    // 清空附件数据缓存（如果存在）
    if (window.__pendingAttachmentData) {
      window.__pendingAttachmentData.clear()
    }
  }, [conversationId, setPendingRecommendation, sideChat])

  // ===== 加载消息 + 上下文分隔线 =====
  React.useEffect(() => {
    let active = true
    setMessagesLoaded(false)
    window.electronAPI
      .getBranch(conversationId)
      .then((msgs) => {
        if (!active) return
        setMessages(msgs)
        setHasMoreMessages(false)
        setMessagesLoaded(true)

        // 消息加载完成后，清除已完成的流式状态（streaming=false 的过渡气泡）
        // 在同一个微任务中执行，确保 React 在一次渲染中同时显示持久化消息并移除流式气泡
        setStreamingStates((prev) => {
          const state = prev.get(conversationId)
          if (!state || state.streaming) return prev  // 仍在流式中，不清除
          const map = new Map(prev)
          map.delete(conversationId)
          return map
        })
      })
      .catch(console.error)
    return () => { active = false }
  }, [conversationId, refreshVersion, setStreamingStates])

  // ===== 外部用户消息公告（桌面/移动端任一端发送） =====
  // 主进程在用户消息落盘后广播 STREAM_USER；这里按 id 合并，不触发全量重载：
  // - 本端乐观 temp- 消息原位换成真实消息；
  // - 另一端发起的消息直接追加。
  const externalUserMessages =
    useAtomValue(chatExternalUserMessagesAtom).get(conversationId) ?? EMPTY_CHAT_MESSAGES
  const consumedExternalUserIdsRef = React.useRef<{ conversationId: string; ids: Set<string> }>({
    conversationId,
    ids: new Set(),
  })
  React.useEffect(() => {
    if (consumedExternalUserIdsRef.current.conversationId !== conversationId) {
      consumedExternalUserIdsRef.current = { conversationId, ids: new Set() }
    }
    if (!messagesLoaded || externalUserMessages.length === 0) return
    const consumed = consumedExternalUserIdsRef.current.ids
    setMessages((prev) => {
      let changed = false
      const next = [...prev]
      for (const incoming of externalUserMessages) {
        if (consumed.has(incoming.id)) continue
        if (next.some((message) => message.id === incoming.id)) {
          consumed.add(incoming.id)
          continue
        }
        const optimisticIndex = next.findIndex(
          (message) =>
            message.id.startsWith('temp-') &&
            message.role === 'user' &&
            message.content === incoming.content,
        )
        if (optimisticIndex >= 0) {
          // temp 气泡已被播过一次入场动画：迁移抑制，避免同一条消息落盘后重播。
          transferUserMessagePopIn(next[optimisticIndex]!.id, incoming.id)
          next[optimisticIndex] = incoming
        } else {
          next.push(incoming)
        }
        consumed.add(incoming.id)
        changed = true
      }
      return changed ? next : prev
    })
  }, [conversationId, externalUserMessages, messagesLoaded])

  // 从对话元数据加载分隔线
  React.useEffect(() => {
    if (conversation?.contextDividers) {
      setContextDividers(conversation.contextDividers)
    } else {
      setContextDividers([])
    }
  }, [conversation?.contextDividers])

  // 模型从 metadata/会话覆盖值派生，目录失效只改变可用性，不改写历史绑定。

  const syncContextDividers = React.useCallback(async (
    convId: string,
    msgs: { id: string }[],
    currentDividers: string[],
  ): Promise<string[]> => {
    const messageIdSet = new Set(msgs.map((msg) => msg.id))
    const newDividers = currentDividers.filter((id) => messageIdSet.has(id))
    if (newDividers.length !== currentDividers.length) {
      setContextDividers(newDividers)
      await window.electronAPI.updateContextDividers(convId, newDividers)
    }
    return newDividers
  }, [])

  /** 发送消息 */
  const handleSend = React.useCallback(async (
    content: string,
    options?: {
      attachments?: FileAttachment[]
      consumePendingAttachments?: boolean
      messageCountBeforeSend?: number
      contextDividersOverride?: string[]
      /** 重发 / 编辑后重发：该 user 节点已由 forkBranchAt 创建，sendMessage 不再追加重复消息 */
      pendingUserMessageId?: string
      fork?: ChatSendInput['fork']
    },
  ): Promise<boolean | void> => {
    // 每次发送读取最新 store，附件保存/分支重发期间的目录变化也会阻止旧绑定。
    if (!isCurrentOperation() || store.get(streamingStatesAtom).get(conversationId)?.streaming) return
    const selectedModel = store.get(conversationModelAtomFamily(conversationId))
    if (!selectedModel) {
      toast.error('当前模型不可用，请重新选择已启用的 Chat 模型')
      return
    }

    const consumePending = options?.consumePendingAttachments ?? true
    const ownedToolIds = store.get(activeToolIdsAtom)

    // 清除当前对话的错误消息
    setChatStreamErrors((prev) => {
      if (!prev.has(conversationId)) return prev
      const map = new Map(prev)
      map.delete(conversationId)
      return map
    })

    // 判断是否为第一条消息（发送前历史为空）
    const messageCountBeforeSend = options?.messageCountBeforeSend ?? messages.length
    const isFirstMessage = messageCountBeforeSend === 0
    console.log('[ChatView] 发送消息 - isFirstMessage:', isFirstMessage, 'messageCountBeforeSend:', messageCountBeforeSend, 'conversationId:', conversationId)
    // 自动命名窗口：每轮发送都登记本轮渠道/模型，由主进程判定该不该命名（未定稿前会被前几轮
    // 有效消息逐步精修，定稿或用户手动改名后立即停止）。
    if (content) {
      registerPendingTitle(conversationId, {
        userMessage: content,
        channelId: selectedModel.channelId,
        modelId: selectedModel.modelId,
      })
    }
    if (isFirstMessage) {
      // 取消 draft 标记，让会话出现在侧边栏
      setDraftSessionIds((prev: Set<string>) => {
        if (!prev.has(conversationId)) return prev
        const next = new Set(prev)
        next.delete(conversationId)
        return next
      })
    }

    let savedAttachments: FileAttachment[] = options?.attachments ?? []

    if (consumePending) {
      // 获取当前待发送附件的快照
      const currentAttachments = [...pendingAttachments]

      // 保存附件到磁盘（通过 IPC）
      savedAttachments = []
      for (const att of currentAttachments) {
        const base64Data = window.__pendingAttachmentData?.get(att.id)
        if (!base64Data) {
          const errorMessage = `附件「${att.filename}」数据已丢失，请重新添加后再发送`
          setChatStreamErrors((prev) => new Map(prev).set(conversationId, errorMessage))
          toast.error(errorMessage)
          return
        }

        try {
          const input: AttachmentSaveInput = {
            conversationId,
            filename: att.filename,
            mediaType: att.mediaType,
            data: base64Data,
          }
          if (!isCurrentOperation()) return
          const result = await window.electronAPI.saveAttachment(input, operationScope)
          if (!isCurrentOperation()) return
          savedAttachments.push(result.attachment)
        } catch (error) {
          console.error('[ChatView] 保存附件失败:', error)
          const errorMessage = `附件「${att.filename}」保存失败，请重试`
          setChatStreamErrors((prev) => new Map(prev).set(conversationId, errorMessage))
          toast.error(errorMessage)
          return
        }
      }

      const latestSelection = store.get(conversationModelAtomFamily(conversationId))
      if (latestSelection?.channelId !== selectedModel.channelId || latestSelection?.modelId !== selectedModel.modelId) {
        toast.error('模型配置已变化，请重新发送')
        return
      }

      // 清理 pending 附件和临时缓存
      for (const att of currentAttachments) {
        if (att.previewUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(att.previewUrl)
        }
        window.__pendingAttachmentData?.delete(att.id)
      }
      setPendingAttachments([])
    }

    const latestSelection = store.get(conversationModelAtomFamily(conversationId))
    if (latestSelection?.channelId !== selectedModel.channelId || latestSelection?.modelId !== selectedModel.modelId) {
      toast.error('模型配置已变化，请重新发送')
      return
    }

    if (!isCurrentOperation() || store.get(streamingStatesAtom).get(conversationId)?.streaming) return
    const runId = crypto.randomUUID()
    const identity: ChatRequestIdentity | undefined = requestOwner && { ...requestOwner, runId }
    if (identity) {
      try { rememberChatRequest(window.localStorage, identity) }
      catch { toast.error('无法保存原请求身份，未发送'); return }
      submissionInFlight.current.add(runId)
      setDelivery({ runId, label: '等待 Core 受理；尚未确认落库' })
    }
    requestFollow(conversationId)
    // 初始化当前对话的流式状态
    setStreamingStates((prev) => {
      const map = new Map(prev)
      map.set(conversationId, {
        runId,
        streaming: true,
        content: '',
        reasoning: '',
        model: selectedModel.modelId,
        toolActivities: [],
        startedAt: Date.now(),
      })
      return map
    })

    // 乐观更新：发送瞬间若会话已归档，立即取消归档，
    // 让侧边栏立即把它移到未归档列表，无需等待 STREAM_COMPLETE。
    // 后端 appendMessage 已会做同样的取消归档，STREAM_COMPLETE 时会再用 listConversations 对齐
    setConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === conversationId)
      if (idx === -1) return prev
      const conv = prev[idx]!
      if (!conv.archived) return prev
      const next = [...prev]
      next[idx] = { ...conv, archived: false, updatedAt: Date.now() }
      return next
    })

    const input: ChatSendInput = {
      conversationId,
      runId,
      userMessage: content,
      messageHistory: [], // 后端已改为从磁盘读取完整历史，无需前端传入
      channelId: selectedModel.channelId,
      modelId: selectedModel.modelId,
      contextLength,
      contextDividers: options?.contextDividersOverride ?? contextDividers,
      attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
      thinkingEnabled: thinkingEnabled || undefined,
      systemMessage: resolveSystemMessage(conversationPromptId, promptConfig, userProfile.userName),
      enabledToolIds: ownedToolIds.length > 0 ? ownedToolIds : undefined,
      ...(options?.fork ? { fork: options.fork } : {}),
      ...(options?.pendingUserMessageId ? { pendingUserMessageId: options.pendingUserMessageId } : {}),
    }

    // 优化更新：立即在 UI 中显示用户消息。
    // 重发场景下 forkBranchAt 已经把新 user 节点写入并 refresh 到本地，这里不能再乐观插入一条重复的 temp 消息。
    const optimisticMessageId = options?.pendingUserMessageId || options?.fork ? null : `temp-${runId}`
    // 入场动画：本端发出的这条 user 消息首次上屏时弹一下。
    // 重发/编辑重发已有节点 id，也一并登记，屏幕上的那条同样该弹。
    markUserMessageEntering(optimisticMessageId ?? options?.pendingUserMessageId)
    if (optimisticMessageId) {
      setMessages((prev) => [
        ...prev,
        {
          id: optimisticMessageId,
          parentId: prev.length > 0 ? prev[prev.length - 1]!.id : null,
          role: 'user',
          content,
          createdAt: Date.now(),
          attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
        },
      ])
    }

    try {
      if (identity) {
        await window.electronAPI.submitChatRequest(input, operationScope)
        if (isCurrentOperation()) {
          setDelivery(previous => previous?.runId === runId && previous.label.startsWith('等待')
            ? { runId, label: '已受理；正在核对落库与运行结果' }
            : previous)
          setReceiptRefresh(value => value + 1)
        }
      } else {
        await window.electronAPI.sendMessage(input, operationScope)
      }
      return true
    } catch (error) {
      const rejected = !identity || String(error).includes('CHAT_SUBMIT_REJECTED:')
      if (identity && rejected) forgetChatRequest(window.localStorage, identity)
      if (!isCurrentOperation()) return
      if (identity && !rejected) {
        setDelivery(previous => previous?.runId === runId && previous.label.startsWith('等待')
          ? { runId, label: '原请求回执未确认；未自动重发，正在查询原请求' } : previous)
        setReceiptRefresh(value => value + 1)
        return false
      }
      setStreamingStates((prev) => {
        if (prev.get(conversationId)?.runId !== runId) return prev
        const map = new Map(prev); map.delete(conversationId); return map
      })
      if (optimisticMessageId) setMessages((prev) => prev.filter((message) => message.id !== optimisticMessageId))
      const errorMessage = error instanceof Error ? error.message : '消息发送失败，请重试'
      if (identity) setDelivery({ runId, label: 'Core 明确未受理；没有启动新一轮' })
      setChatStreamErrors((prev) => new Map(prev).set(conversationId, errorMessage))
      toast.error(errorMessage)
      return false
    } finally {
      submissionInFlight.current.delete(runId)
    }
  }, [
    conversationId,
    coreTargets,
    requestOwner,
    operationScope,
    isCurrentOperation,
    requestFollow,
    selectedModel,
    messages.length,
    pendingAttachments,
    contextLength,
    contextDividers,
    thinkingEnabled,
    conversationPromptId,
    promptConfig,
    userProfile.userName,
    activeToolIds,
    store,
    setChatStreamErrors,
    setStreamingStates,
    setConversations,
  ])

  // ===== 自动发送快速任务消息 =====
  // 使用 queueMicrotask 延迟发送：microtask 在当前任务结束后、React 下一次渲染前执行，
  // 避免 setState → 重渲染 → cleanup 取消 timer 的竞态。
  React.useEffect(() => {
    if (!chatPendingMessage) return
    if (chatPendingMessage.conversationId !== conversationId) return
    if (!selectedModel || isStreaming) return

    const pending = chatPendingMessage
    setChatPendingMessage(null)

    queueMicrotask(() => {
      handleSend(pending.message, {
        consumePendingAttachments: false,
        messageCountBeforeSend: 0,
        attachments: pending.attachments,
      })
    })
  }, [chatPendingMessage, conversationId, selectedModel, isStreaming, handleSend])

  /** 在某条 user message 的兄弟位置 fork 一条新 user message（不删除任何旧节点） */
  const forkFromMessage = React.useCallback(async (
    messageId: string,
    payload: { role: 'user'; content: string; attachments?: FileAttachment[] },
  ): Promise<{
    targetAttachments: FileAttachment[]
    messageCountBeforeSend: number
    contextDividersAfterTruncate: string[]
    newUserMessage: ChatMessage
  }> => {
    const target = messages.find((msg) => msg.id === messageId)
    const targetIndex = messages.findIndex((msg) => msg.id === messageId)
    const targetAttachments = target?.attachments ?? []

    const newUserMessage = await window.electronAPI.forkBranchAt(
      conversationId,
      messageId,
      {
        role: payload.role,
        content: payload.content,
        attachments: payload.attachments,
      },
    )

    // 重新拉取激活分支（forkBranchAt 已更新 activePath 并把新节点追加到末尾）
    const refreshed = await window.electronAPI.getBranch(conversationId)
    setMessages(refreshed)
    setHasMoreMessages(false)

    if (inlineEditingMessageId && inlineEditingMessageId !== messageId && !refreshed.some((m) => m.id === inlineEditingMessageId)) {
      setInlineEditingMessageId(null)
    }

    const contextDividersAfterTruncate = await syncContextDividers(conversationId, refreshed, contextDividers)
    return {
      targetAttachments,
      messageCountBeforeSend: targetIndex >= 0 ? targetIndex : refreshed.length,
      contextDividersAfterTruncate,
      newUserMessage,
    }
  }, [
    conversationId,
    messages,
    contextDividers,
    inlineEditingMessageId,
    syncContextDividers,
  ])

  /** Target the displayed run; an ack does not remove streamed content before refresh. */
  const handleStop = React.useCallback((): void => {
    const runId = streamState?.runId
    if (!runId || !isCurrentOperation() || store.get(streamingStatesAtom).get(conversationId)?.runId !== runId) return
    void window.electronAPI.stopGeneration(conversationId, runId, operationScope).then(result => {
      if (!isCurrentOperation() || !result) return
      setReceiptRefresh(value => value + 1)
      if (!result.stopped) toast.info('目标轮已结束或不再是当前运行')
    }).catch((error: unknown) => { if (isCurrentOperation()) toast.error('未确认停止；不会停止新的运行', { description: error instanceof Error ? error.message : String(error) }) })
  }, [conversationId, streamState?.runId, isCurrentOperation, operationScope, store])

  // 监听快捷键系统分发的 stop-generation 事件
  React.useEffect(() => {
    if (sideChat) return
    const handler = (): void => {
      if (isStreaming) handleStop()
    }
    window.addEventListener('profer:stop-generation', handler)
    return () => window.removeEventListener('profer:stop-generation', handler)
  }, [isStreaming, handleStop, sideChat])

  /** 重新拉取分支树（给 BranchTreeView 用） */
  const reloadBranchTree = React.useCallback(async (): Promise<void> => {
    const tree = await window.electronAPI.getBranchTree(conversationId)
    setBranchTree(tree)
  }, [conversationId])

  /** 删除消息 */
  const handleDeleteMessage = React.useCallback(async (messageId: string): Promise<void> => {
    try {
      const updatedMessages = await window.electronAPI.deleteMessage(
        conversationId,
        messageId
      )
      setMessages(updatedMessages)
      if (inlineEditingMessageId === messageId) {
        setInlineEditingMessageId(null)
      }
      // 删除可能改 activePath（截断/回退），刷新树状图让被删节点从树上消失
      await reloadBranchTree()
      await syncContextDividers(conversationId, updatedMessages, contextDividers)
    } catch (error) {
      console.error('[ChatView] 删除消息失败:', error)
    }
  }, [conversationId, contextDividers, inlineEditingMessageId, reloadBranchTree, syncContextDividers])

  /** 重新发送：在该 user message 的兄弟位置 fork 一条新 user message 并触发重发 */
  const handleResendMessage = React.useCallback(async (message: { id: string; content: string }): Promise<void> => {
    if (isStreaming || !isCurrentOperation()) return
    if (!store.get(conversationModelAtomFamily(conversationId))) {
      toast.error('当前模型不可用，请重新选择已启用的 Chat 模型')
      return
    }

    try {
      const target = messages.find((m) => m.id === message.id)
      const targetAttachments = target?.attachments ?? []
      if (requestOwner) {
        await handleSend(message.content, { attachments: targetAttachments, consumePendingAttachments: false,
          fork: { anchorMessageId: message.id, expectedActiveTailId: messages.at(-1)?.id ?? null } })
        return
      }
      const forked = await forkFromMessage(message.id, {
        role: 'user',
        content: message.content,
        attachments: targetAttachments,
      })
      await handleSend(message.content, {
        attachments: forked.targetAttachments,
        consumePendingAttachments: false,
        messageCountBeforeSend: forked.messageCountBeforeSend,
        contextDividersOverride: forked.contextDividersAfterTruncate,
        pendingUserMessageId: forked.newUserMessage.id,
      })
    } catch (error) {
      console.error('[ChatView] 重新发送失败:', error)
    }
  }, [isStreaming, forkFromMessage, handleSend, messages, store, conversationId, requestOwner, isCurrentOperation])

  /** 开始原地编辑 */
  const handleStartInlineEdit = React.useCallback((message: { id: string }): void => {
    if (isStreaming) return
    setInlineEditingMessageId(message.id)
  }, [isStreaming])

  /** 取消原地编辑 */
  const handleCancelInlineEdit = React.useCallback((): void => {
    setInlineEditingMessageId(null)
  }, [])

  /** 提交原地编辑：在该消息的兄弟位置 fork 一条新内容并触发重发 */
  const inlineEditSubmitRef = React.useRef(false)

  const handleSubmitInlineEdit = React.useCallback(async (
    message: { id: string; content: string },
    payload: InlineEditSubmitPayload,
  ): Promise<void> => {
    if (isStreaming || inlineEditSubmitRef.current || !isCurrentOperation()) return
    if (!store.get(conversationModelAtomFamily(conversationId))) {
      toast.error('当前模型不可用，请重新选择已启用的 Chat 模型')
      return
    }
    inlineEditSubmitRef.current = true
    const trimmed = payload.content.trim()
    if (!trimmed && payload.keepExistingAttachments.length === 0 && payload.newAttachments.length === 0) {
      inlineEditSubmitRef.current = false
      return
    }

    try {
      const newSavedAttachments: FileAttachment[] = []
      for (const newAttachment of payload.newAttachments) {
        if (!isCurrentOperation()) return
        const input: AttachmentSaveInput = {
          conversationId,
          filename: newAttachment.filename,
          mediaType: newAttachment.mediaType,
          data: newAttachment.data,
        }
        const result = await window.electronAPI.saveAttachment(input, operationScope)
        newSavedAttachments.push(result.attachment)
      }

      if (!isCurrentOperation()) return
      const attachments = [...payload.keepExistingAttachments, ...newSavedAttachments]
      if (requestOwner) {
        const sent = await handleSend(trimmed, { attachments, consumePendingAttachments: false,
          fork: { anchorMessageId: message.id, expectedActiveTailId: messages.at(-1)?.id ?? null } })
        if (sent && isCurrentOperation()) setInlineEditingMessageId(null)
        return
      }
      // Compatibility for old desktop/Core: keep files referenced by the original branch.
      const forked = await forkFromMessage(message.id, { role: 'user', content: trimmed, attachments })
      await handleSend(trimmed, {
        attachments: [...payload.keepExistingAttachments, ...newSavedAttachments],
        consumePendingAttachments: false,
        messageCountBeforeSend: forked.messageCountBeforeSend,
        contextDividersOverride: forked.contextDividersAfterTruncate,
        pendingUserMessageId: forked.newUserMessage.id,
      })
      setInlineEditingMessageId(null)
    } catch (error) {
      console.error('[ChatView] 原地编辑重发失败:', error)
    } finally {
      inlineEditSubmitRef.current = false
    }
  }, [conversationId, isStreaming, forkFromMessage, handleSend, store, requestOwner, messages, isCurrentOperation, operationScope])

  /** 清除上下文（toggle 最后消息的分隔线） */
  const handleClearContext = React.useCallback((): void => {
    if (messages.length === 0) return

    const lastMessage = messages[messages.length - 1]!
    const lastMessageId = lastMessage.id

    let newDividers: string[]
    if (contextDividers.includes(lastMessageId)) {
      // 已有分隔线 → 删除
      newDividers = contextDividers.filter((id) => id !== lastMessageId)
    } else {
      // 无分隔线 → 添加
      newDividers = [...contextDividers, lastMessageId]
    }

    setContextDividers(newDividers)
    window.electronAPI
      .updateContextDividers(conversationId, newDividers)
      .catch(console.error)
  }, [conversationId, messages, contextDividers])

  /** 删除分隔线 */
  const handleDeleteDivider = React.useCallback((messageId: string): void => {
    const newDividers = contextDividers.filter((id) => id !== messageId)
    setContextDividers(newDividers)
    window.electronAPI
      .updateContextDividers(conversationId, newDividers)
      .catch(console.error)
  }, [conversationId, contextDividers])

  /** 切换激活路径：把路径写到 main，重渲染 */
  const handleSetActivePath = React.useCallback(async (path: string[]) => {
    const updated = await window.electronAPI.setActivePath(conversationId, path)
    setMessages(updated)
    setHasMoreMessages(false)
    return updated
  }, [conversationId])

  /** 切换激活分支（被 BranchTreeView 调用） */
  const handleSetActivePathViaTree = React.useCallback(
    async (path: string[]): Promise<void> => {
      await handleSetActivePath(path)
      await reloadBranchTree()
    },
    [handleSetActivePath, reloadBranchTree],
  )

  /** 加载整个分支树快照（用于树视图） */
  const loadBranchTree = React.useCallback(async () => {
    return window.electronAPI.getBranchTree(conversationId)
  }, [conversationId])

  /** 加载全部历史消息（向上滚动时触发） */
  const handleLoadMore = React.useCallback(async (): Promise<void> => {
    const branch = await window.electronAPI.getBranch(conversationId)
    setMessages(branch)
    setHasMoreMessages(false)
  }, [conversationId])

  // 新会话（空对话）：欢迎语与输入框一起垂直居中，而不是让输入框贴底
  const isEmptyConversation = messagesLoaded && !isStreaming && messages.length === 0

  // 输入卡片：底部贴边布局与居中欢迎布局共用同一份结构
  const chatComposer = (
    <ChatInput
            conversationId={conversationId}
            streaming={isStreaming}
            pendingAttachments={pendingAttachments}
            onSetPendingAttachments={setPendingAttachments}
            onSend={handleSend}
            onStop={handleStop}
            onClearContext={handleClearContext}
      sideChat={sideChat}
      flush={isEmptyConversation && !sideChat}
    />
  )

  /** 内容列宽度：消息内层、输入框和横幅共用；滚动区不受它约束 */
  const contentWidthStyle: React.CSSProperties = { maxWidth: `min(${chatContentWidth}px, 100%)` }

  return (
    <div className="flex h-full overflow-hidden">
      {/* 主内容区域 */}
      <div
        ref={minimapHostRef}
        data-profer-navigation-region="conversation"
        tabIndex={-1}
        className="relative flex flex-col h-full flex-1 min-w-0"
        style={RAIL_INSET_STYLE}
      >
        {/* 主窗口动作进入顶栏，独立窗口保留自己的标题与操作。 */}
        {!sideChat && <ChatHeader conversation={conversation} standalone={standalone} onOpenHistory={() => setHistoryDrawerOpen(true)} />}
        {/* 消息滚动区占满主区，滚动条贴页面边缘；内层内容按列宽居中——
            输入框、消息和代码块共用同一条栅格。列宽由输入框两侧的
            ComposerWidthGrip 拖动调整（存 settings.json）；并排模式是两列对话，
            仍按 72rem 处理以便每列可读。 */}
          {/* 消息区（空对话时仅隐藏，欢迎语与输入框由下方居中容器承载） */}
          <ChatMessages
            minimapHostRef={minimapHostRef}
            conversationId={conversationId}
            messages={messages}
            messagesLoaded={messagesLoaded}
            streaming={isStreaming}
            streamingContent={streamingContent}
            streamingReasoning={streamingReasoning}
            streamingModel={streamingModel}
            startedAt={streamState?.startedAt}
            toolActivities={toolActivities}
            contextDividers={contextDividers}
            hasMore={hasMoreMessages}
            onDeleteMessage={handleDeleteMessage}
            onResendMessage={handleResendMessage}
            onStartInlineEdit={handleStartInlineEdit}
            onSubmitInlineEdit={handleSubmitInlineEdit}
            onCancelInlineEdit={handleCancelInlineEdit}
            inlineEditingMessageId={inlineEditingMessageId}
            onDeleteDivider={handleDeleteDivider}
            onLoadMore={handleLoadMore}
            onOpenHistory={() => setHistoryDrawerOpen(true)}
            hidden={isEmptyConversation}
          />
          {sideChat && isEmptyConversation && (
            <div className="flex min-h-0 flex-1 items-center justify-center px-6 pb-8">
              <div className="flex max-w-[18rem] flex-col items-center text-center">
                <div className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted/55 text-muted-foreground">
                  <MessageCircle className="size-[18px]" strokeWidth={1.7} />
                </div>
                <p className="text-[13px] font-medium text-foreground/85">开始侧边聊天</p>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  直接提问，或从主会话划选一段内容后带入这里讨论。
                </p>
              </div>
            </div>
          )}

          {/* 错误提示 */}
          {delivery && <div role="status" className="px-3 py-1 text-xs text-muted-foreground">{delivery.label}</div>}
          {chatError && (
            <div className="mx-auto w-full px-2.5 md:px-[18px] mb-2" style={parallelMode ? undefined : contentWidthStyle}>
            <div role="alert" className={`px-4 py-2.5 rounded-lg text-sm flex items-center gap-2 ${isInsufficientCredits ? 'bg-warning/15 text-foreground' : 'bg-destructive/10 text-destructive-text'}`}>
              {isInsufficientCredits ? <Wallet className="size-4 shrink-0 text-warning" aria-hidden="true" /> : <AlertCircle className="size-4 shrink-0" aria-hidden="true" />}
              <span className="flex-1 break-all">{chatError}</span>
              {isInsufficientCredits && (
                <button
                  type="button"
                  className="shrink-0 px-2.5 py-1 rounded-md bg-warning/20 hover:bg-warning/30 text-foreground font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  onClick={() => {
                    setSettingsTab('credits')
                    setSettingsOpen(true)
                  }}
                >
                  查看额度
                </button>
              )}
              <button
                type="button"
                aria-label="关闭错误提示"
                title="关闭错误提示"
                className="shrink-0 p-0.5 rounded hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus transition-colors"
                onClick={() => {
                  setChatStreamErrors((prev) => {
                    const map = new Map(prev)
                    map.delete(conversationId)
                    return map
                  })
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            </div>
          )}

          {/* Agent 模式推荐横幅：独立会话窗口不接管跨模式迁移 */}
          {!standalone && !sideChat && (
            <div className="mx-auto w-full" style={parallelMode ? undefined : contentWidthStyle}>
              <AgentRecommendBanner />
            </div>
          )}

          {/* 底部：新会话时欢迎语与输入框整体略低于中线；矮窗口自动收回顶部留白 */}
          {isEmptyConversation && !sideChat ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-8 pt-[clamp(0px,calc(30vh-242px),8rem)]">
              <WelcomeEmptyState variant="inline">
                <div className="relative mx-auto w-full" style={contentWidthStyle}>
                  {!parallelMode && (
                    <>
                      <ComposerWidthGrip side="left" />
                      <ComposerWidthGrip side="right" />
                    </>
                  )}
                  <div className="px-2.5 md:px-[18px]">{chatComposer}</div>
                </div>
              </WelcomeEmptyState>
            </div>
          ) : (
            <div className="relative mx-auto w-full shrink-0" style={parallelMode ? { maxWidth: 'min(72rem, 100%)' } : contentWidthStyle}>
              {!sideChat && !parallelMode && (
                <>
                  <ComposerWidthGrip side="left" />
                  <ComposerWidthGrip side="right" />
                </>
              )}
              {chatComposer}
            </div>
          )}
      </div>

      {/* 分支树视图 */}
      <BranchTreeView
        open={historyDrawerOpen}
        onOpenChange={setHistoryDrawerOpen}
        conversationId={conversationId}
        tree={branchTree}
        onSwitchToPath={handleSetActivePathViaTree}
        onReloadTree={reloadBranchTree}
        onDeleteMessage={handleDeleteMessage}
      />

      {/* 提示词编辑侧栏：折叠时不占布局宽度，否则聊天区（含输入框）会被挤偏、左右不对称 */}
      {!sideChat && <div className={cn(
        'chat-prompt-sidebar relative flex-shrink-0 transition-[width] duration-300 ease-in-out overflow-hidden titlebar-drag-region',
        promptSidebarOpen ? 'w-[300px] border-l' : 'w-0'
      )}>
        <div className={cn(
          'w-[300px] h-full transition-opacity duration-200 titlebar-no-drag',
          promptSidebarOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'
        )}>
          <PromptEditorSidebar />
        </div>
      </div>}
    </div>
  )
}
