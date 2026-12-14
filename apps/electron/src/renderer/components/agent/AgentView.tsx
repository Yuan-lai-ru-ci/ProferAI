import { useAgentPayloadHistory } from './use-agent-payload-history'
import { AgentHistoryContext } from './agent-history-context'
import { SentWorkContext, type SentWorkScope } from './WorkPolicyReceipt'
import { isTargetInteractive, reportWindowPhase } from '@/lib/window-phase'
import { windowBootstrapAtom } from '@/atoms/app-windows'
/**
 * AgentView — Agent 模式主视图容器
 *
 * 职责：
 * - 加载当前 Agent 会话消息
 * - 发送/停止/压缩 Agent 消息
 * - 附件上传处理
 * - AgentHeader 支持标题编辑 + 文件浏览器切换
 *
 * 注意：IPC 流式事件监听已提升到全局 useGlobalAgentListeners，
 * 本组件为纯展示 + 交互组件。
 *
 * 布局：AgentHeader | AgentMessages | AgentInput + 可选 FileBrowser 侧面板
 */

import * as React from 'react'
import { atom, useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { Button } from '@profer/ui/primitives/button'
import { toast } from 'sonner'
import { Square, Settings, Paperclip, FolderPlus, X, Copy, Check, Sparkles, GitBranch } from 'lucide-react'
import { AgentMessages } from './AgentMessages'
import { WelcomeEmptyState } from '@/components/welcome/WelcomeEmptyState'
import { AgentRuntimeSelector } from './AgentRuntimeSelector'
import { AgentHeader } from './AgentHeader'
import { createAgentComposerToolbarItems } from './agent-composer-toolbar-config'
import { composerToolbarPreferencesAtom } from '@/atoms/composer-toolbar-preferences'
import { GoalStatusBar, GoalStatusDialog } from './GoalStatusBar'
import { agentGoalAtomFamily, getGoalActions, GOAL_STATUS_LABELS, goalEditorAtomFamily, goalReplacementAtomFamily, startGoalWithReplacement } from '@/atoms/goal-atoms'
import { ContextUsageBadge } from './ContextUsageBadge'
import { resolvePlanQuotaChannelId } from './context-usage-badge-channel'
import { supportsChannelPlanQuota } from '@/lib/channel-plan-quota'
import { isAgentModelSelectionValid, nextAgentChannelIdsAfterModelSelect, resolveAgentBindingState, resolveAgentModelSelection, resolveAgentRuntimeSelection, type AgentBindingState } from '@/lib/agent-channel-selection'
import { dropRewoundSessionFileChanges } from '@/lib/session-file-changes'
import { PermissionBanner } from './PermissionBanner'
import { TaskHistoryButton } from './RuntimeProcessPanel'
import { BackgroundTaskControls } from './BackgroundTaskControls'
import { PermissionModeSelector } from './PermissionModeSelector'
import { applyAuthoritativeSessionPermission, resolveSessionPermissionMode } from '@/lib/agent-session-permission'
import { PresetSelector } from './PresetSelector'
import { isLegacyUnsetPreset, referenceForSelectablePreset, resolveSelectableSessionPreset, selectableAgentPresets } from './preset-selector-utils'
import { coreScopedPresetCacheKey, agentPresetsAtom, agentPresetsLoadedAtom } from '@/atoms/agent-preset-atoms'
import { AskUserBanner } from './AskUserBanner'
import { GoalProposalBanner } from './GoalProposalBanner'
import { ExitPlanModeBanner } from './ExitPlanModeBanner'
import { PlanModeDashedBorder } from './PlanModeDashedBorder'
import { AttachmentPreviewItem } from '@/components/chat/AttachmentPreviewItem'
import { PEN_INK_ENABLED, PenInkLayerSafe } from '@/components/chat/PenInkLayer'
import { RichTextInput, type RichTextInputHandle } from '@/components/ai-elements/rich-text-input'
import { SpeechButton, useLoadVoiceDictationSettings } from '@/components/ai-elements/speech-button'
import { voiceDictationEnabledAtom } from '@/atoms/voice-dictation-atoms'
import { ComposerToolbar, type ComposerToolbarItem } from '@/components/ai-elements/composer/ComposerToolbar'
import {
  AgentComposerToolMenuItem,
  AgentComposerToolPopover,
  AgentComposerToolTrigger,
} from '@/components/ai-elements/composer/ComposerTool'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import { Dialog, DialogContent, DialogTitle } from '@profer/ui/primitives/dialog'
import { ProjectGraphPanel } from './ProjectGraphPanel'
import { cn } from '@/lib/utils'
import { rollbackRejectedAgentRunState } from '@/lib/agent-stream-state-cleanup'
import { countRunningDelegations } from '@/domains/agent-runtime/agent-runtime-display-policy'
import { updateComposerRuntime, updateComposerSettings, openComposerFileDialog, openComposerFolderDialog, updateAgentComposerModel, listComposerPresets, rebindComposerPreset, getComposerReasoningCapability, attachComposerDirectory } from '@/domains/composer/composer-api'
import { getActiveAccelerator, getAcceleratorDisplay } from '@/lib/shortcut-registry'
import { registerShortcut } from '@/lib/shortcut-registry'
import { autoPreviewEnabledAtom, previewFileMapAtom, pendingQuoteInsertMapAtom, agentInterruptionMapAtom } from '@/atoms/preview-atoms'
import { coreTargetsAtom, coreTargetsLoadedAtom, coreChannelsAtom, coreChannelsLoadedAtom, coreCatalogRevisionAtom, coreTargetTransient, ownsCoreResources } from '@/atoms/core-target-atoms'
import { openFilePreviewTabForSession } from '@/components/diff/preview-opener'
import type { AgentInterruptionState } from '@/atoms/preview-atoms'
import {
  agentStreamingStatesAtom,
  agentSessionStreamingStateAtomFamily,
  agentObservedActivityAtom,
  visibleAgentViewsAtom,
  agentChannelIdAtom,
  agentModelIdAtom,
  agentChannelIdsAtom,
  agentRuntimeAtom,
  agentSessionChannelMapAtom,
  agentSessionModelMapAtom,
  currentAgentWorkspaceIdAtom,
  agentPendingPromptAtom,
  agentPendingFilesAtomFamily,
  agentWorkspacesAtom,
  agentStreamErrorsAtom,
  agentSessionDraftsAtom,
  agentSessionDraftAtomFamily,
  agentSessionDraftHtmlAtom,
  agentSessionDraftHtmlAtomFamily,
  agentPromptSuggestionsAtom,
  agentTurnSuggestionsAtom,
  agentMessageRefreshAtom,
  agentDiffRefreshVersionAtom,
  agentNonGitFileChangesAtom,
  agentSessionTaskPanelModeAtomFamily,
  agentSessionsAtom,
  agentAttachedDirectoriesMapAtom,
  agentAttachedFilesMapAtom,
  workspaceAttachedDirectoriesMapAtom,
  workspaceAttachedFilesMapAtom,
  agentPersistenceMapAtom,
  liveMessagesMapAtom,
  liveMessagesAtomFamily,
  agentThinkingAtom,
  agentEffortAtom,
  stoppedByUserSessionsAtom,
  agentPlanModeSessionsAtom,
  agentPermissionModeMapAtom,
  agentDefaultPermissionModeAtom,
  sessionPersistedPermissionModeAtom,
  agentSessionPathMapAtom,
  allPendingAskUserRequestsAtom,
  allPendingExitPlanRequestsAtom,
  finalizeStreamingActivities,
  workspaceCapabilitiesVersionAtom,
  agentMessageQueueAtomFamily,
  agentQueuePausedMapAtom,
} from '@/atoms/agent-atoms'
import { requestConversationFollowAtom } from '@/atoms/conversation-scroll-intents'
import { persistedGraphAtomFamily } from '@/atoms/graph-atoms'
import { generateSummary } from '@profer/project-core'
import { isTaskProgressTool } from './task-progress'
import { useSessionContextUsage } from './use-session-context-usage'
import { settingsOpenAtom } from '@/atoms/settings-tab'
import { activeViewAtom } from '@/atoms/active-view'
import { activeTabIdAtom } from '@/atoms/tab-atoms'
import { openExplorationBranchTab } from '@/lib/exploration-tab'
import { channelsAtom, channelsLoadedAtom, channelsLoadErrorAtom, requestModelSelectorOpen, thinkingExpandedAtom } from '@/atoms/chat-atoms'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { AgentSessionProvider } from '@/contexts/session-context'
import { ExplorationBranchBar } from './ExplorationBranchBar'
import { DelegationRuntimeBar } from './DelegationRuntimeBar'
import { resolveDelegationConversationRunState, resolveDelegationRuntimeDisplay } from '@/domains/agent-runtime/delegation-runtime-display'
import { AgentModelReasoningPicker } from './AgentModelReasoningPicker'
import { sendWithCmdEnterAtom } from '@/atoms/shortcut-atoms'
import { useOpenPreview } from '@/components/diff/preview-opener'
import type { AgentRunInitiator, AgentRuntime, AgentSendInput, AgentPendingFile, FileDialogLargeFile, ModelOption, SDKMessage, SDKUserMessage, AgentSessionMeta, Channel, TurnResourcePolicy } from '@profer/shared'
import { isUserInputMessage } from '@profer/session-core'
import { describeTurnResources, hasWorkContract } from '@profer/shared'


/** 无待发送引用时复用的稳定空数组，避免每次渲染产生新引用 */

import { canSelectAgentSessionRuntime, AGENT_SESSION_RUNTIME_LOCKED_MESSAGE, MAX_ATTACHMENT_SIZE, isAgentPresetToolGroupDisabled, parseGoalCommand, DEFAULT_AGENT_RUNTIME } from '@profer/shared'
import { fileToBase64, formatFileNames, getFileBaseName, getFileParentPath, isMissingAttachmentData } from '@/lib/file-utils'
import { createClipboardPendingFile, createClipboardTextDraft, makeUniqueAttachmentName } from '@/lib/clipboard-text-attachment'
import { AgentSendButton } from './AgentSendButton'
import { RAIL_INSET_STYLE } from '@/components/ai-elements/scroll-minimap'
import { markUserMessageEntering } from '@/lib/user-message-pop-in'
import { clearSessionReferenceDragState, getSessionReferenceDragData, canReferenceDraggedSession } from '@/lib/session-reference-drag'
import { getFileReferenceDragData, isFileReferenceDrag, toFileReferenceMentions } from '@/lib/file-reference-drag'
import { isSupportedInputDrop } from '@/lib/input-drop-payload'
import { buildQuotedSelectionBlock, buildQuotedSelectionsPrefix, collectQuotedSelectionsFromTexts, getQuoteSourceSignature, parseQuotedSelectionRefs, quotedSelectionFromParsedRef, stripQuoteMarkers } from '@/lib/quoted-selection'
import {
  createAgentQueuedMessage,
  moveQueuedMessage,
  removeQueuedMessage,
  restoreQueuedMessageToFront,
  shouldRestoreQueuedMessageAfterFailure,
  queuedTextToParagraphHtml,
  type QueueDropPlacement,
} from '@/lib/agent-message-queue'
import { AUTO_SEND_RETRY_INTERVAL_MS, shouldAutoSendQueueHead } from '@/lib/agent-autosend-turn'
import { AgentMessageQueue } from './AgentMessageQueue'
import { HandoffSuggestion } from './HandoffSuggestion'
import { useQuoteSourceHighlight } from '@/hooks/useQuoteSourceHighlight'
import { QuoteSourceMarkers } from './QuoteSourceMarkers'
import {
  buildAgentMessagePayload,
  isAgentRunAlreadyActiveError,
  isQueueTargetNoLongerActiveError,
  parseMessageMentions,
} from '@/lib/agent-message-payload'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import { chatContentWidthAtom, longTextPasteAsAttachmentEnabledAtom } from '@/atoms/ui-preferences'
import { ComposerWidthGrip } from '../chat/ComposerWidthGrip'
import { upsertAgentSession } from '@/lib/agent-session-list'
import { resolveForkActionAvailability } from '@/lib/exploration-session'
import { buildGoalToastDescription } from '@/lib/goal-toast'
import { getUserTextFromSDKMessage, resolveRegenerateTarget, resolveRewriteSubmitBlock, resolveRewriteTarget, type RewriteSubmitBlock } from '@/lib/agent-regenerate-anchor'
import type { EditResendRequest } from './SDKMessageRenderer'
import type { RewindClient } from '@/lib/agent-rewind-client'
import { RewindRecoveryPanel } from './RewindRecoveryPanel'
import { RewindDialog, type RewindDialogIntent } from './RewindDialog'
import type { RewindResult, RewindTarget } from '@profer/shared'

/** 「修改重发」被拦下时的提示文案（文案属 UI，故不入纯逻辑模块）。 */
const REWRITE_SUBMIT_BLOCK_MESSAGES: Record<RewriteSubmitBlock, { title: string; description: string }> = {
  'session-active': {
    title: '会话正在运行',
    description: '请等待本轮结束或先停止后再修改重发。',
  },
  'history-boundary': {
    title: '无法修改这条消息',
    description: '更早的消息还没加载，请先加载更早的消息再修改重发。',
  },
}

/** 稳定的空 SDKMessage 数组引用，避免 ?? [] 每次创建新引用 */
const EMPTY_SDK_MESSAGES: SDKMessage[] = []
/** 缺少附加路径时复用引用，避免草稿更新击穿历史消息的 memo。 */
const EMPTY_ATTACHED_PATHS: string[] = []
const LONG_TEXT_ATTACHMENT_THRESHOLD = 2000

/** 构造乐观用户 SDKMessage（用于运行中追加消息立即上屏） */
function createUserSDKMessage(text: string, uuid?: string, createdAt = Date.now()): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    // 临时消息先于主进程来源事实到达；仅用于即时作者展示，不冒充完整 provenance。
    _optimisticUserMessage: true,
    _createdAt: createdAt,
  } as unknown as SDKMessage
}

/**
 * 构造「用户刚发出」的乐观用户消息：同时登记一次入场动画意图。
 *
 * 登记放在所有发送入口共用的构造处（首轮、运行中插入、编辑重发、重新生成），
 * 而不是逐个路径加，避免漏一条导致某条消息不弹。
 */
function createSentUserSDKMessage(text: string, uuid: string, createdAt: number): SDKMessage {
  markUserMessageEntering(uuid)
  return createUserSDKMessage(text, uuid, createdAt)
}

/** 构造中断说明注入文本：告知 Agent 上次任务被中断，并引导从对话历史找回任务继续完成 */
function buildAgentInterruptionText(state: AgentInterruptionState): string {
  const time = new Date(state.at).toLocaleString('zh-CN', { hour12: false, second: undefined })
  return `上次任务被中断（${state.label}，${time}），可能未完成。\n请先查看对话历史中你上一条收到的用户消息，继续完成该任务。`
}

// ===== 工具栏附件按钮（添加文件 / 附加文件夹 二级菜单） =====

function AttachMenuButton({ onAttachFile, onAttachFolder }: {
  onAttachFile: () => void
  onAttachFolder: () => void
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  return (
    <AgentComposerToolPopover
      open={open}
      onOpenChange={setOpen}
      tooltip="添加文件或文件夹"
      className="w-44"
      trigger={
        <AgentComposerToolTrigger
          label="添加文件或文件夹"
        >
          <Paperclip className="size-5" />
        </AgentComposerToolTrigger>
      }
    >
      <AgentComposerToolMenuItem onClick={() => { setOpen(false); onAttachFile() }}>
        <Paperclip className="size-4 shrink-0" />
        添加文件
      </AgentComposerToolMenuItem>
      <AgentComposerToolMenuItem onClick={() => { setOpen(false); onAttachFolder() }}>
        <FolderPlus className="size-4 shrink-0" />
        附加文件夹
      </AgentComposerToolMenuItem>
    </AgentComposerToolPopover>
  )
}

// ===== 工具栏 Graph 按钮（状态感知） =====

function ToolbarGraphButton({ onClick, sessionId }: { onClick: () => void; sessionId: string }): React.ReactElement {
  const atomSummary = useAtomValue(persistedGraphAtomFamily(sessionId))
  const graphSummary = atomSummary ? generateSummary(atomSummary) : null
  const [ipcSummary, setIpcSummary] = React.useState<import('@profer/project-core').GraphSummary | null>(null)

  React.useEffect(() => {
    if (!sessionId) return
    const api = window.electronAPI as { getGraphSummary?: (id: string) => Promise<import('@profer/project-core').GraphSummary> }
    if (!api.getGraphSummary) return
    api.getGraphSummary(sessionId).then(s => { if (s && s.totalTasks > 0) setIpcSummary(s) }).catch(() => {})
  }, [sessionId])

  const summary = graphSummary ?? ipcSummary
  const hasData = summary && summary.totalTasks > 0
  const completed = summary?.statusCounts.completed ?? 0
  const total = summary?.totalTasks ?? 0
  const progress = total > 0 ? Math.round((completed / total) * 100) : 0
  const inProgress = summary?.statusCounts.in_progress ?? 0

  return (
    <AgentComposerToolTrigger
      label={`任务图${hasData ? ` · ${completed}/${total}` : ''}`}
      tooltip={`任务图${hasData ? ` · ${completed}/${total} · ${inProgress > 0 ? '进行中' : progress === 100 ? '完成' : ''}` : ''}`}
      state={hasData ? 'default' : 'muted'}
      onClick={onClick}
      className="active:scale-[0.97]"
    >
      <GitBranch className="size-5 shrink-0" />
    </AgentComposerToolTrigger>
  )
}

export interface AgentViewProps {
  sessionId: string
  /** 独立会话窗口：不渲染依赖顶栏 Tab 的分支/分叉入口 */
  standalone?: boolean
}

export function AgentView({ sessionId, standalone = false }: AgentViewProps): React.ReactElement {
  const store = useStore()
  const chatContentWidth = useAtomValue(chatContentWidthAtom)
  React.useEffect(() => {
    store.set(visibleAgentViewsAtom, prev => new Map(prev).set(sessionId, (prev.get(sessionId) ?? 0) + 1))
    return () => store.set(visibleAgentViewsAtom, prev => {
      const next = new Map(prev)
      const remaining = (prev.get(sessionId) ?? 1) - 1
      if (remaining) next.set(sessionId, remaining); else next.delete(sessionId)
      return next
    })
  }, [sessionId, store])
  const minimapHostRef = React.useRef<HTMLDivElement>(null)
  const [pendingGoalReplacement, setPendingGoalReplacement] = useAtom(goalReplacementAtomFamily(sessionId))
  const [goalStatusOpen, setGoalStatusOpen] = React.useState(false)
  const [replacingGoal, setReplacingGoal] = React.useState(false)
  const [currentGoal, setCurrentGoal] = useAtom(agentGoalAtomFamily(sessionId))
  const setGoalEditor = useSetAtom(goalEditorAtomFamily(sessionId))
  // One scoped controller supplies persisted display; raw windows never contain optimistic/live rows.
  const historySession = useAtomValue(agentSessionsAtom).find(item => item.id === sessionId)
  const historyFallbackWorkspace = useAtomValue(currentAgentWorkspaceIdAtom)
  const historyWorkspace = historySession ? historySession.workspaceId ?? null : historyFallbackWorkspace ?? null
  const payloadHistory = useAgentPayloadHistory(sessionId, historyWorkspace)
  const persistedSDKMessages = payloadHistory.messages
  const historyHasMore = payloadHistory.entry?.kind === 'core'
    ? payloadHistory.entry.window?.hasMore ?? false
    : payloadHistory.entry?.history?.cursor.hasMore ?? false
  const historyLoading = payloadHistory.loadingEarlier
  const handleLoadEarlierHistory = React.useCallback(() => { void payloadHistory.controller.loadEarlier() }, [payloadHistory.controller])
  const setStreamingStates = useSetAtom(agentStreamingStatesAtom)
  const requestFollow = useSetAtom(requestConversationFollowAtom)
  // 按 sessionId 切片订阅：仅本 session 的 streaming state 变化才让 AgentView 重渲染。
  // 流式期间其他 session 的高频更新（每 token 一次）通过 base map atom 传播但派生
  // atom 输出引用未变，订阅者跳过通知。
  const streamState = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const observedActivities = useAtomValue(agentObservedActivityAtom)
  const observedActivity = observedActivities.get(sessionId)
  const ownerStreaming = streamState?.running ?? false
  const streaming = ownerStreaming || (observedActivity === 'active' && !streamState?.backgroundWaiting)
  const setPersistedGraph = useSetAtom(persistedGraphAtomFamily(sessionId))
  // 软空闲态：本轮主体已结束、UI 可输入，但 SDK 通道仍开着等后台任务唤醒。
  // 此时服务端 activeSessions 仍保留，新消息须走注入通道而非新建 run。
  const backgroundWaiting = streamState?.backgroundWaiting ?? false

  // 流式结束后从 JSONL 加载持久化 Graph，确保 ProjectGraphPanel 有数据可展示
  const prevStreamingRef = React.useRef(ownerStreaming)
  React.useEffect(() => {
    const wasStreaming = prevStreamingRef.current
    prevStreamingRef.current = ownerStreaming
    // 仅在 streaming: true → false 时触发一次加载
    if (wasStreaming && !ownerStreaming && sessionId) {
      const api = window.electronAPI as { getGraph?: (id: string) => Promise<import('@profer/project-core').TaskGraph> }
      api.getGraph?.(sessionId)
        .then((g) => { if (g && Object.keys(g.nodes).length > 0) setPersistedGraph(g) })
        .catch(() => {})
    }
  }, [ownerStreaming, sessionId, setPersistedGraph])
  const stoppedByUserSessions = useAtomValue(stoppedByUserSessionsAtom)
  const sendWithCmdEnter = useAtomValue(sendWithCmdEnterAtom)
  const setSendWithCmdEnter = useSetAtom(sendWithCmdEnterAtom)
  /** 发送按钮浮层里的拨码开关：与设置页走同一条写入路径，切换后全应用同步 */
  const handleToggleSendWithCmdEnter = React.useCallback((next: boolean): void => {
    setSendWithCmdEnter(next)
    window.electronAPI.updateSettings({ sendWithCmdEnter: next })
      .then((settings) => setSendWithCmdEnter(settings.sendWithCmdEnter ?? next))
      .catch((error) => {
        setSendWithCmdEnter(!next)
        toast.error('发送快捷键保存失败', { description: error instanceof Error ? error.message : String(error) })
      })
  }, [setSendWithCmdEnter])
  const longTextPasteAsAttachmentEnabled = useAtomValue(longTextPasteAsAttachmentEnabledAtom)
  const stoppedByUser = stoppedByUserSessions.has(sessionId)
  const liveMessages = useAtomValue(liveMessagesAtomFamily(sessionId))
  const setLiveMessagesMap = useSetAtom(liveMessagesMapAtom)
  const stopInFlightRef = React.useRef(false)
  // Per-session 渠道/模型配置：已加载 metadata 是持久化真源，短暂 local Map 仅在加载前回退。
  const sessionChannelMap = useAtomValue(agentSessionChannelMapAtom)
  const sessionModelMap = useAtomValue(agentSessionModelMapAtom)
  const setSessionChannelMap = useSetAtom(agentSessionChannelMapAtom)
  const setSessionModelMap = useSetAtom(agentSessionModelMapAtom)
  const [defaultChannelId, setDefaultChannelId] = useAtom(agentChannelIdAtom)
  const [defaultModelId, setDefaultModelId] = useAtom(agentModelIdAtom)
  const agentChannelIds = useAtomValue(agentChannelIdsAtom)
  const setAgentChannelIds = useSetAtom(agentChannelIdsAtom)
  const [agentThinking, setAgentThinking] = useAtom(agentThinkingAtom)
  const [thinkingExpanded, setThinkingExpanded] = useAtom(thinkingExpandedAtom)
  const globalEffort = useAtomValue(agentEffortAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const globalWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const coreTarget = useAtomValue(coreTargetsAtom)
  // 临时选项仅绑定当前窗口的会话与 Core 代次，旧请求失败不能恢复到新会话。
  const turnResourcesAtom = React.useMemo(() => atom<TurnResourcePolicy>({}), [sessionId, coreTarget.currentId, coreTarget.generation])
  const [turnResources, setTurnResources] = useAtom(turnResourcesAtom)
  const sentWorkAtom = React.useMemo(() => atom<SentWorkScope | null>(null), [turnResourcesAtom])
  const sentWork = useAtomValue(sentWorkAtom)
  const restrictions = describeTurnResources(turnResources)
  const resourceSummary = restrictions && `下次直发${restrictions}`
  const isRemoteCore = coreTarget.currentId !== 'local'
  const sessions = useAtomValue(agentSessionsAtom)
  const runningDelegationCount = React.useMemo(
    () => countRunningDelegations(sessions, sessionId, observedActivities),
    [sessions, sessionId, observedActivities],
  )
  // 委派子会话自身的运行态：实时流优先，持久化委派状态兜底。
  // 子会话页常在运行中途才打开，过程区又默认折叠，只靠流式计时行很容易看不出在跑。
  // 缺实时起点时用最近一条人类输入（委派 prompt / 续跑指令）作为本轮起点。
  const delegationFallbackStartedAt = React.useMemo(() => {
    const messages = [...persistedSDKMessages, ...(liveMessages ?? [])]
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!message || message.type !== 'user') continue
      if (!isUserInputMessage(message as SDKUserMessage)) continue
      const createdAt = (message as { _createdAt?: unknown })._createdAt
      if (typeof createdAt === 'number') return createdAt
    }
    return undefined
  }, [persistedSDKMessages, liveMessages])
  const delegationRuntimeDisplay = React.useMemo(() => {
    const meta = sessions.find((session) => session.id === sessionId)
    if (!meta) return null
    return resolveDelegationRuntimeDisplay({
      parentSessionId: meta.parentSessionId,
      sourceSessionId: meta.sourceSessionId,
      sourceDelegationId: meta.sourceDelegationId,
      delegationStatus: meta.delegationStatus,
      observed: observedActivity,
      liveRunning: streamState?.running === true,
      liveStartedAt: streamState?.startedAt,
      fallbackStartedAt: delegationFallbackStartedAt,
      sessionUpdatedAt: meta.updatedAt,
      now: Date.now(),
    })
  }, [sessions, sessionId, observedActivity, streamState?.running, streamState?.startedAt, delegationFallbackStartedAt])
  /**
   * 对话区使用的运行态：实时流优先，持久化委派状态兜底。
   *
   * 子会话页可能完全没有实时流（打开时机 / 跨窗口绑定 / 事件缺失），此时只按
   * `streamState.running` 判断会让过程区永远折叠、连“运行中”都看不出来。
   * 这里只驱动对话区渲染，不改发送/停止等其它以实时流为准的门禁。
   */
  const conversationRunState = React.useMemo(
    () => resolveDelegationConversationRunState({
      liveRunning: streamState?.running === true,
      liveStartedAt: streamState?.startedAt,
      // An observed active bit supplies neither a live assistant body nor a run timestamp.
      delegation: observedActivity ? undefined : delegationRuntimeDisplay,
    }),
    [streamState?.running, streamState?.startedAt, observedActivity, delegationRuntimeDisplay],
  )
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setDraftSessionIds = useSetAtom(draftSessionIdsAtom)
  const agentPresetsMap = useAtomValue(agentPresetsAtom)
  const loadedPresetCaches = useAtomValue(agentPresetsLoadedAtom)
  const setAgentPresets = useSetAtom(agentPresetsAtom)
  const setLoadedPresetCaches = useSetAtom(agentPresetsLoadedAtom)
  const revealRendererDraft = React.useCallback(() => {
    setDraftSessionIds((previous: Set<string>) => {
      if (!previous.has(sessionId)) return previous
      const next = new Set(previous)
      next.delete(sessionId)
      return next
    })
  }, [sessionId, setDraftSessionIds])
  const sessionMeta = React.useMemo(
    () => sessions.find((s) => s.id === sessionId),
    [sessions, sessionId],
  )
  // 全局快捷键归属：顶栏激活 Tab 即本会话时才响应（组合分屏时两个 AgentView 同屏挂载，
  // 由 activeTabId 仲裁，不再需要旧侧面板 embedded 互斥）。
  const activeTabId = useAtomValue(activeTabIdAtom)
  const ownsGlobalShortcuts = activeTabId === sessionId
  const hasSessionMeta = Boolean(sessionMeta)
  const sessionMetaChannelId = sessionMeta?.channelId
  const sessionMetaModelId = sessionMeta?.modelId
  const agentChannelId = sessionMeta ? sessionMetaChannelId ?? null : sessionChannelMap.get(sessionId) ?? defaultChannelId
  const agentModelId = sessionMeta ? sessionMetaModelId ?? null : sessionModelMap.get(sessionId) ?? defaultModelId
  // 从会话元数据派生 workspaceId：会话数据已加载时以自身为准，未加载时回退全局 atom
  const currentWorkspaceId = sessionMeta ? sessionMeta.workspaceId ?? null : globalWorkspaceId
  const [pendingPrompt, setPendingPrompt] = useAtom(agentPendingPromptAtom)
  const [pendingFiles, setPendingFiles] = useAtom(agentPendingFilesAtomFamily(sessionId))
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const localChannels = useAtomValue(channelsAtom)
  const remoteChannels = useAtomValue(coreChannelsAtom)
  const setRemoteChannels = useSetAtom(coreChannelsAtom)
  const usesCoreCatalog = isRemoteCore
  const supportsRewindReceipts = coreTarget.targets.find(item => item.id === coreTarget.currentId)?.capabilities?.includes('agent.rewind.recovery.v1') ?? false
  const catalogStatus = coreTarget.targets.find(target => target.id === coreTarget.currentId)?.status
  const coreSnapshotLoaded = useAtomValue(coreTargetsLoadedAtom)
  const catalogTransient = isRemoteCore && coreTargetTransient(catalogStatus)
  const catalogRevision = useAtomValue(coreCatalogRevisionAtom)
  const globalChannels = usesCoreCatalog ? remoteChannels : localChannels
  // 非本机内核的渠道归属所属 Core，桌面没有“已启用渠道”清单；
  // 若继续套用桌面 agentChannelIds，新配置的渠道/模型要切一次模式才会出现。
  const effectiveAgentChannelIds = React.useMemo(
    () => usesCoreCatalog ? globalChannels.map(channel => channel.id) : agentChannelIds,
    [usesCoreCatalog, globalChannels, agentChannelIds],
  )
  const localChannelsLoaded = useAtomValue(channelsLoadedAtom)
  const channelsLoadError = useAtomValue(channelsLoadErrorAtom)
  const remoteChannelsLoaded = useAtomValue(coreChannelsLoadedAtom)
  const setRemoteChannelsLoaded = useSetAtom(coreChannelsLoadedAtom)
  const channelsLoaded = usesCoreCatalog
    ? remoteChannelsLoaded?.targetId === coreTarget.currentId && remoteChannelsLoaded.generation === coreTarget.generation
    : localChannelsLoaded
  React.useEffect(() => {
    let active = true
    const targetId = coreTarget.currentId
    const generation = coreTarget.generation
    if (!usesCoreCatalog) return
    setRemoteChannels([])
    setRemoteChannelsLoaded(null)
    const isCurrentTarget = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return active && current.currentId === targetId && current.generation === generation
    }
    void window.electronAPI.listCoreChannels().then((items) => {
      if (!isCurrentTarget()) return
      setRemoteChannels(items.map((item) => ({ ...item, apiKey: '', baseUrl: item.baseUrl ?? '', models: item.models ?? [], enabled: item.enabled !== false, createdAt: 0, updatedAt: 0 } as Channel)))
      setRemoteChannelsLoaded({ targetId, generation })
    }).catch((error) => { if (isCurrentTarget()) { console.error('[Core] 读取模型目录失败:', error); setRemoteChannels([]) } })
    return () => { active = false }
  }, [coreTarget.currentId, coreTarget.generation, catalogStatus, catalogRevision, usesCoreCatalog, setRemoteChannels, setRemoteChannelsLoaded, store])
  const capabilitiesVersion = useAtomValue(workspaceCapabilitiesVersionAtom)

  // 加载工作区预设；未加载或失败时保持发送门禁关闭。
  // 订阅能力版本号：技能页增删改/导入预设后立即重拉，对齐 Skills 刷新机制。
  React.useEffect(() => {
    let active = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let failedAttempts = 0
    const target = coreTarget
    const isCurrent = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return active && current.currentId === target.currentId && current.generation === target.generation
    }
    const slug = workspaces.find((w) => w.id === currentWorkspaceId)?.slug
    const cacheKey = coreScopedPresetCacheKey(slug, target)
    setLoadedPresetCaches(previous => { const next = new Set(previous); next.delete(cacheKey); return next })
    // 本机 loopback 可能在瞬时 socket 压力下短暂不可达；失败后按退避自动重拉，
    // 不能让一次瞬时错误把发送门禁永久留在“未选择预设”。
    const load = (): void => {
      void listComposerPresets(slug)
        .then((list) => {
          if (!isCurrent()) return
          failedAttempts = 0
          setAgentPresets((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, list)
            return next
          })
          setLoadedPresetCaches((prev) => new Set(prev).add(cacheKey))
        })
        .catch((error) => {
          if (!isCurrent()) return
          setLoadedPresetCaches(previous => { const next = new Set(previous); next.delete(cacheKey); return next })
          if (failedAttempts >= 5) {
            console.error('[Agent] 加载预设列表失败:', error)
            return
          }
          const delay = Math.min(1000 * 2 ** failedAttempts, 10_000)
          failedAttempts += 1
          retryTimer = setTimeout(load, delay)
        })
    }
    load()
    return () => { active = false; if (retryTimer) clearTimeout(retryTimer) }
  }, [setAgentPresets, setLoadedPresetCaches, workspaces, currentWorkspaceId, capabilitiesVersion, coreTarget.currentId, coreTarget.generation, store])
  // 保持 channelId 稳定：初始化前使用上次有效值，避免工具栏抖动
  const stableChannelIdRef = React.useRef(agentChannelId)
  if (agentChannelId) stableChannelIdRef.current = agentChannelId
  const stableChannelId = resolvePlanQuotaChannelId(agentChannelId, stableChannelIdRef.current)
  // 仅官方支持查询的订阅渠道才允许 ContextUsageBadge 发起额度请求。
  // 额度查询目前只有桌面本机渠道可用；非本机内核的渠道凭据在 Core 里，
  // 桌面查不到，直接不发起，避免一直转圈失败（真实支持需要 Core 提供额度接口）。
  const planQuotaChannelId = !usesCoreCatalog && globalChannels.some(
    (channel) => channel.id === stableChannelId && supportsChannelPlanQuota(channel),
  ) ? stableChannelId : undefined

  // 已有会话以其 metadata 初始化 local Map；metadata 尚未加载时才允许回退全局默认。
  // setter 内的 `prev.has(sessionId)` 守卫避免写入 → atom 引用变化 → effect 自循环（React #185）。
  const [agentRuntime, setAgentRuntime] = useAtom(agentRuntimeAtom)
  const [runtimeSwitchInFlight, setRuntimeSwitchInFlight] = React.useState(false)
  // state 渲染前的连续点击也必须串行化，不能仅依赖 disabled 的下一帧更新。
  const runtimeSwitchInFlightRef = React.useRef(false)
  // 已加载会话以 metadata 为唯一真相来源；历史缺省 runtime 按产品默认内核回退。
  const sessionAgentRuntime: AgentRuntime = sessionMeta
    ? sessionMeta.agentRuntime ?? DEFAULT_AGENT_RUNTIME
    : agentRuntime
  // 当前 Pi 模型的推理档位能力（异步桥接，供推理强度控件动态展示）。
  const [piReasoningCapability, setPiReasoningCapability] = React.useState<import('@profer/shared').ReasoningCapability | undefined>(undefined)
  // 能力查询期间不能先回退到「无 capability」分支，否则会闪一下 Claude 的强度档。
  const [reasoningCapabilityLoading, setReasoningCapabilityLoading] = React.useState(false)
  React.useEffect(() => {
    if (sessionAgentRuntime !== 'pi' || !agentModelId) {
      setPiReasoningCapability(undefined)
      setReasoningCapabilityLoading(false)
      return
    }
    const channel = globalChannels.find((c) => c.id === agentChannelId)
    if (!channel) {
      setPiReasoningCapability(undefined)
      setReasoningCapabilityLoading(false)
      return
    }
    let cancelled = false
    setReasoningCapabilityLoading(true)
    getComposerReasoningCapability(channel.provider, agentModelId, channel.baseUrl)
      .then((capability) => { if (!cancelled) setPiReasoningCapability(capability) })
      .catch(() => { if (!cancelled) setPiReasoningCapability(undefined) })
      .finally(() => { if (!cancelled) setReasoningCapabilityLoading(false) })
    return () => { cancelled = true }
  }, [sessionAgentRuntime, agentModelId, agentChannelId, globalChannels])
  React.useEffect(() => {
    if (!sessionId) return
    const initialChannelId = sessionMetaChannelId ?? (!hasSessionMeta ? defaultChannelId : undefined)
    const initialModelId = sessionMetaModelId ?? (!hasSessionMeta ? defaultModelId : undefined)
    if (initialChannelId) {
      setSessionChannelMap((prev) => {
        if (prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.set(sessionId, initialChannelId)
        return map
      })
    }
    if (initialModelId) {
      setSessionModelMap((prev) => {
        if (prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.set(sessionId, initialModelId)
        return map
      })
    }
  }, [sessionId, sessionMetaChannelId, sessionMetaModelId, hasSessionMeta, defaultChannelId, defaultModelId, setSessionChannelMap, setSessionModelMap])

  const contextStatus = useSessionContextUsage(sessionId, streamState)
  const setAgentStreamErrors = useSetAtom(agentStreamErrorsAtom)
  const streamErrors = useAtomValue(agentStreamErrorsAtom)
  const agentError = streamErrors.get(sessionId) ?? null
  const planModeSessions = useAtomValue(agentPlanModeSessionsAtom)
  const isPlanMode = planModeSessions.has(sessionId)
  // 划词组件（历史消息 / 浏览器列 / 可视化）把引用投到这里，由本组件落进编辑器
  const pendingQuoteInserts = useAtomValue(pendingQuoteInsertMapAtom).get(sessionId)
  const setPendingQuoteInsertMap = useSetAtom(pendingQuoteInsertMapAtom)
  // 运行中追加消息队列（前端托管，轮结束后按条件 auto-drain）
  const [queuedMessages, setQueuedMessages] = useAtom(agentMessageQueueAtomFamily(sessionId))
  const setQueuePausedMap = useSetAtom(agentQueuePausedMapAtom)
  const queuePaused = useAtomValue(agentQueuePausedMapAtom).get(sessionId) ?? false
  /** 停止后暂停 / 用户显式发送时恢复；只影响自动发送，不动队列内容 */
  const setQueuePaused = React.useCallback((paused: boolean): void => {
    setQueuePausedMap((prev) => {
      if ((prev.get(sessionId) ?? false) === paused) return prev
      const map = new Map(prev)
      map.set(sessionId, paused)
      return map
    })
  }, [sessionId, setQueuePausedMap])
  const queueSendInFlightRef = React.useRef(false)
  const queueStopEpochRef = React.useRef(0)
  const lastQueueFailureAtRef = React.useRef(0)
  const [queueRetryTick, setQueueRetryTick] = React.useState(0)
  const openPreview = useOpenPreview()
  const richTextInputRef = React.useRef<RichTextInputHandle>(null)

  // 把待插入的引用落进正文：编辑器是引用的唯一真源，落进去就从队列里删掉请求
  React.useEffect(() => {
    if (!pendingQuoteInserts || pendingQuoteInserts.length === 0) return
    const editor = richTextInputRef.current
    if (!editor) return
    for (const quote of pendingQuoteInserts) editor.insertQuoteReference(quote)
    setPendingQuoteInsertMap((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })
  }, [pendingQuoteInserts, sessionId, setPendingQuoteInsertMap])


  // 会话加载/重启恢复：meta 中仍有未消费的中断（lastInterruptReason 非 completed）且 atom 无值时，从 meta 填充。
  // 发送时仍会消费该状态并注入上下文，但不在输入区显示中断 Chip。
  React.useEffect(() => {
    const reason = sessionMeta?.lastInterruptReason
    if (reason && reason !== 'completed') {
      const existing = store.get(agentInterruptionMapAtom).get(sessionId)
      if (!existing) {
        store.set(agentInterruptionMapAtom, (prev) => {
          const map = new Map(prev)
          if (!map.has(sessionId)) {
            map.set(sessionId, {
              reason,
              label: sessionMeta.lastInterruptLabel ?? '任务中断',
              at: sessionMeta.lastInterruptAt ?? Date.now(),
            })
          }
          return map
        })
      }
    }
  }, [sessionMeta?.lastInterruptReason, sessionMeta?.lastInterruptLabel, sessionId, store])

  const suggestionsMap = useAtomValue(agentPromptSuggestionsAtom)
  const suggestion = suggestionsMap.get(sessionId) ?? null
  const setPromptSuggestions = useSetAtom(agentPromptSuggestionsAtom)
  const turnSuggestionsMap = useAtomValue(agentTurnSuggestionsAtom)
  const turnSuggestion = turnSuggestionsMap.get(sessionId) ?? null
  const setTurnSuggestions = useSetAtom(agentTurnSuggestionsAtom)
  const clearTurnSuggestion = React.useCallback(() => {
    setTurnSuggestions((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })
    void window.electronAPI.clearTurnSuggestion(sessionId).catch(() => { /* 清理失败不影响 UI */ })
  }, [sessionId, setTurnSuggestions])
  // 重启/重新打开会话后，从桌面持久化文件恢复最近一次建议。
  React.useEffect(() => {
    if (isPlanMode) return
    let cancelled = false
    void window.electronAPI.getTurnSuggestion(sessionId).then((persisted) => {
      if (cancelled || !persisted) return
      setTurnSuggestions((prev) => {
        if (prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.set(sessionId, persisted)
        return map
      })
    }).catch(() => { /* 恢复失败按无建议处理 */ })
    return () => { cancelled = true }
  }, [sessionId, setTurnSuggestions, isPlanMode])
  // 新一轮开始时旧建议立即作废；初次挂载时即使 streaming 还是恢复态，也不能清掉刚恢复的持久化建议。
  const wasStreamingRef = React.useRef(streaming)
  React.useEffect(() => {
    if (streaming && !wasStreamingRef.current) clearTurnSuggestion()
    wasStreamingRef.current = streaming
  }, [streaming, clearTurnSuggestion])
  const openSession = useOpenSession()
  const setAttachedDirsMap = useSetAtom(agentAttachedDirectoriesMapAtom)
  const attachedDirsMap = useAtomValue(agentAttachedDirectoriesMapAtom)
  const attachedDirs = isRemoteCore ? EMPTY_ATTACHED_PATHS : (attachedDirsMap.get(sessionId) ?? EMPTY_ATTACHED_PATHS)
  const setAttachedFilesMap = useSetAtom(agentAttachedFilesMapAtom)
  const attachedFilesMap = useAtomValue(agentAttachedFilesMapAtom)
  const attachedFiles = isRemoteCore ? EMPTY_ATTACHED_PATHS : (attachedFilesMap.get(sessionId) ?? EMPTY_ATTACHED_PATHS)
  const wsAttachedDirsMap = useAtomValue(workspaceAttachedDirectoriesMapAtom)
  const wsAttachedDirs = isRemoteCore || !currentWorkspaceId ? EMPTY_ATTACHED_PATHS : (wsAttachedDirsMap.get(currentWorkspaceId) ?? EMPTY_ATTACHED_PATHS)
  const setWsAttachedFilesMap = useSetAtom(workspaceAttachedFilesMapAtom)
  const wsAttachedFilesMap = useAtomValue(workspaceAttachedFilesMapAtom)
  const wsAttachedFiles = isRemoteCore || !currentWorkspaceId ? EMPTY_ATTACHED_PATHS : (wsAttachedFilesMap.get(currentWorkspaceId) ?? EMPTY_ATTACHED_PATHS)

  // 草稿正文延迟同步到全局 Map；输入区只保留一个空/非空标记供按钮即时响应。
  const inputContent = useAtomValue(agentSessionDraftAtomFamily(sessionId))
  const [hasInputDraft, setHasInputDraft] = React.useState(() => inputContent.trim().length > 0)
  const setDraftsMap = useSetAtom(agentSessionDraftsAtom)
  const setInputContent = React.useCallback((value: string) => {
    setHasInputDraft(value.trim().length > 0)
    setDraftsMap((prev) => {
      const map = new Map(prev)
      if (value.trim() === '') {
        map.delete(sessionId)
      } else {
        map.set(sessionId, value)
      }
      return map
    })
  }, [sessionId, setDraftsMap])
  const inputHtmlContent = useAtomValue(agentSessionDraftHtmlAtomFamily(sessionId))
  // 原文标记 = 草稿里的引用 + 历史消息里已发出的引用（后者从消息文本反解，无需额外存储）
  const persistedUserTexts = React.useMemo(
    () => persistedSDKMessages
      .map((message) => getUserTextFromSDKMessage(message))
      .filter((text): text is string => Boolean(text)),
    [persistedSDKMessages],
  )
  const persistedQuoteSelections = React.useMemo(
    () => collectQuotedSelectionsFromTexts(persistedUserTexts),
    [persistedUserTexts],
  )
  const getVisibleQuoteSelections = React.useCallback((): QuotedSelection[] => {
    const draft = richTextInputRef.current?.getQuoteSelections() ?? []
    const keyOf = (quote: QuotedSelection): string => `${quote.messageId ?? ''}\u0000${quote.text}\u0000${quote.ref ?? ''}`
    const draftKeys = new Set(draft.map(keyOf))
    return [...draft, ...persistedQuoteSelections.filter((quote) => !draftKeys.has(keyOf(quote)))]
  }, [persistedQuoteSelections])
  // 读取最新引用，但只用引用内容/来源/编号驱动标记；普通草稿长度变化不触碰历史 DOM。
  const quoteMarkerVersion = getQuoteSourceSignature(getVisibleQuoteSelections())
  useQuoteSourceHighlight(sessionId, quoteMarkerVersion, getVisibleQuoteSelections)
  // 原文批注栏（竖条 + 编号）由该组件自己管理 DOM，避免滚动时走 React 重渲染
  const setDraftHtmlMap = useSetAtom(agentSessionDraftHtmlAtom)
  /** 当前处于「修改重发」原地编辑态的用户消息 uuid（同一时刻只允许一条）。 */
  const [editingUserMessageUuid, setEditingUserMessageUuid] = React.useState<string | null>(null)
  const setInputHtmlContent = React.useCallback((html: string) => {
    setDraftHtmlMap((prev) => {
      const map = new Map(prev)
      if (!html || html === '<p></p>') {
        map.delete(sessionId)
      } else {
        map.set(sessionId, html)
      }
      return map
    })
  }, [sessionId, setDraftHtmlMap])
  /**
   * 清空输入区：显式命令编辑器清空，不能只把受控 value 置空。
   *
   * 草稿同步有 180ms 防抖：卡顿或 IME 组合输入时，发送那一刻外层 value 可能
   * 还没上浮（仍是空串），发送后再次写入空值不产生变化，RichTextInput 的
   * value 同步 effect 不会执行——文字会残留在编辑器里，而按钮状态已被置为
   * 无草稿，于是发送按钮禁用，直到下一次按键触发 onUpdate 才恢复。
   */
  const clearComposer = React.useCallback((): void => {
    setInputContent('')
    setInputHtmlContent('')
    richTextInputRef.current?.clear()
  }, [setInputContent, setInputHtmlContent])
  const sessionPathMap = useAtomValue(agentSessionPathMapAtom)
  const setSessionPathMap = useSetAtom(agentSessionPathMapAtom)
  const sessionPath = isRemoteCore ? null : (sessionPathMap.get(sessionId) ?? null)
  const [workspaceFilesPathState, setWorkspaceFilesPath] = React.useState<string | null>(null)
  const workspaceFilesPath = isRemoteCore ? null : workspaceFilesPathState
  const [isDragOver, setIsDragOver] = React.useState(false)
  const [errorCopied, setErrorCopied] = React.useState(false)


  // pendingFiles ref（供 addFilesAsAttachments 读取最新列表，避免闭包旧值）
  const pendingFilesRef = React.useRef(pendingFiles)
  React.useEffect(() => {
    pendingFilesRef.current = pendingFiles
  }, [pendingFiles])

  // 渠道已选但模型未选时，自动选择第一个可用模型

  // 检查当前 Agent runtime 是否存在协议兼容的可用模型。
  const hasAvailableModel = React.useMemo(
    () => agentChannelId && agentModelId
      ? isAgentModelSelectionValid(globalChannels, sessionAgentRuntime, effectiveAgentChannelIds, { channelId: agentChannelId, modelId: agentModelId })
      : false,
    [globalChannels, effectiveAgentChannelIds, sessionAgentRuntime, agentChannelId, agentModelId],
  )
  // 渠道目录未加载时不做绑定诊断，避免把「还没读到」误报成「渠道已删除」。
  const bindingState = React.useMemo<AgentBindingState | null>(
    () => channelsLoaded
      ? resolveAgentBindingState(globalChannels, sessionAgentRuntime, agentChannelIds, {
          channelId: agentChannelId,
          modelId: agentModelId,
        })
      : null,
    [channelsLoaded, globalChannels, agentChannelIds, sessionAgentRuntime, agentChannelId, agentModelId],
  )
  // 与工具栏模型选择器的过滤口径保持一致：判定「选择器里是否有可选模型」不能比它更宽松。
  const repairCandidateChannels = React.useMemo(
    () => sessionAgentRuntime === 'pi' || agentChannelIds.length === 0
      ? globalChannels
      : globalChannels.filter((channel) => agentChannelIds.includes(channel.id)),
    [globalChannels, sessionAgentRuntime, agentChannelIds],
  )
  // 选择器里至少得有一个本内核可选的模型，否则引导用户去设置页。
  const canRepairBinding = React.useMemo(
    () => bindingState !== null && bindingState !== 'ok' && bindingState !== 'unbound'
      && resolveAgentModelSelection(repairCandidateChannels, sessionAgentRuntime, agentChannelIds, null) !== null,
    [bindingState, repairCandidateChannels, sessionAgentRuntime, agentChannelIds],
  )
  const unboundModelHint = '请在设置中选择 Agent 渠道'
  // 目录变化只影响可用性；历史空绑定也由用户明确选择模型后持久化。
  // 默认模型在启动 initializer 中解析，不通过历史会话反向改写默认或 metadata。

  // 切换 Core 后丢弃旧目标的路径响应，禁止迟到结果回填本机目录。
  React.useEffect(() => {
    let cancelled = false
    const isCurrent = () => !cancelled && store.get(coreTargetsAtom).generation === coreTarget.generation
      && store.get(coreTargetsAtom).currentId === coreTarget.currentId
    const updatePath = (path: string | null) => {
      if (!isCurrent()) return
      setSessionPathMap(previous => {
        const next = new Map(previous)
        if (path) next.set(sessionId, path)
        else next.delete(sessionId)
        return next
      })
    }
    updatePath(null)
    if (!isRemoteCore && currentWorkspaceId) {
      void window.electronAPI.getAgentSessionPath(currentWorkspaceId, sessionId)
        .then(updatePath).catch(() => updatePath(null))
    }
    return () => { cancelled = true }
  }, [sessionId, currentWorkspaceId, setSessionPathMap, isRemoteCore, coreTarget.currentId, coreTarget.generation, store])

  // 获取工作区共享文件目录路径（@ 引用时需要搜索）
  const workspaceSlug = workspaces.find((w) => w.id === currentWorkspaceId)?.slug ?? null
  // 预设有效性由工作区预设 API 返回；优先按稳定作用域引用匹配，旧会话才回退裸 ID。
  const sessionPresetId = sessionMeta?.presetId
  const sessionPresetReference = sessionMeta?.presetReference
  const presetCacheKey = coreScopedPresetCacheKey(workspaceSlug ?? undefined, coreTarget)
  const coreConnectionLost = coreSnapshotLoaded && ownsCoreResources(coreTarget) && !catalogTransient && catalogStatus !== 'connected'
  const workspacePresetList = agentPresetsMap.get(presetCacheKey) ?? []
  const presetsLoaded = loadedPresetCaches.has(presetCacheKey)
  const sessionBoundPreset = React.useMemo(
    () => resolveSelectableSessionPreset(workspacePresetList, sessionPresetId, sessionPresetReference, workspaceSlug ?? undefined),
    [workspacePresetList, sessionPresetId, sessionPresetReference, workspaceSlug],
  )
  // 仅真正未绑定的旧桌面数据允许自愈；显式 unknown/过期不可自动改派其他岗位。
  React.useEffect(() => {
    if (!coreSnapshotLoaded || catalogTransient || ownsCoreResources(coreTarget) || !sessionMeta || !presetsLoaded || !isLegacyUnsetPreset(sessionPresetId, sessionPresetReference)) return
    const fallback = sessionBoundPreset ?? selectableAgentPresets(workspacePresetList)[0]
    if (!fallback) return
    let active = true
    const target = coreTarget
    const isCurrent = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return active && current.currentId === target.currentId && current.generation === target.generation
    }
    const reference = referenceForSelectablePreset(fallback, workspaceSlug ?? undefined)
    void rebindComposerPreset(sessionId, reference, sessionMeta.revision)
      .then((updated) => {
        if (isCurrent() && updated.id === sessionId) applyAuthoritativeSessionPermission(store, updated)
      })
      .catch((error) => {
        if (!isCurrent()) return
        console.error('[Agent] 自动匹配预设失败:', error)
        toast.error('自动匹配预设失败', { description: error instanceof Error ? error.message : '请选择预设后重试' })
      })
    return () => { active = false }
  }, [coreTarget, presetsLoaded, sessionId, sessionMeta, sessionPresetId, sessionPresetReference, sessionBoundPreset, store, workspacePresetList, workspaceSlug])
  // 会话绑定的当前预设（与 PresetSelector 同源解析）：决定默认权限 / 岗位能力。
  // 切换预设后 sessionPresetReference 更新即触发重算，权限图标随岗位立即联动。
  const permissionModeMap = useAtomValue(agentPermissionModeMapAtom)
  const defaultPermissionMode = useAtomValue(agentDefaultPermissionModeAtom)
  const persistedPermissionMode = useAtomValue(sessionPersistedPermissionModeAtom(sessionId))
  // 权限模式由会话显式选择决定。预设权限仍作为未显式选择时的默认值，
  // 但不能在这里再次把用户已选择的 plan/bypassPermissions 压回旧模式，否则
  // 工具栏图标与输入框计划态会分叉。
  const permissionMode = resolveSessionPermissionMode(
    sessionBoundPreset?.permissionMode ?? defaultPermissionMode, persistedPermissionMode, permissionModeMap.get(sessionId),
  )
  const isPermissionPlanMode = permissionMode === 'plan'
  const [presetMenuOpen, setPresetMenuOpen] = React.useState(false)
  const openWorkspacePresets = React.useCallback(() => {
    if (standalone) {
      toast.info('请在主窗口打开 Agent 技能页')
      return
    }
    setActiveView('agent-skills')
    // AgentSkillsView 的预设 tab 是现有页面内部状态；等页面挂载后复用其既有 tab 按钮完成定位。
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('[data-agent-skill-tab="presets"]')?.click()
      })
    })
  }, [setActiveView, standalone])
  const openPresetMenu = React.useCallback(() => setPresetMenuOpen(true), [])
  React.useEffect(() => {
    let cancelled = false
    const isCurrent = () => !cancelled && store.get(coreTargetsAtom).generation === coreTarget.generation
      && store.get(coreTargetsAtom).currentId === coreTarget.currentId
    setWorkspaceFilesPath(null)
    if (!isRemoteCore && workspaceSlug) {
      void window.electronAPI.getWorkspaceFilesPath(workspaceSlug)
        .then(path => { if (isCurrent()) setWorkspaceFilesPath(path) })
        .catch(() => { if (isCurrent()) setWorkspaceFilesPath(null) })
    }
    return () => { cancelled = true }
  }, [workspaceSlug, isRemoteCore, coreTarget.currentId, coreTarget.generation, store])

  // 获取工作区级附加文件（@ 引用和路径解析都需要）
  React.useEffect(() => {
    let cancelled = false
    if (isRemoteCore || !workspaceSlug || !currentWorkspaceId) return
    void window.electronAPI.getWorkspaceAttachedFiles(workspaceSlug)
      .then(files => {
        if (cancelled || store.get(coreTargetsAtom).generation !== coreTarget.generation
          || store.get(coreTargetsAtom).currentId !== coreTarget.currentId) return
        setWsAttachedFilesMap(previous => new Map(previous).set(currentWorkspaceId, files))
      }).catch(error => { if (!cancelled) console.error(error) })
    return () => { cancelled = true }
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedFilesMap, isRemoteCore, coreTarget.currentId, coreTarget.generation, store])

  // 工作区级目录（workspace shared files + 工作区级附加目录），@ 引用标记为工作区文件
  const workspaceDirs = React.useMemo(() => {
    const dirs: string[] = []
    if (isRemoteCore) return dirs
    if (workspaceFilesPath) dirs.push(workspaceFilesPath)
    for (const d of wsAttachedDirs) {
      if (!dirs.includes(d)) dirs.push(d)
    }
    return dirs
  }, [workspaceFilesPath, wsAttachedDirs, isRemoteCore])

  const attachedFileDirectories = React.useMemo(() => {
    const dirs: string[] = []
    for (const filePath of [...attachedFiles, ...wsAttachedFiles]) {
      const parent = getFileParentPath(filePath)
      if (parent && !dirs.includes(parent)) dirs.push(parent)
    }
    return dirs
  }, [attachedFiles, wsAttachedFiles])

  const workspaceMentionPaths = React.useMemo(() => {
    const paths = [...workspaceDirs]
    for (const filePath of wsAttachedFiles) {
      if (!paths.includes(filePath)) paths.push(filePath)
    }
    return paths
  }, [workspaceDirs, wsAttachedFiles])

  const sessionMentionPaths = React.useMemo(() => {
    const paths = [...attachedDirs]
    for (const filePath of attachedFiles) {
      if (!paths.includes(filePath)) paths.push(filePath)
    }
    return paths
  }, [attachedDirs, attachedFiles])

  // 合并会话级 + 工作区级附加目录，供消息区文件路径解析使用
  const allAttachedDirs = React.useMemo(() => {
    const dirs = [...attachedDirs]
    for (const d of workspaceDirs) {
      if (d && !dirs.includes(d)) dirs.push(d)
    }
    for (const filePath of [...attachedFiles, ...wsAttachedFiles]) {
      if (filePath && !dirs.includes(filePath)) dirs.push(filePath)
      const parent = getFileParentPath(filePath)
      if (parent && !dirs.includes(parent)) dirs.push(parent)
    }
    // 将工作区根目录加入候选，使 workspace 级别的文件（如 CLAUDE.md）可被相对路径解析
    if (sessionPath) {
      const wsRoot = sessionPath.replace(/[\\/][^\\/]+$/, '')
      if (wsRoot && !dirs.includes(wsRoot)) dirs.push(wsRoot)
    }
    return dirs
  }, [attachedDirs, workspaceDirs, attachedFiles, wsAttachedFiles, sessionPath])

  // 监听消息刷新版本号
  const refreshMap = useAtomValue(agentMessageRefreshAtom)
  const refreshVersion = refreshMap.get(sessionId) ?? 0

  const appendOptimisticPersistedMessage = React.useCallback((message: SDKMessage) => {
    payloadHistory.controller.appendOptimistic(message)
  }, [payloadHistory.controller])
  const removeOptimisticPersistedMessage = React.useCallback((uuid: string) => {
    payloadHistory.controller.removeOptimistic(uuid)
  }, [payloadHistory.controller])

  // 消息是否已完成首次加载（用于 auto-send 等待）
  const messagesLoaded = payloadHistory.loaded
  const loadedTimingSession = React.useRef<string | null>(null)
  const [composerReady, setComposerReady] = React.useState(false)
  const bootstrapForTiming = useAtomValue(windowBootstrapAtom)
  React.useEffect(() => {
    if (bootstrapForTiming?.initialTab?.type === 'agent' && isTargetInteractive({
      sessionId, targetSessionId: bootstrapForTiming.initialTab.sessionId,
      loadedSessionId: loadedTimingSession.current, messagesLoaded,
      editorReady: composerReady, channelReady: Boolean(agentChannelId), modelReady: hasAvailableModel,
    })) reportWindowPhase('target-interactive')
  }, [messagesLoaded, composerReady, agentChannelId, hasAvailableModel, bootstrapForTiming, sessionId])

  React.useEffect(() => {
    loadedTimingSession.current = payloadHistory.loaded ? sessionId : null
  }, [payloadHistory.loaded, sessionId])

  // 从会话元数据初始化附加目录（仅冷启动水合，后续由 handleAttachFolder/handleDetachDirectory 实时写入）
  React.useEffect(() => {
    const meta = sessions.find((s) => s.id === sessionId)
    const dirs = meta?.attachedDirectories ?? []
    setAttachedDirsMap((prev) => {
      const existing = prev.get(sessionId)
      if (existing != null) return prev
      const map = new Map(prev)
      if (dirs.length > 0) {
        map.set(sessionId, dirs)
      }
      return map
    })
  }, [sessionId, sessions, setAttachedDirsMap])

  // 从会话元数据初始化附加文件（仅冷启动水合，后续由 attachFile/detachFile 实时写入）
  React.useEffect(() => {
    const meta = sessions.find((s) => s.id === sessionId)
    const files = meta?.attachedFiles ?? []
    setAttachedFilesMap((prev) => {
      const existing = prev.get(sessionId)
      if (existing != null) return prev
      const map = new Map(prev)
      if (files.length > 0) {
        map.set(sessionId, files)
      }
      return map
    })
  }, [sessionId, sessions, setAttachedFilesMap])

  // 自动发送 pending prompt（从快速任务窗口或设置页触发）
  // 等待 messagesLoaded 确保消息加载完成后再插入乐观消息，避免被加载结果覆盖。
  // 使用 queueMicrotask 延迟发送：避免 setState → 重渲染 → cleanup 取消 timer 的竞态。
  React.useEffect(() => {
    if (!messagesLoaded) return
    if (runtimeSwitchInFlight || runtimeSwitchInFlightRef.current) return
    if (!pendingPrompt) return
    if (pendingPrompt.sessionId !== sessionId) return
    if (!agentChannelId || !hasAvailableModel || streaming) return

    // 快照当前上下文
    const snapshot = {
      message: pendingPrompt.message,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      agentRuntime: sessionAgentRuntime,
      additionalDirectories: Array.from(new Set([...attachedDirs, ...attachedFileDirectories, ...(pendingPrompt.additionalDirectories ?? [])])),
    }
    setPendingPrompt(null)

    queueMicrotask(() => {
      // 初始化流式状态（startedAt 由渲染进程生成，传递给主进程原样回传，确保竞态保护使用同一个值）
      const streamStartedAt = Date.now()
      setStreamingStates((prev) => {
        const map = new Map(prev)
        const existing = prev.get(sessionId)
        map.set(sessionId, {
          running: true,
          content: '',
          toolActivities: [],
          model: snapshot.modelId,
          startedAt: streamStartedAt,
          contextWindow: existing?.contextWindow,
        })
        return map
      })

      // 乐观更新：SDKMessage 格式（Phase 4）
      // 必须带 uuid 并透传给主进程：主进程的 userSDKMsg 会沿用这个 uuid 并补上 _provenance，
      // 消息重载时才能在 persistedUuids 里命中、让乐观副本让位。
      // 不带 uuid 的后果是两个一模一样的气泡并存（乐观那份没有 provenance，显示为「未知作者」），
      // 直到下一次整表重载才被丢掉。
      const messageUuid = crypto.randomUUID()
      const tempUserSDKMsg = createSentUserSDKMessage(snapshot.message, messageUuid, streamStartedAt)
      requestFollow(sessionId)
      appendOptimisticPersistedMessage(tempUserSDKMsg)

      // 发送消息
      const input: AgentSendInput = {
        sessionId,
        userMessage: snapshot.message,
        uuid: messageUuid,
        channelId: snapshot.channelId,
        modelId: snapshot.modelId,
        workspaceId: snapshot.workspaceId,
        agentRuntime: snapshot.agentRuntime,
        startedAt: streamStartedAt,
        permissionModeOverride: permissionMode,
        ...(snapshot.additionalDirectories && snapshot.additionalDirectories.length > 0 && {
          additionalDirectories: snapshot.additionalDirectories,
        }),
      }
      window.electronAPI.sendAgentMessage(input).then(revealRendererDraft).catch((error) => {
        console.error('[AgentView] 自动发送配置消息失败:', error)
        setStreamingStates((prev) => {
          const current = prev.get(sessionId)
          if (!current) return prev
          const map = new Map(prev)
          map.set(sessionId, { ...current, running: false })
          return map
        })
      })
    })
  }, [runtimeSwitchInFlight, messagesLoaded, pendingPrompt, sessionId, agentChannelId, agentModelId, hasAvailableModel, currentWorkspaceId, sessionAgentRuntime, streaming, setPendingPrompt, setStreamingStates, permissionMode, attachedDirs, attachedFileDirectories, revealRendererDraft, requestFollow])
  // ===== 附件处理 =====

  /** 为文件生成唯一文件名（避免粘贴多张图片时文件名重复导致覆盖） */
  const makeUniqueFilename = React.useCallback((originalName: string, existingNames: string[]): string => {
    return makeUniqueAttachmentName(originalName, existingNames)
  }, [])

  const attachSessionFile = React.useCallback(async (filePath: string): Promise<void> => {
    const updated = await window.electronAPI.attachFile({ sessionId, filePath })
    setAttachedFilesMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, updated)
      return map
    })
  }, [sessionId, setAttachedFilesMap])

  /** 将 File 对象列表添加为待发送附件 */
  const addFilesAsAttachments = React.useCallback(async (files: File[], sourcePaths?: Map<File, string>): Promise<void> => {
    // 收集已有的 pending 文件名，用于去重
    const usedNames: string[] = pendingFilesRef.current.map((f) => f.filename)

    const pathBackedFiles: string[] = []
    const rejectedLargeFiles: string[] = []

    for (const file of files) {
      try {
        if (file.size > MAX_ATTACHMENT_SIZE) {
          const sourcePath = sourcePaths?.get(file)
          if (!sourcePath) {
            rejectedLargeFiles.push(file.name)
            continue
          }
          await attachSessionFile(sourcePath)

          const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
          const uniqueFilename = makeUniqueFilename(file.name, usedNames)
          usedNames.push(uniqueFilename)

          const pending: AgentPendingFile = {
            id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            filename: uniqueFilename,
            mediaType: file.type || 'application/octet-stream',
            size: file.size,
            previewUrl,
            sourcePath,
          }

          setPendingFiles((prev) => [...prev, pending])
          pathBackedFiles.push(uniqueFilename)
          continue
        }

        const base64 = await fileToBase64(file)
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
        const uniqueFilename = makeUniqueFilename(file.name, usedNames)
        usedNames.push(uniqueFilename)

        const pending: AgentPendingFile = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: uniqueFilename,
          mediaType: file.type || 'application/octet-stream',
          size: file.size,
          previewUrl,
        }

        if (!window.__pendingAgentFileData) {
          window.__pendingAgentFileData = new Map<string, string>()
        }
        window.__pendingAgentFileData.set(pending.id, base64)

        setPendingFiles((prev) => [...prev, pending])
      } catch (error) {
        console.error('[AgentView] 添加附件失败:', error)
      }
    }

    if (pathBackedFiles.length > 0) {
      toast.success(`已将大文件作为附加文件引用：${formatFileNames(pathBackedFiles)}`)
    }
    if (rejectedLargeFiles.length > 0) {
      toast.error(`以下文件超过 100MB 且无法取得本地路径，已跳过：${formatFileNames(rejectedLargeFiles)}`)
    }
  }, [attachSessionFile, makeUniqueFilename, setPendingFiles])
  // 附件添加路径由普通文件选择、拖放与粘贴事件直接调用。

  const addLargeDialogFilesAsReferences = React.useCallback(async (files: FileDialogLargeFile[]): Promise<void> => {
    if (files.length === 0) return
    const usedNames: string[] = pendingFilesRef.current.map((f) => f.filename)
    const added: string[] = []
    const rejected: string[] = []

    for (const file of files) {
      try {
        await attachSessionFile(file.path)
        const uniqueFilename = makeUniqueFilename(file.filename, usedNames)
        usedNames.push(uniqueFilename)

        const pending: AgentPendingFile = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: uniqueFilename,
          mediaType: file.mediaType,
          size: file.size,
          sourcePath: file.path,
        }

        setPendingFiles((prev) => [...prev, pending])
        added.push(uniqueFilename)
      } catch (error) {
        console.error('[AgentView] 附加大文件失败:', error)
        rejected.push(file.filename)
      }
    }

    if (added.length > 0) {
      toast.success(`已将大文件作为附加文件引用：${formatFileNames(added)}`)
    }
    if (rejected.length > 0) {
      toast.error(`以下文件附加失败，已跳过：${formatFileNames(rejected)}`)
    }
  }, [attachSessionFile, makeUniqueFilename, setPendingFiles])

  /** 打开文件选择对话框 */
  const handleOpenFileDialog = React.useCallback(async (): Promise<void> => {
    try {
      const result = await openComposerFileDialog()
      const largeFiles = result.largeFiles ?? []
      const skippedFiles = result.skippedFiles ?? []
      if (result.files.length === 0 && largeFiles.length === 0 && skippedFiles.length === 0) return

      const oversized: string[] = []

      for (const fileInfo of result.files) {
        if (fileInfo.size > MAX_ATTACHMENT_SIZE) {
          oversized.push(fileInfo.filename)
          continue
        }
        const previewUrl = fileInfo.mediaType.startsWith('image/')
          ? `data:${fileInfo.mediaType};base64,${fileInfo.data}`
          : undefined

        const pending: AgentPendingFile = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: fileInfo.filename,
          mediaType: fileInfo.mediaType,
          size: fileInfo.size,
          previewUrl,
        }

        if (!window.__pendingAgentFileData) {
          window.__pendingAgentFileData = new Map<string, string>()
        }
        window.__pendingAgentFileData.set(pending.id, fileInfo.data)

        setPendingFiles((prev) => [...prev, pending])
      }

      if (oversized.length > 0) {
        toast.error(`以下文件超过 100MB 且无法取得本地路径，已跳过：${formatFileNames(oversized)}`)
      }
      await addLargeDialogFilesAsReferences(largeFiles)
      if (skippedFiles.length > 0) {
        toast.warning(`以下文件无法读取，已跳过：${formatFileNames(skippedFiles.map((f) => f.filename))}`)
      }
    } catch (error) {
      console.error('[AgentView] 文件选择对话框失败:', error)
    }
  }, [addLargeDialogFilesAsReferences, setPendingFiles])

  /** 附加文件夹（不复制，仅记录路径） */
  const handleAttachFolder = React.useCallback(async (): Promise<void> => {
    try {
      const result = await openComposerFolderDialog()
      if (!result) return

      const updated = await attachComposerDirectory({
        sessionId,
        directoryPath: result.path,
      })

      setAttachedDirsMap((prev) => {
        const map = new Map(prev)
        map.set(sessionId, updated)
        return map
      })

      toast.success(`已附加目录: ${result.name}`)
    } catch (error) {
      console.error('[AgentView] 附加文件夹失败:', error)
      toast.error('附加文件夹失败')
    }
  }, [sessionId, setAttachedDirsMap])

  /** 移除待发送文件 */
  const handleRemoveFile = React.useCallback((id: string): void => {
    setPendingFiles((prev) => {
      const file = prev.find((f) => f.id === id)
      if (file?.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(file.previewUrl)
      }
      window.__pendingAgentFileData?.delete(id)
      return prev.filter((f) => f.id !== id)
    })
  }, [setPendingFiles])

  const openClipboardPreviewFile = React.useCallback((filePath: string): void => {
    const parentPath = getFileParentPath(filePath)
    openPreview(sessionId, {
      filePath,
      previewOnly: true,
      readOnly: false,
      basePaths: parentPath ? [parentPath] : undefined,
    })
  }, [sessionId, openPreview])

  /** 点击 clipboard 附件时，在当前会话的临时预览标签页中显示内容 */
  const handleClipboardPreview = React.useCallback(async (file: AgentPendingFile) => {
    if (file.sourcePath) {
      openClipboardPreviewFile(file.sourcePath)
      return
    }

    const base64 = window.__pendingAgentFileData?.get(file.id)
    if (!base64) return

    try {
      // atob 解码得到二进制字符串，需用 TextDecoder 正确还原 UTF-8 文本
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
      const text = new TextDecoder('utf-8').decode(bytes)
      const tmpPath = await window.electronAPI.writeClipboardPreview(file.filename, text)
      setPendingFiles((prev) => prev.map((item) => (
        item.id === file.id ? { ...item, sourcePath: tmpPath, isClipboardDraft: true } : item
      )))
      window.__pendingAgentFileData?.delete(file.id)
      openClipboardPreviewFile(tmpPath)
    } catch (error) {
      console.error('[AgentView] clipboard 预览写入失败:', error)
    }
  }, [openClipboardPreviewFile, setPendingFiles])

  const addClipboardTextDraft = React.useCallback(async (text: string): Promise<AgentPendingFile> => {
    const draft = createClipboardTextDraft(text, pendingFilesRef.current.map((f) => f.filename))
    const tmpPath = await window.electronAPI.writeClipboardPreview(draft.filename, text)
    const pending = createClipboardPendingFile(
      draft,
      tmpPath,
      `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    setPendingFiles((prev) => {
      const next = [...prev, pending]
      pendingFilesRef.current = next
      return next
    })
    return pending
  }, [setPendingFiles])

  /** 粘贴文件处理 */
  const handlePasteFiles = React.useCallback((files: File[]): void => {
    addFilesAsAttachments(files)
  }, [addFilesAsAttachments])

  /** 手写笔落墨：与 ChatInput 同一套自动墨迹，识别成文字后插到光标处 */
  const composerCardRef = React.useRef<HTMLDivElement | null>(null)

  const handleInkText = React.useCallback((text: string): void => {
    if (richTextInputRef.current?.insertText(text)) return
    setInputContent(inputContent.trim().length > 0 ? `${inputContent} ${text}` : text)
  }, [inputContent, setInputContent])

  /** 粘贴超长文本时转为待发送附件，避免把大段内容直接塞进输入框 */
  const handlePasteLongText = React.useCallback((text: string): void => {
    addClipboardTextDraft(text)
      .then((file) => {
        toast.success('已将超长文本转为附件', {
          description: `${file.filename}，点击附件可预览编辑。`,
        })
      })
      .catch((error) => {
        console.error('[AgentView] 超长文本转附件失败:', error)
        toast.error('超长文本转附件失败')
      })
  }, [addClipboardTextDraft])

  /** 拖放处理 */
  const handleDragOver = React.useCallback((e: React.DragEvent): void => {
    // 只接管输入框确实能消费的载荷。未知载荷（例如侧栏「当前会话」排序把手）
    // 不 preventDefault、也不点亮高亮，浏览器会显示禁止光标，
    // 避免「看起来能放、松手什么都没发生」的误导。
    if (!isSupportedInputDrop(e.dataTransfer)) {
      e.stopPropagation()
      setIsDragOver(false)
      return
    }
    e.preventDefault()
    e.stopPropagation()
    // 文件面板拖入显式声明为复制，光标提示与「插入引用」语义一致
    if (isFileReferenceDrag(e.dataTransfer)) e.dataTransfer.dropEffect = 'copy'
    setIsDragOver(true)
  }, [])

  const handleDragLeave = React.useCallback((e: React.DragEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(false)
  }, [])

  const handleDrop = React.useCallback(async (e: React.DragEvent): Promise<void> => {
    e.stopPropagation()
    setIsDragOver(false)
    // 与 dragover 同一口径：未知载荷不接管，也不误清其它拖拽的内存态
    if (!isSupportedInputDrop(e.dataTransfer)) return
    e.preventDefault()
    clearSessionReferenceDragState()

    const draggedSession = getSessionReferenceDragData(e.dataTransfer)
    if (draggedSession) {
      if (!canReferenceDraggedSession(draggedSession, sessionId)) {
        toast.warning('不能引用当前会话')
        return
      }
      richTextInputRef.current?.insertSessionMention(draggedSession)
      return
    }

    // 右侧文件面板拖入：插入 @ 文件引用胶囊，而不是当附件上传
    const draggedFileReferences = getFileReferenceDragData(e.dataTransfer)
    if (draggedFileReferences) {
      richTextInputRef.current?.insertFileMentions(
        toFileReferenceMentions(draggedFileReferences, sessionPath),
      )
      return
    }

    const droppedFiles = Array.from(e.dataTransfer.files)
    if (droppedFiles.length === 0) return

    // 通过 preload 的 webUtils.getPathForFile 获取真实路径
    const pathMap = new Map<string, File>()
    const paths: string[] = []
    for (const f of droppedFiles) {
      try {
        const p = window.electronAPI.getPathForFile(f)
        if (p) {
          paths.push(p)
          pathMap.set(p, f)
        }
      } catch { /* 无法获取路径时忽略 */ }
    }

    if (paths.length > 0) {
      try {
        // 通过主进程检测目录 vs 文件
        const { directories, files: filePaths } = await window.electronAPI.checkPathsType(paths)

        // 拖拽的文件夹直接附加
        for (const dirPath of directories) {
          try {
            const updated = await attachComposerDirectory({
              sessionId,
              directoryPath: dirPath,
            })
            setAttachedDirsMap((prev) => {
              const map = new Map(prev)
              map.set(sessionId, updated)
              return map
            })
            const dirName = getFileBaseName(dirPath)
            toast.success(`已附加目录: ${dirName}`)
          } catch (error) {
            console.error('[AgentView] 拖拽附加文件夹失败:', error)
          }
        }

        // 普通文件作为附件
        const regularFiles = filePaths.map((p) => pathMap.get(p)!).filter(Boolean)
        if (regularFiles.length > 0) {
          const fileSourcePaths = new Map<File, string>()
          for (const path of filePaths) {
            const file = pathMap.get(path)
            if (file) fileSourcePaths.set(file, path)
          }
          addFilesAsAttachments(regularFiles, fileSourcePaths)
        }
      } catch (error) {
        console.error('[AgentView] 路径检测失败，回退处理:', error)
        addFilesAsAttachments(droppedFiles)
      }
    } else {
      // 无路径信息：回退，所有项按普通文件处理
      addFilesAsAttachments(droppedFiles)
    }
  }, [sessionId, sessionPath, addFilesAsAttachments, setAttachedDirsMap])

  /** ModelSelector 选择回调：主进程 session metadata 是跨重启真源。 */
  const handleModelSelect = React.useCallback((option: ModelOption): void => {
    if (streaming || backgroundWaiting) {
      toast.info('Agent 运行中，完成后再切换模型')
      return
    }

    // Pi 可使用所有 enabled 渠道；只有 Claude 模型选择才更新其兼容渠道白名单。
    const updatedChannelIds = nextAgentChannelIdsAfterModelSelect(
      agentChannelIds,
      option.channelId,
      sessionAgentRuntime,
    )
    if (updatedChannelIds !== agentChannelIds) {
      setAgentChannelIds(updatedChannelIds)
    }

    // 同时更新全局默认值（新会话继承）
    setDefaultChannelId(option.channelId)
    setDefaultModelId(option.modelId)
    updateComposerSettings({
      agentChannelId: option.channelId,
      agentModelId: option.modelId,
      agentChannelIds: updatedChannelIds,
    }).catch(console.error)

    updateAgentComposerModel(sessionId, option.channelId, option.modelId)
      .then((updated) => {
        setSessionChannelMap((prev) => {
          const map = new Map(prev)
          if (updated.channelId) map.set(sessionId, updated.channelId)
          else map.delete(sessionId)
          return map
        })
        setSessionModelMap((prev) => {
          const map = new Map(prev)
          if (updated.modelId) map.set(sessionId, updated.modelId)
          else map.delete(sessionId)
          return map
        })
        setAgentSessions((prev) => prev.map((session) => session.id === updated.id ? updated : session))
        setStreamingStates((prev) => {
          const state = prev.get(sessionId)
          if (!state) return prev
          const map = new Map(prev)
          map.set(sessionId, { ...state, contextWindow: undefined })
          return map
        })
      })
      .catch((error) => console.error('[AgentView] 会话模型持久化失败:', error))
  }, [sessionId, streaming, backgroundWaiting, setSessionChannelMap, setSessionModelMap, setAgentSessions, setStreamingStates, setDefaultChannelId, setDefaultModelId, agentChannelIds, setAgentChannelIds, sessionAgentRuntime])

  /** 首次发送前选择 runtime；不乐观覆盖 session，避免迟到响应把已绑定会话还原。 */
  const handleAgentRuntimeChange = React.useCallback(async (runtime: AgentRuntime): Promise<void> => {
    if (runtime === sessionAgentRuntime) return
    if (!canSelectAgentSessionRuntime(sessionMeta)) {
      toast.info(AGENT_SESSION_RUNTIME_LOCKED_MESSAGE)
      return
    }
    if (streaming || backgroundWaiting) {
      toast.info('Agent 已开始运行，内核选择已固定')
      return
    }
    if (runtimeSwitchInFlightRef.current) return

    runtimeSwitchInFlightRef.current = true
    setRuntimeSwitchInFlight(true)

    try {
      // 主进程在同一 IPC turn 内持久化 session runtime 与新会话默认 runtime。
      const updated = await updateComposerRuntime(sessionId, runtime)
      setAgentRuntime(runtime)
      // 完成响应可能晚于 owner 锁定 projection；保留 revision 更新的会话快照。
      setAgentSessions((previous) => previous.map((item) => item.id === sessionId
        && (item.revision ?? 0) <= (updated.revision ?? 0) ? updated : item))
    } catch (error) {
      console.error('[AgentView] 切换 Agent Runtime 失败:', error)
      toast.error('Agent 内核切换失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    } finally {
      runtimeSwitchInFlightRef.current = false
      setRuntimeSwitchInFlight(false)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-input-mode="agent"] .ProseMirror')?.focus())
    }
  }, [backgroundWaiting, sessionAgentRuntime, sessionId, sessionMeta, setAgentRuntime, setAgentSessions, streaming])

  /**
   * 未开始会话的内核跟着可用渠道走。
   *
   * 会话可能在默认内核下建成，而唯一渠道只勾了另一个内核（典型：新装默认 claude +
   * 只勾 Pi 的 DeepSeek 渠道）。首次发送前自动对齐到渠道支持的内核，
   * 不让用户面对「渠道明明配了却说没配」的空转。开始运行/已固定后不再自动切换。
   */
  React.useEffect(() => {
    if (!channelsLoaded || !sessionMeta || !canSelectAgentSessionRuntime(sessionMeta)) return
    if (streaming || backgroundWaiting || runtimeSwitchInFlight || hasAvailableModel) return
    const selection = resolveAgentRuntimeSelection(globalChannels, sessionAgentRuntime, effectiveAgentChannelIds, null)
    if (!selection || selection.runtime === sessionAgentRuntime) return
    void handleAgentRuntimeChange(selection.runtime)
  }, [channelsLoaded, sessionMeta, streaming, backgroundWaiting, runtimeSwitchInFlight, hasAvailableModel,
    globalChannels, sessionAgentRuntime, effectiveAgentChannelIds, handleAgentRuntimeChange])

  /** 构建 externalSelectedModel 给 ModelSelector */
  const computedSelectedModel = React.useMemo(() => {
    if (!agentChannelId || !agentModelId) return null
    return { channelId: agentChannelId, modelId: agentModelId }
  }, [agentChannelId, agentModelId])

  const externalSelectedModel = computedSelectedModel

  // ===== 运行中注入 / 发送辅助 =====

  /** 消费当前会话的待注入中断说明：读取并清空 atom + 同步清 meta；返回序列化块（无则空串） */
  const consumeAgentInterruptionBlock = React.useCallback((): string => {
    const state = store.get(agentInterruptionMapAtom).get(sessionId)
    if (!state) return ''
    store.set(agentInterruptionMapAtom, (prev) => {
      const map = new Map(prev)
      if (map.get(sessionId)?.at === state.at) map.delete(sessionId)
      return map
    })
    // 同步清 meta，保证重启不复活已消费的 chip
    window.electronAPI.updateAgentInterruptionState({ sessionId, state: null }).catch(console.error)
    return buildQuotedSelectionBlock({
      text: buildAgentInterruptionText(state),
      filePath: state.label,
      sourceType: 'agent-interruption',
      sourceLabel: state.label,
      capturedAt: state.at,
    })
  }, [sessionId, store])

  /** 向 liveMessages 追加一条乐观用户消息 */
  const appendLiveUserMessage = React.useCallback((message: SDKMessage) => {
    setLiveMessagesMap((prev) => {
      const map = new Map(prev)
      const current = map.get(sessionId) ?? []
      map.set(sessionId, [...current, message])
      return map
    })
  }, [sessionId, setLiveMessagesMap])

  /** 从 liveMessages 移除指定 uuid 的乐观用户消息（注入失败回滚） */
  const removeLiveUserMessage = React.useCallback((messageId: string) => {
    setLiveMessagesMap((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      const current = (map.get(sessionId) ?? []).filter(
        (item) => (item as unknown as { uuid?: string }).uuid !== messageId,
      )
      map.set(sessionId, current)
      return map
    })
  }, [sessionId, setLiveMessagesMap])

  /** 清除本会话的「用户已停止」标志 */
  const clearStoppedByUser = React.useCallback(() => {
    store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
  }, [sessionId, store])

  /** 把一条消息注入正在运行的 Agent（interrupt=true 时先软打断当前 turn，实现「直接插入」） */
  const queueMessageIntoActiveAgent = React.useCallback(async (
    messageId: string,
    rawText: string,
    sdkText: string,
    mentions: ReturnType<typeof parseMessageMentions>,
    interruptCurrentTurn: boolean,
  ): Promise<void> => {
    appendLiveUserMessage(createSentUserSDKMessage(rawText, messageId, Date.now()))
    try {
      await window.electronAPI.queueAgentMessage({
        sessionId,
        userMessage: sdkText,
        rawUserMessage: rawText,
        uuid: messageId,
        interrupt: interruptCurrentTurn,
        ...(mentions.mentionedSkills.length > 0 && { mentionedSkills: mentions.mentionedSkills }),
        ...(mentions.mentionedMcpServers.length > 0 && { mentionedMcpServers: mentions.mentionedMcpServers }),
        ...(mentions.mentionedSessionIds.length > 0 && { mentionedSessionIds: mentions.mentionedSessionIds }),
      })
    } catch (error) {
      removeLiveUserMessage(messageId)
      throw error
    }
  }, [appendLiveUserMessage, removeLiveUserMessage, sessionId])

  /**
   * 发送一条消息（正文 + 该次发送携带的引用列表）：
   * - streaming：直接插入正在运行的 Agent（软打断当前 turn），不再排队
   * - backgroundWaiting：注入正在运行的 Agent，无需中断
   * - 否则：新建一次 run
   *
   * `initiator` 用于区分用户发起与自动续跑：后者不得清除既有未读。缺省即用户发起。
   */
  const sendPlainTextAgentMessage = React.useCallback(async (
    text: string,
    quotedSelections: QuotedSelection[] = [],
    initiator: AgentRunInitiator = 'user',
  ): Promise<void> => {
    const payload = buildAgentMessagePayload(text, quotedSelections)
    const messageId = crypto.randomUUID()
    if (runtimeSwitchInFlightRef.current || !payload.rawText || !agentChannelId || !hasAvailableModel) return
    if (initiator === 'user') requestFollow(sessionId)

    // 会话级「待注入」中断说明前缀：任何一次发送发生时，若存在未消费的中断说明则拼到该条消息前缀并消费（只注入一次）。
    // 拼接顺序「中断说明 → 用户引用 → 用户文本」。
    const interruptionBlock = consumeAgentInterruptionBlock()
    if (interruptionBlock) {
      payload.rawText = `${interruptionBlock}\n\n${payload.rawText}`.trim()
      payload.sdkText = `${interruptionBlock}\n\n${payload.sdkText}`.trim()
    }

    clearStoppedByUser()

    const startNewRun = async (): Promise<void> => {
      const streamStartedAt = Date.now()
      const additionalDirectoriesForRun = new Set(attachedDirs)
      for (const dir of attachedFileDirectories) additionalDirectoriesForRun.add(dir)

      setStreamingStates((prev) => {
        const map = new Map(prev)
        const existing = prev.get(sessionId)
        map.set(sessionId, {
          running: true,
          content: '',
          toolActivities: [],
          model: agentModelId || undefined,
          startedAt: streamStartedAt,
          contextWindow: existing?.contextWindow,
        })
        return map
      })

      appendOptimisticPersistedMessage(createSentUserSDKMessage(payload.rawText, messageId, streamStartedAt))
      try {
        await window.electronAPI.sendAgentMessage({
          sessionId,
          userMessage: payload.rawText,
          channelId: agentChannelId,
          modelId: agentModelId || undefined,
          workspaceId: currentWorkspaceId || undefined,
          agentRuntime: sessionAgentRuntime,
          startedAt: streamStartedAt,
          // 1.7.1：透传与乐观消息一致的 uuid，使主进程持久化后可按 uuid 与乐观气泡匹配去重
          uuid: messageId,
          // 非用户发起的链路不得清未读；用户直接发送缺省为 'user'。
          ...(initiator !== 'user' && { initiator }),
          permissionModeOverride: permissionMode,
          ...(additionalDirectoriesForRun.size > 0 && { additionalDirectories: Array.from(additionalDirectoriesForRun) }),
          ...(payload.mentions.mentionedSkills.length > 0 && { mentionedSkills: payload.mentions.mentionedSkills }),
          ...(payload.mentions.mentionedMcpServers.length > 0 && { mentionedMcpServers: payload.mentions.mentionedMcpServers }),
          ...(payload.mentions.mentionedSessionIds.length > 0 && { mentionedSessionIds: payload.mentions.mentionedSessionIds }),
        })
        revealRendererDraft()
      } catch (error) {
        setStreamingStates((prev) => {
          const current = prev.get(sessionId)
          if (!current) return prev
          const map = new Map(prev)
          map.set(sessionId, { ...current, running: false })
          return map
        })
        throw error
      }
    }

    // renderer 的 streaming 快照可能落后于 main 的旧 run completion。仅对明确的“会话未运行”
    // 响应降级为新 run；其他注入失败必须交由调用方处理，不能盲目重复执行。
    if (streaming || backgroundWaiting) {
      try {
        await queueMessageIntoActiveAgent(messageId, payload.rawText, payload.sdkText, payload.mentions, streaming)
      } catch (error) {
        if (!isQueueTargetNoLongerActiveError(error)) throw error
        await startNewRun()
      }
      return
    }

    await startNewRun()
  }, [
    agentChannelId, agentModelId, hasAvailableModel, currentWorkspaceId, sessionAgentRuntime,
    streaming, backgroundWaiting, permissionMode, attachedDirs, attachedFileDirectories,
    clearStoppedByUser, queueMessageIntoActiveAgent, appendOptimisticPersistedMessage,
    revealRendererDraft, sessionId, setStreamingStates, consumeAgentInterruptionBlock, requestFollow,
  ])

  // ===== 队列操作（运行中追加的消息）=====

  /** 队列发送硬前置：与 Agent 是否在跑无关（渠道/模型/加载/预设/停止中） */
  const queueSendPrerequisitesMet = !runtimeSwitchInFlight && messagesLoaded
    && Boolean(agentChannelId) && hasAvailableModel && streamState?.stopping !== true

  /** 自动发送队首：必须真正空闲。运行中/后台等待都不发，否则每轮都会被自己打断重开 */
  const canSendQueuedNow = queueSendPrerequisitesMet && !streaming && !backgroundWaiting && observedActivity !== 'unknown'

  /**
   * 「立即发送」按钮：运行中也可点。点下去由 sendPlainTextAgentMessage 走软打断
   * （interrupt=true）插进当前轮；后台等待时则是无中断追加。
   * 故意不复用 canSendQueuedNow——那个是自动发送闸门，要求真正空闲。
   */
  const canInsertQueuedNow = queueSendPrerequisitesMet

  /** 按钮 tooltip 如实说明点下去会发生什么 */
  const sendQueuedNowLabel = streaming
    ? '插入当前轮（会打断本轮）'
    : backgroundWaiting ? '追加到当前任务' : '立即发送'

  /** 立即发送某条队列消息：出队后发送，失败按 stop epoch 判定是否回队首 */
  const handleSendQueuedNow = React.useCallback((messageId: string): void => {
    if (!canInsertQueuedNow || queueSendInFlightRef.current) return
    const message = queuedMessages.find((item) => item.id === messageId)
    if (!message) return
    // 用户显式点「立即发送」= 恢复自动发送，后续队首继续走
    setQueuePaused(false)
    const sendEpoch = queueStopEpochRef.current
    setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
    queueSendInFlightRef.current = true
    sendPlainTextAgentMessage(message.text).catch((error) => {
      console.error('[AgentView] 队列消息发送失败:', error)
      if (shouldRestoreQueuedMessageAfterFailure(sendEpoch, queueStopEpochRef.current, streamState?.stopping === true || stoppedByUser)) {
        setQueuedMessages((prev) => restoreQueuedMessageToFront(prev, message))
      }
    }).finally(() => {
      queueSendInFlightRef.current = false
    })
  }, [canInsertQueuedNow, queuedMessages, sendPlainTextAgentMessage, setQueuePaused, setQueuedMessages, stoppedByUser, streamState?.stopping])

  /** 撤回队列消息：出队并追加到当前草稿后面 */
  const handleRecallQueuedMessage = React.useCallback((messageId: string): void => {
    const message = queuedMessages.find((item) => item.id === messageId)
    if (!message) return
    setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
    // 队列里存的是发送用文本（引用块 + 带 [n] 的正文）：正文回填到草稿，引用重新变成胶囊节点
    const parsed = parseQuotedSelectionRefs(message.text)
    const recalledText = stripQuoteMarkers(parsed.text, parsed.quotes.map((quote) => quote.ref)) || parsed.text
    const hasDraft = inputContent.trim().length > 0
    setInputContent(hasDraft ? `${inputContent.trimEnd()}\n\n${recalledText}` : recalledText)
    const draftHtml = inputHtmlContent.trim().length > 0 ? inputHtmlContent : queuedTextToParagraphHtml(inputContent)
    setInputHtmlContent(hasDraft ? `${draftHtml}${queuedTextToParagraphHtml(recalledText)}` : queuedTextToParagraphHtml(recalledText))
    // 引用走「待插入」通道：等编辑器把回填的正文同步完，再由 drain effect 落成胶囊节点
    const recalledQuotes = parsed.quotes
      .map((parsedRef) => quotedSelectionFromParsedRef(parsedRef))
      .filter((quote): quote is QuotedSelection => quote !== null)
    if (recalledQuotes.length > 0) {
      setPendingQuoteInsertMap((prev) => {
        const next = new Map(prev)
        next.set(sessionId, [...(prev.get(sessionId) ?? []), ...recalledQuotes])
        return next
      })
    }
  }, [inputContent, inputHtmlContent, queuedMessages, sessionId, setInputContent, setInputHtmlContent, setPendingQuoteInsertMap, setQueuedMessages])

  const handleRemoveQueuedMessage = React.useCallback((messageId: string): void => {
    setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
  }, [setQueuedMessages])

  const handleMoveQueuedMessage = React.useCallback((
    sourceId: string,
    targetId: string,
    placement: QueueDropPlacement,
  ): void => {
    setQueuedMessages((prev) => moveQueuedMessage(prev, sourceId, targetId, placement))
  }, [setQueuedMessages])

  /** 继续队列：停止造成的暂停只持续到用户下一次显式操作为止 */
  const handleResumeQueue = React.useCallback((): void => {
    setQueuePaused(false)
  }, [setQueuePaused])

  /**
   * 队列自动发送：纯条件判定，不依赖「轮结束版本号」。
   *
   * 旧实现用一次性信号 + 消费即作废，任何一次 gate 失败都会让队列永久停摆（D3）。
   * 这里每次满足「队列非空 + 开关开 + 空闲可发」就发，失败回队首并退避重试。
   *
   * 出队时机与「立即发送」一致：**先出队再发送**。队列是「待发送」清单，不是投递日志；
   * `sendPlainTextAgentMessage` 要等整轮 run 结束才 resolve（主进程 await orchestrator.sendMessage），
   * 若等它 resolve 后再出队，整轮运行期间队列里会挂着一条已经出现在对话里的消息，
   * 用户会以为它没发出去、进而再点一次「立即发送」造成重复发送。
   */
  React.useEffect(() => {
    if (queueSendInFlightRef.current) return
    const head = queuedMessages[0]
    if (!head) return
    if (!shouldAutoSendQueueHead({
      queuePaused,
      queuedCount: queuedMessages.length,
      liveMessagesPending: liveMessages.length > 0,
      streaming,
      stoppedByUser,
      canSendQueuedNow,
      sendInFlight: queueSendInFlightRef.current,
      lastFailureAt: lastQueueFailureAtRef.current,
      now: Date.now(),
    })) return
    const sendEpoch = queueStopEpochRef.current
    queueSendInFlightRef.current = true
    // 先出队再发送：发送动作一旦发起，这条就从待发清单消失；失败再按原顺序回到队首。
    setQueuedMessages((prev) => removeQueuedMessage(prev, head.id))
    sendPlainTextAgentMessage(head.text).then(() => {
      lastQueueFailureAtRef.current = 0
    }).catch((error) => {
      console.error('[AgentView] 队列自动发送失败:', error)
      if (shouldRestoreQueuedMessageAfterFailure(sendEpoch, queueStopEpochRef.current, streamState?.stopping === true || stoppedByUser)) {
        setQueuedMessages((prev) => restoreQueuedMessageToFront(prev, head))
      }
      lastQueueFailureAtRef.current = Date.now()
      window.setTimeout(() => setQueueRetryTick((tick) => tick + 1), AUTO_SEND_RETRY_INTERVAL_MS)
    }).finally(() => {
      queueSendInFlightRef.current = false
    })
  }, [
    queuePaused, canSendQueuedNow, liveMessages.length, queuedMessages, queueRetryTick,
    sendPlainTextAgentMessage, sessionId, setQueuedMessages, stoppedByUser, streaming, streamState?.stopping,
  ])

  /** 发送消息 */
  const handleSend = React.useCallback(async (latestText = richTextInputRef.current?.getMarkdown() ?? inputContent): Promise<void> => {
    const pendingResources = store.get(turnResourcesAtom)
    const restricted = pendingResources.skipSkillsOnce || pendingResources.skipUserMcpOnce || hasWorkContract(pendingResources)
    if (runtimeSwitchInFlightRef.current) {
      toast.info('内核选择正在保存，请稍候发送')
      return
    }
    const text = latestText.trim()
    const goalCommand = parseGoalCommand(text)
    if (goalCommand.type !== 'not_goal') {
      try {
        if (goalCommand.type === 'invalid') throw new Error(goalCommand.reason)
        if (goalCommand.type === 'status') {
          // 结构化面板（目标/契约/预算/最近进展与证据/最近轮次），与状态栏共用展示组件。
          setGoalStatusOpen(true)
        } else if (goalCommand.type === 'pause') {
          await window.electronAPI.pauseGoal(sessionId)
          toast.info('Goal 已暂停')
        } else if (goalCommand.type === 'resume') {
          const current = await window.electronAPI.getGoal(sessionId)
          if (current && getGoalActions(current).budgetEditRequired) {
            setGoalEditor(current)
            toast.info('请先增加 Goal 预算，再保存并恢复')
          } else {
            setCurrentGoal(await window.electronAPI.resumeGoal(sessionId))
            toast.info('Goal 已恢复')
          }
        } else if (goalCommand.type === 'stop') {
          await window.electronAPI.stopGoal(sessionId)
          toast.info('Goal 已停止')
        } else if (goalCommand.type === 'clear') {
          await window.electronAPI.clearGoal(sessionId)
          toast.info('Goal 状态已清除')
        } else if (goalCommand.type === 'start') {
          const result = await startGoalWithReplacement(window.electronAPI, sessionId, goalCommand)
          if (result.confirmation) {
            setPendingGoalReplacement({ previous: result.confirmation, goal: goalCommand.goal, contract: goalCommand.contract })
            return
          }
          if (result.state) setCurrentGoal(result.state)
          toast.success('Goal 已启动', { description: buildGoalToastDescription(goalCommand.goal) })
        }
        clearComposer()
      } catch (error) {
        toast.error('Goal 操作失败', { description: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    // 引用已经是正文的一部分（内联 [n] 胶囊），发送时从编辑器按文档顺序取出
    const pendingFilesSnapshot = pendingFilesRef.current
    const quotedSelections = richTextInputRef.current?.getQuoteSelections() ?? []
    const hasQuotedSelections = quotedSelections.length > 0
    // 发送失败要还原草稿（含引用节点），所以先留一份 HTML 快照
    const draftHtmlSnapshot = inputHtmlContent
    // 插入过引用时正文至少是 `[n]`，非空，因此不会再被系统建议顶替
    // 用户只挂了附件、没打字时不要把回合建议一并发出去；Plan 模式建议保留原有行为。
    const fallbackSuggestion = pendingFilesSnapshot.length === 0 ? (turnSuggestion ?? suggestion) : suggestion
    const effectiveText = text || (hasQuotedSelections ? '' : fallbackSuggestion) || ''
    if (!messagesLoaded || (!effectiveText && pendingFilesSnapshot.length === 0 && !hasQuotedSelections) || !agentChannelId || !hasAvailableModel) return
    if (streamState?.stopping) {
      toast.info('Agent 正在停止', { description: '停止完成前不会发送或清除你的草稿。' })
      return
    }

    if (restricted && (streaming || backgroundWaiting)) {
      toast.info('请等当前任务结束后再发送，或取消本次资源限制。')
      return
    }

    const additionalDirectoriesForRun = new Set(attachedDirs)
    for (const dir of attachedFileDirectories) {
      additionalDirectoriesForRun.add(dir)
    }

    // streaming：入队，等本轮结束后按条件自动发送（不做软打断）。
    if (streaming) {
      if (pendingFilesSnapshot.length > 0) {
        toast.info('Agent 运行中暂不支持追加发送附件', {
          description: '请等待本轮结束后再发送附件，或先撤除附件只发文本与引用。',
        })
        return
      }
      // 左键入队 = 发送意图：即使此前因「停止」暂停，也立即恢复自动发送
      setQueuePaused(false)
      // 引用块在入队时就展开进文本，保证轮结束后发出去的仍是用户当时看到的那条
      const queuedText = buildAgentMessagePayload(effectiveText, quotedSelections).rawText
      setQueuedMessages((prev) => [
        ...prev,
        createAgentQueuedMessage(queuedText, crypto.randomUUID(), Date.now()),
      ])
      requestFollow(sessionId)
      clearComposer()
      setPromptSuggestions((prev) => {
        if (!prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.delete(sessionId)
        return map
      })
      clearTurnSuggestion()
      return
    }

    // 空闲直发同样恢复被「停止」暂停的队列，旧消息继续自动发
    setQueuePaused(false)

    // backgroundWaiting（软空闲，无活跃 turn）：直接注入，无需中断。
    if (backgroundWaiting) {
      if (pendingFilesSnapshot.length > 0) {
        toast.info('Agent 后台等待中暂不支持追加发送附件', {
          description: '请等待完成后再发送附件，或先撤除附件仅发送文本与引用。',
        })
        return
      }
      clearComposer()
      setPromptSuggestions((prev) => {
        if (!prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.delete(sessionId)
        return map
      })
      clearTurnSuggestion()
      sendPlainTextAgentMessage(effectiveText, quotedSelections).catch((error) => {
        console.error('[AgentView] 追加消息失败:', error)
        toast.error('追加消息失败', { description: String(error) })
        setInputContent(effectiveText)
        setInputHtmlContent(draftHtmlSnapshot)
      })
      return
    }

    // 清除当前会话的错误消息
    setAgentStreamErrors((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // 清除当前会话的提示建议
    setPromptSuggestions((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })
    clearTurnSuggestion()

    // 1. 如果有 pending 文件，先保存到 session 目录
    let fileReferences = ''
    if (pendingFilesSnapshot.length > 0) {
      const workspace = workspaces.find((w) => w.id === currentWorkspaceId)
      if (!workspace) {
        toast.warning('暂时无法发送附件', {
          description: '当前 Agent 会话没有绑定有效工作区。请在顶部选择工作区，或新建 Agent 会话后重新上传。',
        })
        return
      }

      // 区分三类：
      // - 剪贴板临时草稿（isClipboardDraft）：sourcePath 指向 os.tmpdir，可能被系统清理，
      //   需读取最新内容（含预览面板 autosave 的编辑）拷贝进 session 目录持久化
      // - 侧面板真实文件（仅 sourcePath）：原地引用，不复制
      // - 新上传文件（无 sourcePath）：从内存数据保存到 session 目录
      const existingFiles = pendingFilesSnapshot.filter((f) => f.sourcePath && !f.isClipboardDraft)
      const clipboardDrafts = pendingFilesSnapshot.filter((f) => f.sourcePath && f.isClipboardDraft)
      const newFiles = pendingFilesSnapshot.filter((f) => !f.sourcePath)

      const allRefs: Array<{ filename: string; targetPath: string }> = []

      // 已有路径的文件直接引用
      for (const f of existingFiles) {
        const sourcePath = f.sourcePath!
        allRefs.push({ filename: f.filename, targetPath: sourcePath })
        const parentPath = getFileParentPath(sourcePath)
        if (parentPath) additionalDirectoriesForRun.add(parentPath)
      }

      // 剪贴板草稿：读取临时文件最新内容，转为待保存数据
      const draftFilesToSave: Array<{ filename: string; data: string }> = []
      const staleDraftFiles: string[] = []
      for (const f of clipboardDrafts) {
        const sourcePath = f.sourcePath!
        const parentPath = getFileParentPath(sourcePath)
        try {
          const read = await window.electronAPI.resolveAndReadFile(sourcePath, {
            sessionId,
            candidateBasePaths: parentPath ? [parentPath] : undefined,
          })
          if (!read) {
            staleDraftFiles.push(f.filename)
            continue
          }
          const data = await fileToBase64(new File([read.content], f.filename, { type: f.mediaType }))
          draftFilesToSave.push({ filename: f.filename, data })
        } catch (error) {
          console.error('[AgentView] 读取剪贴板草稿失败:', error)
          staleDraftFiles.push(f.filename)
        }
      }
      if (staleDraftFiles.length > 0) {
        toast.error('附件数据已失效', {
          description: `请移除后重新粘贴：${staleDraftFiles.join('、')}`,
        })
        return
      }

      // 新上传的文件 + 剪贴板草稿一并保存到 session 目录
      const inMemoryFilesToSave = newFiles.map((f) => ({
        filename: f.filename,
        data: window.__pendingAgentFileData?.get(f.id) || '',
      }))
      const missingDataFiles = newFiles
        .filter((f) => isMissingAttachmentData(f.size, window.__pendingAgentFileData?.get(f.id)))
        .map((f) => f.filename)
      if (missingDataFiles.length > 0) {
        toast.error('附件数据已失效', {
          description: `请移除后重新添加文件：${missingDataFiles.join('、')}`,
        })
        return
      }

      const filesToSave = [...inMemoryFilesToSave, ...draftFilesToSave]
      if (filesToSave.length > 0) {
        try {
          const saved = await window.electronAPI.saveFilesToAgentSession({
            workspaceSlug: workspace.slug,
            sessionId,
            files: filesToSave,
          })
          allRefs.push(...saved)
        } catch (error) {
          console.error('[AgentView] 保存附件到 session 失败:', error)
          toast.error('附件保存失败', {
            description: '请确认当前工作区可用，或新建 Agent 会话后重新上传。',
          })
          return
        }
      }

      if (allRefs.length === 0) {
        toast.error('附件没有成功加入消息', {
          description: '请重新上传文件，或切换到有效工作区后再试。',
        })
        return
      }

      const refs = allRefs.map((f) => `- ${f.filename}: ${f.targetPath}`).join('\n')
      fileReferences += `<attached_files>\n${refs}\n</attached_files>\n\n`

      // 清理
      for (const f of pendingFilesSnapshot) {
        if (f.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(f.previewUrl)
        window.__pendingAgentFileData?.delete(f.id)
      }
      setPendingFiles([])
    }

    // 引用块按编辑器里的编号顺序拼成前缀（顺序即正文里 [n] 的顺序）。
    if (quotedSelections.length > 0) {
      fileReferences += buildQuotedSelectionsPrefix(quotedSelections)
    }

    // 2. 构建最终消息：拼接顺序「中断说明 → 用户引用 → 用户文本」。
    // 中断说明是会话级「待注入」前缀，空闲直发时随本条消息消费；streaming 入队分支不消费（留给队列 drain 首条）。
    const interruptionBlock = consumeAgentInterruptionBlock()
    const finalMessage = interruptionBlock + fileReferences + effectiveText
    requestFollow(sessionId)

    // 清除打断状态（上一轮的打断标记不再显示）
    store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })

    // 初始化流式状态（startedAt 由渲染进程生成，传递给主进程原样回传，确保竞态保护使用同一个值）
    const streamStartedAt = Date.now()
    const previousStreamState = store.get(agentStreamingStatesAtom).get(sessionId)
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const existing = prev.get(sessionId)
      // 保留上一轮 task 相关活动（TaskCreate/TaskUpdate/TodoWrite），
      // 确保跨 turn 的 TaskUpdate 能在 aggregateTaskItems 中匹配到
      // 正确命名的 TaskCreate 条目，避免状态更新（completed/in_progress）丢失。
      const carryOver = (existing?.toolActivities ?? []).filter(a =>
        isTaskProgressTool(a.toolName),
      )
      map.set(sessionId, {
        running: true,
        content: '',
        toolActivities: carryOver,
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
        contextWindow: existing?.contextWindow,
      })
      return map
    })

    // 乐观更新：SDKMessage 格式的用户消息（Phase 4）
    const messageUuid = crypto.randomUUID()
    const tempUserSDKMsg = createSentUserSDKMessage(finalMessage, messageUuid, streamStartedAt)
    appendOptimisticPersistedMessage(tempUserSDKMsg)

    const input: AgentSendInput = {
      sessionId,
      userMessage: finalMessage,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      agentRuntime: sessionAgentRuntime,
      startedAt: streamStartedAt,
      uuid: messageUuid,
      permissionModeOverride: permissionMode,
      ...pendingResources,
      ...(additionalDirectoriesForRun.size > 0 && { additionalDirectories: Array.from(additionalDirectoriesForRun) }),
      // 解析用户消息中的 Skill/MCP/会话引用，传递结构化元数据给后端
      ...(() => {
        const skills = [...effectiveText.matchAll(/\/skill:(\S+)/g)].map(m => m[1]).filter(Boolean) as string[]
        const mcps = [...effectiveText.matchAll(/#mcp:(\S+)/g)].map(m => m[1]).filter(Boolean) as string[]
        const sessionIds = [...effectiveText.matchAll(/&session:([A-Za-z0-9-]+)(?:(?:~|::)\S+)?/g)].map(m => m[1]).filter(Boolean) as string[]
        return {
          ...(skills.length > 0 && { mentionedSkills: skills }),
          ...(mcps.length > 0 && { mentionedMcpServers: mcps }),
          ...(sessionIds.length > 0 && { mentionedSessionIds: sessionIds }),
        }
      })(),
    }

    clearComposer()
    // 每次选择、消费都产生新对象；只有本次消费仍是最新状态时才可回退。
    const consumed: TurnResourcePolicy = {}
    if (restricted) setTurnResources(previous => previous === pendingResources ? consumed : previous)
    const previousWork = store.get(sentWorkAtom)
    const submitted = { uuid: messageUuid, resources: pendingResources }
    store.set(sentWorkAtom, submitted)

    window.electronAPI.sendAgentMessage(input).then(revealRendererDraft).catch(async (error) => {
      store.set(sentWorkAtom, current => current === submitted ? previousWork : current)
      // 发送失败：草稿（含引用节点）原样还原，避免用户重选一遍
      if (restricted) {
        setTurnResources(previous => previous === consumed ? pendingResources : previous)
        removeOptimisticPersistedMessage(messageUuid)
        setInputContent(effectiveText)
        toast.error('未能按本次资源限制发送', { description: error instanceof Error ? error.message : String(error) })
      }
      setInputHtmlContent(draftHtmlSnapshot)
      if (isAgentRunAlreadyActiveError(error)) {
        // renderer 曾短暂误判为空闲；先恢复 owner run 的代次，使其后续事件和真实
        // completion 仍能被接收，再把本条消息追加到该 run。若 run 恰好结束，降级重试为新 run。
        setStreamingStates((prev) => {
          const map = new Map(prev)
          const current = prev.get(sessionId)
          map.set(sessionId, {
            ...(current ?? previousStreamState ?? { content: '', toolActivities: [] }),
            running: true,
            backgroundWaiting: false,
            stopping: false,
            startedAt: previousStreamState?.startedAt,
          })
          return map
        })
        if (restricted) return
        try {
          await window.electronAPI.queueAgentMessage({
            sessionId,
            userMessage: finalMessage,
            rawUserMessage: finalMessage,
            uuid: messageUuid,
            interrupt: false,
            mentionedSkills: input.mentionedSkills,
            mentionedMcpServers: input.mentionedMcpServers,
            mentionedSessionIds: input.mentionedSessionIds,
          })
          toast.info('已追加到当前任务', { description: 'Agent 完成本轮动作后会继续处理这条消息。' })
          return
        } catch (queueError) {
          if (isQueueTargetNoLongerActiveError(queueError)) {
            // owner run 已在 queue 请求前结束，恢复本次新 run 的 startedAt 再重试，
            // 防止旧 completion 被误认为属于这次重试。
            setStreamingStates((prev) => {
              const map = new Map(prev)
              const current = prev.get(sessionId)
              map.set(sessionId, {
                ...(current ?? { content: '', toolActivities: [] }),
                running: true,
                backgroundWaiting: false,
                stopping: false,
                startedAt: streamStartedAt,
              })
              return map
            })
            try {
              await window.electronAPI.sendAgentMessage(input)
              revealRendererDraft()
              return
            } catch (retryError) {
              error = retryError
            }
          } else {
            console.error('[AgentView] 将冲突消息追加到当前任务失败:', queueError)
            error = queueError
          }
        }

        // 两条主进程路径均未接收消息：撤销乐观气泡并恢复草稿，避免静默丢失。
        removeOptimisticPersistedMessage(messageUuid)
        setInputContent(effectiveText)
        setInputHtmlContent('')
      }
      console.error('[AgentView] 发送消息失败:', error)
      if (error instanceof Error && (error.message.includes('AGENT_PRESET_REQUIRED') || error.message.includes('PRESET_UNKNOWN_REFERENCE') || error.message.includes('PRESET_NOT_FOUND'))) {
        toast.warning('请先重新选择可用的 Agent 预设', { description: '当前会话引用的预设已失效，选择预设后才能继续发送。' })
        setInputContent(effectiveText)
      }
      setStreamingStates((prev) => {
        const current = prev.get(sessionId)
        if (!current) return prev
        const map = new Map(prev)
        map.set(sessionId, { ...current, running: false })
        return map
      })
    })
  }, [turnResourcesAtom, setTurnResources, attachedDirs, attachedFileDirectories, sessionId, agentChannelId, agentModelId, currentWorkspaceId, sessionAgentRuntime, workspaces, streaming, backgroundWaiting, suggestion, turnSuggestion, clearTurnSuggestion, hasAvailableModel, streamState?.stopping, store, setStreamingStates, setPendingFiles, setAgentStreamErrors, setPromptSuggestions, setInputContent, setInputHtmlContent, clearComposer, setLiveMessagesMap, revealRendererDraft, permissionMode, messagesLoaded, consumeAgentInterruptionBlock, removeOptimisticPersistedMessage, setCurrentGoal, setGoalEditor, setPendingGoalReplacement, requestFollow, sendPlainTextAgentMessage])

  // 输入框用 memo 隔离流式重渲染；提交入口必须保持引用稳定，否则 memo 永远失效。
  // 内部通过 ref 取最新 handleSend，旧闭包不会读到过期的 streaming/草稿状态。
  const handleSendRef = React.useRef(handleSend)
  handleSendRef.current = handleSend
  const stableSubmit = React.useCallback((markdown?: string): void => {
    void handleSendRef.current(markdown)
  }, [])

  /** 经唯一入口请求停止；只有主进程 STREAM_COMPLETE 才能将 UI 收敛为空闲。 */
  const handleStop = React.useCallback((): void => {
    // 不再因 stopping 为真就拒绝点击：首次停止可能卡在 provider 清理上，
    // 而 stopping 本身没有超时。主进程的 stop 是幂等的（stoppedBySessions 已置位直接返回），
    // 重复请求不会叠加副作用，但能给用户一条自救通道。
    // 同一时刻仍只允许一个请求在飞，避免双击打出两次 IPC。
    if (stopInFlightRef.current) return
    const displayedRunId = streamState?.runId
    const runId = displayedRunId ?? currentGoal?.activeRunId
    const { currentId: targetId, generation } = coreTarget
    const isCurrent = () => {
      const current = store.get(coreTargetsAtom)
      return current.currentId === targetId && current.generation === generation
    }
    if (!isCurrent() || store.get(agentStreamingStatesAtom).get(sessionId)?.runId !== displayedRunId) return
    if ((isRemoteCore || coreTarget.targets.find(item => item.id === targetId)?.executionOwner === 'core') && !runId) {
      toast.error('尚未取得本轮运行身份，请等待 Core 同步后再停止')
      return
    }
    stopInFlightRef.current = true
    // 停止 = 暂停队列自动发送（队列内容保留），并让此前已取出但未 settle 的队列消息失去回队资格。
    // 用户下一次显式发送或点「立即发送」时恢复。
    queueStopEpochRef.current += 1
    setQueuePaused(true)

    setStreamingStates((prev) => {
      const current = prev.get(sessionId)
      if (!current || (!current.running && !current.backgroundWaiting)) return prev
      const map = new Map(prev)
      map.set(sessionId, { ...current, stopping: true })
      return map
    })

    window.electronAPI.stopAgent(sessionId, runId, { targetId, generation })
      .then((outcome) => {
        if (!isCurrent()) return
        // Either response is authoritative only for the captured run. Re-read its committed
        // history if the stream's terminal frame did not arrive, never mutate the next run.
        const state = store.get(agentStreamingStatesAtom).get(sessionId)
        if (state?.runId !== displayedRunId || (!state?.running && !state?.backgroundWaiting && !state?.stopping)) return
        setStreamingStates((prev) => {
          const current = prev.get(sessionId)
          if (!current || current.runId !== displayedRunId) return prev
          const map = new Map(prev)
          map.set(sessionId, rollbackRejectedAgentRunState(current))
          return map
        })
        store.set(agentMessageRefreshAtom, previous => new Map(previous).set(sessionId, (previous.get(sessionId) ?? 0) + 1))
        if (outcome === 'already_finished') toast.info('目标轮已结束或不再是当前运行')
      })
      .catch((error) => {
        // timeout/reject 只说明尚未确认结束，保持 stopping；但不再阻止用户再试一次。
        if (!isCurrent()) return
        console.error('[AgentView] 停止 Agent 未完成:', error)
        toast.error('停止 Agent 尚未确认', { description: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => {
        stopInFlightRef.current = false
      })
  }, [sessionId, coreTarget, streamState?.runId, store, setQueuePaused, setStreamingStates, isRemoteCore, currentGoal?.activeRunId])

  /** 手动发送 /compact 命令 */
  const compactInFlightRef = React.useRef(false)
  const handleCompact = React.useCallback((): void => {
    // 防护：streaming（active turn 进行中）或 backgroundWaiting（后台任务等待态）
    // 都不允许发送 /compact，避免与活跃的 agent session 冲突导致卡死
    if (runtimeSwitchInFlightRef.current || !agentChannelId || !hasAvailableModel || streaming || backgroundWaiting) return
    // 防重入：压缩 run 在飞行中（乐观 isCompacting 尚未生效的毫秒级窗口 + 整个压缩 run 期间）
    // 拒绝第二次压缩指令，避免一次按压（touch + 合成 mouse 等）发出两条 /compact。
    if (compactInFlightRef.current) return
    compactInFlightRef.current = true

    const streamStartedAt = Date.now()
    const localUuid = crypto.randomUUID()

    // 1. 立即注入合成用户消息（/compact 气泡立刻可见，与普通发送路径一致）
    const syntheticMsg: import('@profer/shared').SDKMessage = {
      type: 'user',
      uuid: localUuid,
      message: {
        content: [{ type: 'text', text: '/compact' }],
      },
      parent_tool_use_id: null,
      _createdAt: streamStartedAt,
    } as unknown as import('@profer/shared').SDKMessage

    store.set(liveMessagesMapAtom, (prev) => {
      const map = new Map(prev)
      const current = map.get(sessionId) ?? []
      map.set(sessionId, [...current, syntheticMsg])
      return map
    })

    // 2. 初始化流式状态 + 乐观设 isCompacting=true（SDK compacting 事件之前就显示"正在压缩..."分隔符）
    //    同时置 compactInFlight：只有手动 /compact 的 run 才是「整轮就是一次压缩」，
    //    压缩分隔符切换后到 run 结束之间沿用抑制，避免运行指示闪一下。自动压缩不置此位。
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const current = prev.get(sessionId) ?? {
        running: true,
        content: '',
        toolActivities: [],
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
      }
      map.set(sessionId, { ...current, running: true, startedAt: streamStartedAt, isCompacting: true, compactInFlight: true })
      return map
    })

    window.electronAPI.sendAgentMessage({
      sessionId,
      userMessage: '/compact',
      // Reuse the optimistic bubble UUID so the persisted user message replaces it
      // instead of rendering a second /compact entry.
      uuid: localUuid,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      agentRuntime: sessionAgentRuntime,
      startedAt: streamStartedAt,
      permissionModeOverride: permissionMode,
    }).catch((error) => {
      console.error('[AgentView] /compact 发送失败:', error)
      // 回滚：移除合成用户消息 + 撤销这次尚未真正启动的乐观运行态。
      // 必须同时把 running 复位（与 handleSend 的 catch 一致）：
      // 若只清 isCompacting，会话会永久停在「运行中」——后续输入全部被
      // handleSend 的 streaming 分支拦进队列，而队列永远等不到轮结束信号，
      // 表现为「压缩后输入的队列消息再也不会自动发送」。
      store.set(liveMessagesMapAtom, (prev) => {
        const map = new Map(prev)
        const current = (map.get(sessionId) ?? []).filter(
          (m) => (m as unknown as { uuid?: string }).uuid !== localUuid,
        )
        map.set(sessionId, current)
        return map
      })
      setStreamingStates((prev) => {
        const map = new Map(prev)
        const current = prev.get(sessionId)
        if (!current) return prev
        map.set(sessionId, rollbackRejectedAgentRunState(current))
        return map
      })
      toast.error('上下文压缩未启动', {
        description: error instanceof Error && error.message ? error.message : '请稍后重试，或先停止当前运行再压缩。',
      })
    }).finally(() => {
      // 压缩 run 结束后才释放防重入锁（sendAgentMessage 的 promise 在整轮 run 完成后 resolve）
      compactInFlightRef.current = false
    })
  }, [sessionId, agentChannelId, agentModelId, hasAvailableModel, currentWorkspaceId, sessionAgentRuntime, streaming, backgroundWaiting, setStreamingStates, store, permissionMode])

  /** 复制错误信息到剪贴板 */
  const handleCopyError = React.useCallback(async (): Promise<void> => {
    if (!agentError) return

    try {
      await navigator.clipboard.writeText(agentError)
      setErrorCopied(true)
      setTimeout(() => setErrorCopied(false), 2000)
    } catch (error) {
      console.error('[AgentView] 复制错误信息失败:', error)
    }
  }, [agentError])

  /**
   * 在当前会话里把文本作为新一轮用户消息发出。
   *
   * 只做渲染侧的副作用（跟随滚动、清错、置流式态）；消息本身由主进程持久化后回传。
   */
  const sendUserMessageInCurrentSession = React.useCallback((userMessage: string, draftOnFailure = userMessage, onFailure?: () => void): void => {
    if (runtimeSwitchInFlightRef.current || !agentChannelId || !hasAvailableModel || streaming || backgroundWaiting) return
    requestFollow(sessionId)

    // 清除错误状态
    setAgentStreamErrors((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // 初始化流式状态（startedAt 由渲染进程生成，传递给主进程原样回传）
    const streamStartedAt = Date.now()
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const existing = prev.get(sessionId)
      map.set(sessionId, {
        running: true,
        content: '',
        toolActivities: [],
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
        contextWindow: existing?.contextWindow,
      })
      return map
    })

    // 与 handleSend 一致：先上屏乐观用户气泡，并把同一 uuid 透传给主进程（持久化后按 uuid 去重）。
    // 重新生成场景下这一步尤其重要：回退刚把这条消息从历史里截断，没有乐观气泡就会出现
    // 「消息消失 → 本轮结束才回来」的空窗。
    const messageUuid = crypto.randomUUID()
    appendOptimisticPersistedMessage(createSentUserSDKMessage(userMessage, messageUuid, streamStartedAt))

    window.electronAPI.sendAgentMessage({
      sessionId,
      userMessage,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      agentRuntime: sessionAgentRuntime,
      startedAt: streamStartedAt,
      uuid: messageUuid,
      permissionModeOverride: permissionMode,
    }).catch((error) => {
      console.error('[AgentView] 重新发送消息失败:', error)
      removeOptimisticPersistedMessage(messageUuid)
      setInputContent(draftOnFailure)
      setInputHtmlContent('')
      onFailure?.()
      setStreamingStates((prev) => {
        const current = prev.get(sessionId)
        if (!current) return prev
        const map = new Map(prev)
        map.set(sessionId, { ...current, running: false })
        return map
      })
      toast.error('发送消息失败', { description: error instanceof Error ? error.message : String(error) })
    })
  }, [sessionId, agentChannelId, agentModelId, hasAvailableModel, currentWorkspaceId, sessionAgentRuntime, streaming, backgroundWaiting, setAgentStreamErrors, setStreamingStates, permissionMode, requestFollow, appendOptimisticPersistedMessage, removeOptimisticPersistedMessage, setInputContent, setInputHtmlContent])

  /**
   * 进入「修改重发」原地编辑态：编辑框就渲染在那条消息里（与 Chat 的「编辑后重发」同一位置）。
   *
   * 目标可以是任意用户消息（对齐 Chat 模式的「编辑后重发」），不只是最后一条。
   */
  const handleEditUserMessage = React.useCallback((userMessageUuid: string): void => {
    if (streaming || backgroundWaiting || streamState?.stopping || runningDelegationCount > 0) return
    setEditingUserMessageUuid(userMessageUuid)
  }, [backgroundWaiting, runningDelegationCount, streaming, streamState?.stopping])

  const handleCancelEditUserMessage = React.useCallback((): void => {
    setEditingUserMessageUuid(null)
  }, [])

  /**
   * 提交原地编辑：回退到该消息所在轮之前，再重发编辑后的正文。
   *
   * 任何被拦下的情况都保留编辑态（编辑框里的草稿不会丢）。
   */
  const handleSubmitEditUserMessage = React.useCallback(async (request: EditResendRequest): Promise<boolean> => {
    if (!messagesLoaded || !agentChannelId || !hasAvailableModel) return false
    const target = resolveRewriteTarget(persistedSDKMessages, request.userMessageUuid)
    if (!target) {
      toast.error('修改重发失败', { description: '在当前已加载的历史里找不到这条消息，请刷新会话后重试' })
      return false
    }
    // 安全判据（会话空闲 / 历史窗口边界）见 resolveRewriteSubmitBlock
    const blocked = resolveRewriteSubmitBlock({
      sessionActive: runtimeSwitchInFlightRef.current || streaming || backgroundWaiting || Boolean(streamState?.stopping),
      hasEarlierHistory: historyHasMore,
      target,
    })
    if (blocked) {
      const message = REWRITE_SUBMIT_BLOCK_MESSAGES[blocked]
      toast.error(message.title, { description: message.description })
      return false
    }
    const finalMessage = `${request.preservedPrefix ? `${request.preservedPrefix}\n\n` : ''}${request.text.trim()}`.trim()
    if (!finalMessage) return false

    setRewindRequest({
      target: target.kind === 'rewind' ? { kind: 'message', messageUuid: target.rewindToAssistantUuid } : { kind: 'session-start' },
      intent: 'edit-resend', draft: finalMessage, resendText: finalMessage, retryDraft: request.text.trim(), draftId: request.userMessageUuid,
      scope: { targetId: coreTarget.currentId, generation: coreTarget.generation },
    })
    return false
  }, [backgroundWaiting, hasAvailableModel, messagesLoaded, persistedSDKMessages, sessionId, streaming, streamState?.stopping, coreTarget])

  /** 重试：在当前会话中重新发送最后一条用户消息（不截断历史，追加新一轮） */
  const handleRetry = React.useCallback((): void => {
    const lastUserMessage = [...persistedSDKMessages]
      .reverse()
      .map(getUserTextFromSDKMessage)
      .find((text): text is string => text !== null)
    if (!lastUserMessage) return
    sendUserMessageInCurrentSession(lastUserMessage)
  }, [persistedSDKMessages, sendUserMessageInCurrentSession])

  /**
   * 「重新生成」是否可用：存在最后一条用户输入消息即可（无锚点时会走「清空整段对话」）。
   */
  const canRegenerateLastTurn = React.useMemo(
    () => resolveRegenerateTarget(persistedSDKMessages) !== undefined,
    [persistedSDKMessages],
  )

  /** 在新对话继续：创建新会话 + 切换 tab + 使用 &session 引用旧会话 */
  const handleRetryInNewSession = React.useCallback(async (): Promise<void> => {
    if (!agentChannelId) return

    try {
      const meta = await window.electronAPI.createAgentSession(
        undefined, agentChannelId, currentWorkspaceId || undefined,
      )
      setAgentSessions((prev) => upsertAgentSession(prev, meta))

      // 切换到新会话 tab
      openSession('agent', meta.id, meta.title)

      // 发送引用旧会话的默认提示词，并通过 mentionedSessionIds 触发结构化会话引用注入
      const prompt = `请读取 &session:${sessionId} 的历史，然后从上个会话停止的位置继续。`
      requestFollow(meta.id)
      const streamStartedAt = Date.now()

      // 初始化新会话流式状态
      setStreamingStates((prev) => {
        const map = new Map(prev)
        map.set(meta.id, {
          running: true,
          content: '',
          toolActivities: [],
          model: agentModelId || undefined,
          startedAt: streamStartedAt,
        })
        return map
      })

      window.electronAPI.sendAgentMessage({
        sessionId: meta.id,
        userMessage: prompt,
        channelId: agentChannelId,
        modelId: agentModelId || undefined,
        workspaceId: currentWorkspaceId || undefined,
        agentRuntime: meta.agentRuntime,
        mentionedSessionIds: [sessionId],
        startedAt: streamStartedAt,
        permissionModeOverride: permissionMode,
      }).catch(console.error)
    } catch (error) {
      console.error('[AgentView] 在新会话中重试失败:', error)
    }
  }, [sessionId, agentChannelId, agentModelId, currentWorkspaceId, openSession, setAgentSessions, setStreamingStates, permissionMode, requestFollow])

  /**
   * 分叉会话：从指定回复处重建一个独立的顶层会话并自动切换过去。
   *
   * 与「探索分支」是两件事：这里产出的是可独立续聊的新会话，
   * 用于源会话损坏时的救援重建、或换模型后接着往下做。
   */
  const handleFork = React.useCallback(async (upToMessageUuid: string): Promise<void> => {
    // 分叉只能用源会话同一渠道下的模型，否则新会话拿不到源会话的鉴权与配额。
    if (agentModelId && agentChannelId && sessionMetaChannelId && agentChannelId !== sessionMetaChannelId) {
      toast.error('分叉会话失败', {
        description: '分叉只能使用源会话同一渠道下的模型，请切回当前会话渠道后再试。',
      })
      return
    }
    const forkModelId = agentChannelId === sessionMetaChannelId ? agentModelId || undefined : undefined

    try {
      const meta = await window.electronAPI.forkAgentSession({
        sessionId,
        upToMessageUuid,
        modelId: forkModelId,
      })
      setAgentSessions((prev) => prev.some((item) => item.id === meta.id) ? prev : [meta, ...prev])
      // 切到新会话 Tab：分叉的用途就是接着用，不应留在原会话。
      openSession('agent', meta.id, meta.title)
      toast.success('已创建分叉会话', {
        description: meta.title,
      })
    } catch (error) {
      console.error('[AgentView] 分叉会话失败:', error)
      const rawMsg = error instanceof Error ? error.message : '未知错误'
      // SDK 偶尔会因为 sidechain/消息归属问题抛 "not found in session"，
      // 这里给出更可操作的中文提示，而不是把 SDK 内部英文报错直接透传给用户
      const friendlyDesc = /not found in session/i.test(rawMsg)
        ? '该消息无法作为分叉起点（可能属于子代理执行过程或已被清理）。请选择主对话中的其他消息再试。'
        : rawMsg
      toast.error('分叉会话失败', {
        description: friendlyDesc,
      })
    }
  }, [sessionId, agentChannelId, agentModelId, sessionMetaChannelId, openSession, setAgentSessions])

  /** 从回复节点创建 Pi `/tree` 探索分支，在当前主线的右侧工作区并行继续，不离开主线。 */
  const handleExplore = React.useCallback(async (upToMessageUuid: string): Promise<void> => {
    if (sessionAgentRuntime !== 'pi') {
      toast.info('探索分支目前仅支持 Pi Agent 会话')
      return
    }
    try {
      const meta = await window.electronAPI.forkAgentSession({
        sessionId,
        upToMessageUuid,
        // 探索必须继承分叉点的渠道与模型，不受当前全局选择器影响。
        explorationSourceLabel: '这条 Agent 回复',
      })
      setAgentSessions((prev) => prev.some((item) => item.id === meta.id) ? prev : [meta, ...prev])
      // 分支成为父会话上下文内的顶栏 Tab：激活分支，并自动与父会话并排（焦点在分支）。
      openExplorationBranchTab(store, sessionId, { sessionId: meta.id, title: meta.title || '探索分支' }, { autoGroup: true })
      toast.success('已创建探索分支', {
        description: '分支继承此处之前的完整上下文；结论可带回主线。',
      })
    } catch (error) {
      console.error('[AgentView] 创建探索分支失败:', error)
      const rawMsg = error instanceof Error ? error.message : '未知错误'
      const friendlyDesc = /not found in session/i.test(rawMsg)
        ? '该消息无法作为探索起点（可能属于子代理执行过程或已被清理）。请选择主对话中的其他回复再试。'
        : rawMsg
      toast.error('创建探索分支失败', {
        description: friendlyDesc,
      })
    }
  }, [sessionId, sessionAgentRuntime, setAgentSessions, store])

  /** 回复操作栏两个分叉类动作的可用性：fork 面向所有 runtime，探索目前仅 Pi。 */
  const isExplorationBranch = !!sessionMeta?.explorationParentSessionId
  const { canFork, canExplore } = resolveForkActionAvailability({
    isBranch: isExplorationBranch,
    agentRuntime: sessionAgentRuntime,
  })

  /**
   * 快照回退：「回退」与「重新生成」共用同一弹窗，mode 决定确认后的动作。
   *
   * `targetUuid` 省略仅出现在 `regenerate`：首轮就失败、没有可保留锚点，
   * 此时主进程会清空整段对话（而不是截断到某个点）。
   */
  const [rewindRequest, setRewindRequest] = React.useState<{
    target: RewindTarget
    intent: RewindDialogIntent
    draft?: string
    resendText?: string
    retryDraft?: string
    draftId?: string
    scope: { targetId: string; generation: number }
  } | null>(null)
  const rewindScope = rewindRequest?.scope
  const rewindClient = React.useMemo<RewindClient>(() => ({
    prepare: (input) => window.electronAPI.prepareRewind(input, rewindScope),
    execute: (input) => window.electronAPI.executeRewind(input, rewindScope),
    undo: (input) => window.electronAPI.undoRewind(input, rewindScope),
  }), [rewindScope])
  const [rewindResend, setRewindResend] = React.useState<{
    input: import('@profer/shared').SubmitAfterRewindInput
    text: string; targetId: string; coreId?: string
    status: 'pending' | 'failed' | 'dispatch-unknown'
  } | null>(null)
  const rewindResendInFlight = React.useRef(false)
  /**
   * 回退+重发在途时，截断后的权威窗口可能短暂为空
   * （重新生成/修改重发落在会话起点时必然如此：先截断为空，再追加新消息）。
   * 这段时间不能按「新会话」渲染欢迎页和居中输入框，否则会闪一帧空态、输入框跳位。
   * 新消息或流式一开始即解除；重发失败、超时或切换会话也会解除，回到真实空态。
   */
  const [rewindAwaitingFirstMessage, setRewindAwaitingFirstMessage] = React.useState(false)
  React.useEffect(() => {
    if (!rewindAwaitingFirstMessage) return
    if (streaming || conversationRunState.streaming || persistedSDKMessages.length > 0 || (liveMessages?.length ?? 0) > 0) {
      setRewindAwaitingFirstMessage(false)
      return
    }
    if (rewindResend && rewindResend.status !== 'pending') { setRewindAwaitingFirstMessage(false); return }
    const timer = setTimeout(() => setRewindAwaitingFirstMessage(false), 8_000)
    return () => clearTimeout(timer)
  }, [rewindAwaitingFirstMessage, streaming, conversationRunState.streaming, persistedSDKMessages, liveMessages, rewindResend])
  React.useEffect(() => { setRewindAwaitingFirstMessage(false) }, [sessionId])
  const submitCommittedRewind = React.useCallback(async (submission: NonNullable<typeof rewindResend>, statusOnly = false) => {
    const current = store.get(coreTargetsAtom)
    if (submission.input.sessionId !== sessionId || rewindResendInFlight.current || current.currentId !== submission.targetId || current.targets.find(item => item.id === current.currentId)?.coreId !== submission.coreId) return
    rewindResendInFlight.current = true
    setRewindResend({ ...submission, status: 'pending' })
    try {
      const result = await window.electronAPI.submitAfterRewind({ ...submission.input, statusOnly }, { targetId: current.currentId, generation: current.generation })
      setRewindResend(result.status === 'accepted' ? null : { ...submission, status: result.status })
      if (result.error && store.get(coreTargetsAtom).generation === current.generation) toast.error('已回退，但重发未启动；草稿已保留', { description: result.error.message })
    } catch (error) {
      setRewindResend({ ...submission, status: 'dispatch-unknown' })
      if (store.get(coreTargetsAtom).generation === current.generation) toast.error('已回退，重发受理未确认；草稿已保留', { description: String(error) })
    } finally {
      rewindResendInFlight.current = false
    }
  }, [store, sessionId])
  const [recoveryList, setRecoveryList] = React.useState<import('@profer/shared').CoreRewindRecoverySummary[] | null>(null)
  const recoveryScope = React.useMemo(() => ({ targetId: coreTarget.currentId, generation: coreTarget.generation }), [coreTarget.currentId, coreTarget.generation])
  const loadRewindRecoveries = React.useCallback(async () => {
    try {
      const records = await window.electronAPI.listRewindRecoveries(sessionId, recoveryScope)
      if (store.get(coreTargetsAtom).generation === recoveryScope.generation) setRecoveryList(records)
    } catch (error) {
      if (store.get(coreTargetsAtom).generation === recoveryScope.generation) toast.error('无法读取回退记录', { description: String(error) })
    }
  }, [sessionId, recoveryScope, store])
  React.useEffect(() => { setRecoveryList(null) }, [sessionId, recoveryScope])
  const recoveryClient = React.useMemo<RewindClient>(() => ({ ...rewindClient, undo: input => window.electronAPI.undoRewind(input, recoveryScope) }), [rewindClient, recoveryScope])
  const [graphDialogOpen, setGraphDialogOpen] = React.useState(false)
  const [graphRefreshVersion, setGraphRefreshVersion] = React.useState(0)

  const handleRewindRequest = React.useCallback((assistantMessageUuid: string): void => {
    setRewindRequest({ target: { kind: 'message', messageUuid: assistantMessageUuid }, intent: 'rewind',
      scope: { targetId: coreTarget.currentId, generation: coreTarget.generation } })
  }, [coreTarget])

  /**
   * 重新生成最后一轮：截断最后一轮（一问一答）后重发该用户消息；
   * 首轮就失败时没有锚点，改为清空整段对话后重发。
   *
   * 唯一入口是最新一轮错误卡片的「重试」（用户消息下的重新生成按钮已移除，改走「修改重发」）。
   * 复用回退能力完成截断（含文件快照恢复），所以需要确认弹窗。
   */
  const handleRegenerateLastTurn = React.useCallback((): void => {
    if (streaming || backgroundWaiting) return
    const target = resolveRegenerateTarget(persistedSDKMessages)
    if (!target) {
      toast.info('暂不支持重新生成', {
        description: '当前会话里没有可重发的用户消息。',
      })
      return
    }
    setRewindRequest({
      target: target.kind === 'rewind' ? { kind: 'message', messageUuid: target.rewindToAssistantUuid } : { kind: 'session-start' },
      intent: 'regenerate', draft: target.userMessage, resendText: target.userMessage,
      draftId: ([...persistedSDKMessages].reverse().find(message => getUserTextFromSDKMessage(message) !== null) as { uuid?: string } | undefined)?.uuid,
      scope: { targetId: coreTarget.currentId, generation: coreTarget.generation },
    })
  }, [persistedSDKMessages, streaming, backgroundWaiting, coreTarget])

  const handleRewindCommitted = React.useCallback((result: RewindResult): void => {
    const request = rewindRequest
    if (!request) return
    const selected = store.get(coreTargetsAtom)
    if (selected.currentId !== request.scope.targetId || selected.generation !== request.scope.generation) return
    if (result.status !== 'committed') {
      toast.error('回退未完成', { description: `执行状态：${result.status}` })
      return
    }
    if (result.conversation) {
      // Core 已提交截断：保留当前窗口继续显示（不清缓存、不丢滚动位置），
      // 只作废携带旧 revision 的在途读取；随后的 refresh 用权威窗口原地替换，
      // 不再整页重载。截断提示由刷新后的权威窗口自然体现。
      payloadHistory.controller.discardStaleReadsAfterRewind()
      if (request.resendText) setRewindAwaitingFirstMessage(true)
      setLiveMessagesMap((prev) => {
        if (!prev.has(sessionId)) return prev
        const next = new Map(prev)
        next.delete(sessionId)
        return next
      })
    }
    setRewindRequest(null)
    if (request.intent === 'edit-resend') setEditingUserMessageUuid(null)
    if (request.resendText) {
      if (!supportsRewindReceipts) sendUserMessageInCurrentSession(request.resendText, request.retryDraft ?? request.resendText)
      else if (!request.draftId || !result.recoveryId) {
        setInputContent(request.retryDraft ?? request.resendText)
        setInputHtmlContent('')
        toast.error('已回退，但未取得重发所需的原文或恢复身份；草稿已保留')
      } else {
        void submitCommittedRewind({
          input: { sessionId, planId: result.planId, recoveryId: result.recoveryId, requestId: result.recoveryId, submissionId: crypto.randomUUID(),
            draftId: request.draftId, editedText: request.intent === 'edit-resend' ? request.resendText : undefined,
            channelId: agentChannelId ?? undefined, modelId: agentModelId ?? undefined },
          text: request.retryDraft ?? request.resendText, targetId: selected.currentId,
          coreId: selected.targets.find(item => item.id === selected.currentId)?.coreId, status: 'pending',
        })
      }
    }
    if (request.intent === 'rewind') toast.success('已回退对话')
    store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
    store.set(agentMessageRefreshAtom, (prev) => {
      const map = new Map(prev); map.set(sessionId, (prev.get(sessionId) ?? 0) + 1); return map
    })
    store.set(agentDiffRefreshVersionAtom, (prev) => {
      const map = new Map(prev); map.set(sessionId, (prev.get(sessionId) ?? 0) + 1); return map
    })
    // 非 Git 目录的写入记录是渲染层内存累积（tool_result 时 upsert），没有权威来源可重扫；
    // 不在这里按回退结果剔除，就会出现「文件已经删了，面板还写着新建」。
    store.set(agentNonGitFileChangesAtom, (prev) => {
      const current = prev.get(sessionId)
      if (!current?.length) return prev
      const next = dropRewoundSessionFileChanges(current, result.files)
      if (next.length === current.length) return prev
      const map = new Map(prev)
      map.set(sessionId, next)
      return map
    })
  }, [rewindRequest, sendUserMessageInCurrentSession, sessionId, setLiveMessagesMap, payloadHistory.controller, store, supportsRewindReceipts, submitCommittedRewind, agentChannelId, agentModelId, setInputContent, setInputHtmlContent, setRewindAwaitingFirstMessage])

  const handleRewindError = React.useCallback((error: Error): void => {
    toast.error(rewindRequest?.intent === 'regenerate' ? '重新生成失败' : rewindRequest?.intent === 'edit-resend' ? '修改重发失败' : '回退失败', { description: error.message })
  }, [rewindRequest])

  // 父会话与右侧探索分支会同时挂载；快捷键只归当前可见工作面，避免一次停止两个并行 run。
  React.useEffect(() => {
    const handler = (): void => {
      if (ownsGlobalShortcuts && (streaming || backgroundWaiting)) handleStop()
    }
    window.addEventListener('profer:stop-generation', handler)
    return () => window.removeEventListener('profer:stop-generation', handler)
  }, [backgroundWaiting, handleStop, ownsGlobalShortcuts, streaming])

  // Cmd+L 也只聚焦当前可见会话自己的输入框，不能命中 DOM 中更早出现的父输入框。
  React.useEffect(() => {
    const handler = (): void => {
      if (!ownsGlobalShortcuts) return
      const conversation = document.querySelector<HTMLElement>(`[data-agent-session-id="${sessionId}"]`)
      conversation?.querySelector<HTMLElement>('[data-input-mode="agent"] .ProseMirror')?.focus()
    }
    window.addEventListener('profer:focus-input', handler)
    return () => window.removeEventListener('profer:focus-input', handler)
  }, [ownsGlobalShortcuts, sessionId])

  // 待发送附件按 sessionId 保存在 atom 中，切换标签会卸载 AgentView，但不能释放
  // ObjectURL 或删除 base64 缓存；否则返回该会话时缩略图会指向已撤销的 blob URL，
  // 发送也会因缓存丢失而失败。删除/归档会话时由 LeftSidebar.cleanupMapAtoms 统一清理。

  const allAskUserRequests = useAtomValue(allPendingAskUserRequestsAtom)
  const allExitPlanRequests = useAtomValue(allPendingExitPlanRequestsAtom)
  const hasBannerOverlay =
    (allAskUserRequests.get(sessionId)?.length ?? 0) > 0 ||
    (allExitPlanRequests.get(sessionId)?.length ?? 0) > 0

  // ===== 预览快捷键（Tab 化：打开/聚焦当前文件的预览 Tab） =====
  const previewFileMap = useAtomValue(previewFileMapAtom)

  const togglePreviewPanel = React.useCallback(() => {
    const file = previewFileMap.get(sessionId)
    if (!file) return
    openFilePreviewTabForSession(sessionId, file)
  }, [previewFileMap, sessionId])

  React.useEffect(() => {
    if (!ownsGlobalShortcuts) return
    return registerShortcut('toggle-preview-panel', togglePreviewPanel)
  }, [ownsGlobalShortcuts, togglePreviewPanel])

  const hasTextInput = hasInputDraft
  const isCompacting = streamState?.isCompacting ?? false
  // 回合结束建议只在输入框可用、当前空闲时显示；Plan 模式仍走原来的建议条。
  const activeTurnSuggestion = turnSuggestion && !isPlanMode && !streaming && !coreConnectionLost && !isCompacting && agentChannelId !== null && hasAvailableModel
    ? turnSuggestion
    : null
  const canSend = !runtimeSwitchInFlight && messagesLoaded && (hasTextInput || pendingFiles.length > 0 || !!suggestion || !!activeTurnSuggestion) && agentChannelId !== null && hasAvailableModel && (!streaming || hasTextInput) && !isCompacting && !streamState?.stopping
  const voiceDictationEnabled = useAtomValue(voiceDictationEnabledAtom)
  const composerToolbarPreferences = useAtomValue(composerToolbarPreferencesAtom)
  useLoadVoiceDictationSettings()

  const taskGraphEnabled = Boolean(
    !isExplorationBranch
    && sessionBoundPreset
    && !isAgentPresetToolGroupDisabled(sessionBoundPreset.disabledToolGroups, 'task-graph'),
  )

  /** 合并控件：思考模式开关走全局设置，与原有 popover 保持同一条写入路径。 */
  const handleToggleAgentThinking = React.useCallback((): void => {
    const next = agentThinking?.type === 'adaptive'
      ? { type: 'disabled' as const }
      : { type: 'adaptive' as const }
    setAgentThinking(next)
    updateComposerSettings({ agentThinking: next })
  }, [agentThinking, setAgentThinking])

  /** 档位 / 强度写入后回写会话列表，避免弹层仍显示旧值。 */
  const handleReasoningSessionUpdated = React.useCallback((updated: AgentSessionMeta): void => {
    setAgentSessions((sessions) => sessions.map((session) => (
      session.id === updated.id ? updated : session
    )))
  }, [setAgentSessions])

  const inputToolbarItems = React.useMemo<ComposerToolbarItem[]>(() => {
    const items: ComposerToolbarItem[] = [
    {
      key: 'model',
      node: (
        <AgentModelReasoningPicker
          sessionId={sessionId}
          sessionMeta={sessionMeta}
          capability={sessionAgentRuntime === 'pi' ? piReasoningCapability : undefined}
          capabilityLoading={sessionAgentRuntime === 'pi' && reasoningCapabilityLoading}
          presetEffort={sessionBoundPreset?.effort}
          globalEffort={globalEffort}
          agentThinking={agentThinking}
          onToggleThinking={handleToggleAgentThinking}
          running={streaming || backgroundWaiting}
          onSessionUpdated={handleReasoningSessionUpdated}
          thinkingExpanded={thinkingExpanded}
          onThinkingExpandedChange={setThinkingExpanded}
          externalSelectedModel={externalSelectedModel}
          channelsOverride={usesCoreCatalog ? remoteChannels : undefined}
          onModelSelect={(option) => {
            if (usesCoreCatalog) {
              const updatedChannelIds = nextAgentChannelIdsAfterModelSelect(agentChannelIds, option.channelId, sessionAgentRuntime)
              if (updatedChannelIds !== agentChannelIds) setAgentChannelIds(updatedChannelIds)
              setDefaultChannelId(option.channelId)
              setDefaultModelId(option.modelId)
              updateAgentComposerModel(sessionId, option.channelId, option.modelId).then(updated => {
                setSessionChannelMap(prev => new Map(prev).set(sessionId, updated.channelId ?? option.channelId))
                setSessionModelMap(prev => new Map(prev).set(sessionId, updated.modelId ?? option.modelId))
                setAgentSessions(prev => prev.map(item => item.id === sessionId ? updated : item))
              }).catch(error => toast.error(error instanceof Error ? error.message : '模型选择保存失败'))
            } else handleModelSelect(option)
          }}
          filterChannelIds={sessionAgentRuntime === 'pi' ? undefined : effectiveAgentChannelIds}
          preferredProtocol={sessionAgentRuntime === 'pi' ? 'openai' : 'anthropic'}
          strictProtocolFilter
          runtime={sessionAgentRuntime}
        />
      ),
    },
    {
      key: 'runtime',
      node: (
        <AgentRuntimeSelector
          runtime={sessionAgentRuntime}
          locked={!canSelectAgentSessionRuntime(sessionMeta)}
          disabled={streaming || backgroundWaiting || runtimeSwitchInFlight}
          onChange={handleAgentRuntimeChange}
        />
      ),
    },
    { key: 'permission-mode', node: <PermissionModeSelector sessionId={sessionId} presetPermissionMode={sessionBoundPreset?.permissionMode} persistedRevision={sessionMeta?.revision} composerTool /> },
    { key: 'preset', node: <PresetSelector sessionId={sessionId} persistedPresetId={sessionMeta?.presetId} persistedPresetReference={sessionMeta?.presetReference} persistedRevision={sessionMeta?.revision} workspaceSlug={workspaceSlug ?? undefined} open={presetMenuOpen} onOpenChange={setPresetMenuOpen} onManagePresets={openWorkspacePresets}
      turnResources={turnResources} onTurnResourcesChange={setTurnResources} /> },
    ...(voiceDictationEnabled ? [{ key: 'speech', node: <SpeechButton composerTool /> }] : []),
    {
      key: 'attach',
      node: (
        <AttachMenuButton
          onAttachFile={handleOpenFileDialog}
          onAttachFolder={handleAttachFolder}
        />
      ),
    },
    // Fast Mode 保留会话/请求层能力，但不在输入工具栏暴露切换入口。
    ...(contextStatus ? [{
      key: 'context-usage',
      node: (
        <ContextUsageBadge
          key={sessionId}
          {...contextStatus}
          isCompacting={isCompacting}
          isProcessing={streaming || backgroundWaiting}
          planQuotaChannelId={planQuotaChannelId}
          onCompact={handleCompact}
          composerTool
        />
      ),
    }] : []),
    ...(taskGraphEnabled ? [{
      key: 'graph',
      node: <ToolbarGraphButton sessionId={sessionId} onClick={() => { setGraphDialogOpen(true); setGraphRefreshVersion(v => v + 1) }} />,
    }] : []),
  ]
    return createAgentComposerToolbarItems(items, composerToolbarPreferences)
  }, [
    agentChannelIds,
    sessionAgentRuntime,
    externalSelectedModel,
    handleModelSelect,
    handleAgentRuntimeChange,
    sessionId,
    agentThinking,
    piReasoningCapability,
    sessionMeta,
    setAgentThinking,
    agentModelId,
    handleToggleAgentThinking,
    handleReasoningSessionUpdated,
    reasoningCapabilityLoading,
    globalEffort,
    thinkingExpanded,
    setThinkingExpanded,
    handleOpenFileDialog,
    handleAttachFolder,
    contextStatus,
    planQuotaChannelId,
    isCompacting,
    streaming,
    backgroundWaiting,
    runtimeSwitchInFlight,
    handleCompact,
    presetMenuOpen,
    turnResources,
    setTurnResources,
    workspaceSlug,
    openWorkspacePresets,
    sessionBoundPreset,
    taskGraphEnabled,
    voiceDictationEnabled,
    composerToolbarPreferences,
  ])

  const inputTrailingNode = (streaming || streamState?.stopping) ? (
    <AgentComposerToolTrigger
      label="停止 Agent"
      tooltip={<>停止 Agent<br />{getAcceleratorDisplay(getActiveAccelerator('stop-generation'))}</>}
      state="destructive"
      className="hover:!text-[hsl(0,75%,55%)] hover:!bg-[var(--stop-hover-bg)]"
      onClick={handleStop}
    >
      <Square className="size-[16px]" fill="currentColor" strokeWidth={0} />
    </AgentComposerToolTrigger>
  ) : (
    <AgentSendButton
      canSend={canSend}
      sendWithCmdEnter={sendWithCmdEnter}
      onToggleSendWithCmdEnter={handleToggleSendWithCmdEnter}
      onSend={() => { void handleSend() }}
    />
  )

  // 新会话（空会话）：欢迎语与输入框一起垂直居中，而不是让输入框贴底
  // 回退+重发在途时窗口可能暂时为空，此时按普通会话渲染，避免闪一帧新会话欢迎页。
  const isEmptySession = messagesLoaded
    && !streaming
    && !conversationRunState.streaming
    && !(streamState?.backgroundWaiting ?? false)
    && !rewindAwaitingFirstMessage
    && persistedSDKMessages.length === 0
    && (liveMessages?.length ?? 0) === 0

  // 输入卡片：底部贴边布局与居中欢迎布局共用同一份结构
  const composerStack = (
    <div className="composer-stack">
            <BackgroundTaskControls sessionId={sessionId} remote={isRemoteCore} />
            <div
              ref={composerCardRef}
              className={cn(
                'agent-input-surface relative z-10 rounded-[24px] border-[0.5px] border-border bg-background/70 backdrop-blur-sm transition-[background-color,border-color,box-shadow] duration-200 [.composer-stack:has(.service-rail)_&]:-mt-5',
                (isPlanMode || isPermissionPlanMode) && !isDragOver && 'plan-mode-border',
                isDragOver && 'border-[2px] border-dashed border-[#2ecc71] bg-[#2ecc71]/[0.03]'
              )}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
            >
              {/* 手写板：卡片内部的一块区域，笔一点输入框就展开 */}
              {PEN_INK_ENABLED ? (
                <PenInkLayerSafe
                  containerRef={composerCardRef}
                  onText={handleInkText}
                />
              ) : null}

            {(isPlanMode || isPermissionPlanMode) && !isDragOver && <PlanModeDashedBorder />}
            {/* 无 Agent 渠道 / 会话绑定失效 / 无可用模型提示 */}
            {bindingState !== null && bindingState !== 'ok' && (
              <div className="flex items-center gap-2 px-4 py-2 text-sm text-amber-600 dark:text-amber-400">
                <Settings size={14} />
                <span>
                  {bindingState === 'unbound' && unboundModelHint}
                  {bindingState === 'channel_missing' && '该会话绑定的渠道已被删除'}
                  {bindingState === 'channel_disabled' && '该会话绑定的渠道已停用'}
                  {bindingState === 'model_unavailable' && '该会话绑定的模型不可用'}
                </span>
                <button
                  type="button"
                  className="text-xs underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => {
                    if (canRepairBinding) requestModelSelectorOpen(sessionId)
                    else setSettingsOpen(true)
                  }}
                >
                  {canRepairBinding ? '重新选择模型' : '前往设置'}
                </button>
              </div>
            )}

            {/* 附件 Chip（引用已内联进正文，见输入框里的 [n] 胶囊） */}
            {pendingFiles.length > 0 && (
              <div className="flex flex-wrap gap-2 px-3 pt-2.5 pb-1.5">
                {pendingFiles.map((file) => (
                  <AttachmentPreviewItem
                    key={file.id}
                    filename={file.filename}
                    mediaType={file.mediaType}
                    previewUrl={file.previewUrl}
                    onRemove={() => handleRemoveFile(file.id)}
                    onClick={file.filename.startsWith('clipboard-') ? () => handleClipboardPreview(file) : undefined}
                  />
                ))}
              </div>
            )}

            {/* 建议新开会话：命中轮数阈值或上下文告警线时出现，点击触发交接 */}
            <HandoffSuggestion sessionId={sessionId} />
            {resourceSummary && <div className="flex min-w-0 items-center gap-2 px-3 pt-1 text-xs text-muted-foreground">
              <span className="truncate" title={resourceSummary}>{resourceSummary}</span>
              <Button size="icon-sm" variant="ghost" className="shrink-0" onClick={() => setTurnResources({})} aria-label="取消本次资源限制" title="取消本次资源限制">
                <X />
              </Button>
            </div>}

            <AgentMessageQueue
              items={queuedMessages}
              canSendNow={canInsertQueuedNow}
              sendNowLabel={sendQueuedNowLabel}
              paused={queuePaused}
              onResume={handleResumeQueue}
              onSendNow={handleSendQueuedNow}
              onRecall={handleRecallQueuedMessage}
              onRemove={handleRemoveQueuedMessage}
              onMove={handleMoveQueuedMessage}
            />

            {/* Agent 建议提示 */}
            {suggestion && !streaming && (
              <div className="px-3 pt-2.5 pb-1.5">
                <button
                  type="button"
                  className="group flex items-start gap-2 w-full rounded-lg border border-dashed border-primary/30 bg-primary/[0.03] px-3 py-2.5 text-left text-sm transition-colors hover:border-primary/50 hover:bg-primary/[0.06]"
                  onClick={() => { void handleSend() }}
                >
                  <Sparkles className="size-4 shrink-0 mt-0.5 text-primary/60 group-hover:text-primary/80" />
                  <span className="flex-1 min-w-0 text-foreground/80 group-hover:text-foreground line-clamp-3">{suggestion}</span>
                  <X
                    className="size-3.5 shrink-0 mt-0.5 text-muted-foreground/40 hover:text-foreground transition-colors"
                    onClick={(e) => {
                      e.stopPropagation()
                      setPromptSuggestions((prev) => {
                        if (!prev.has(sessionId)) return prev
                        const map = new Map(prev)
                        map.delete(sessionId)
                        return map
                      })
                    }}
                  />
                </button>
              </div>
            )}

            {coreSnapshotLoaded && ownsCoreResources(coreTarget) && catalogTransient && (
              <div role="status" className="mx-3 mb-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {catalogStatus === 'starting' ? '内核启动中，正在准备会话与模型…' : '正在恢复内核连接…'}
              </div>
            )}
            {coreConnectionLost && (
              <div className="mx-3 mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                当前 Core 未连接，正在等待内核恢复；恢复后会自动继续，无需重新选择预设。
              </div>
            )}
            <RichTextInput
              ref={richTextInputRef}
              onEditorReady={setComposerReady}
              value={inputContent}
              onChange={setInputContent}
              onDraftPresenceChange={setHasInputDraft}
              onSubmit={stableSubmit}
              onPasteFiles={handlePasteFiles}
              onPasteLongText={handlePasteLongText}
              longTextPasteThreshold={longTextPasteAsAttachmentEnabled ? LONG_TEXT_ATTACHMENT_THRESHOLD : undefined}
              placeholder={
                activeTurnSuggestion ?? (
                  coreConnectionLost
                    ? '当前 Core 未连接，正在等待内核恢复...'
                    : isCompacting
                      ? '正在压缩上下文，完成后可继续对话...'
                      : agentChannelId && hasAvailableModel
                        ? sendWithCmdEnter
                          ? '输入消息... (⌘/Ctrl+Enter 发送，Enter 换行，@ 引用文件，/ 调用 Skill，# 调用 MCP，& 引用会话)'
                          : '输入消息... (Enter 发送，Shift+Enter 换行，@ 引用文件，/ 调用 Skill，# 调用 MCP，& 引用会话)'
                        : !usesCoreCatalog && channelsLoadError
                          ? '渠道配置加载失败，请在设置 → 模型配置中重试'
                          : bindingState === null
                            ? '正在加载渠道...'
                            : bindingState === 'unbound'
                              ? '请先在设置中选择 Agent 供应商'
                              : bindingState === 'channel_missing' || bindingState === 'channel_disabled'
                                ? '该会话绑定的渠道已失效，请重新选择模型'
                                : '该会话绑定的模型不可用，请重新选择模型'
                )
              }
              suggestionActive={!!activeTurnSuggestion}
              suggestion={activeTurnSuggestion}
              onAcceptSuggestion={clearTurnSuggestion}
              onDismissSuggestion={clearTurnSuggestion}
              disabled={coreConnectionLost || !agentChannelId || !hasAvailableModel}
              autoFocusTrigger={sessionId}
              collapsible
              enableMentions
              workspacePath={sessionPath}
              workspaceId={currentWorkspaceId}
              workspaceSlug={workspaceSlug}
              sessionId={sessionId}
              attachedDirs={workspaceMentionPaths}
              sessionAttachedDirs={sessionMentionPaths}
              htmlValue={inputHtmlContent}
              onHtmlChange={setInputHtmlContent}
              sendWithCmdEnter={sendWithCmdEnter}
            />

            {/* Footer 工具栏 — 容器变窄时尾部按钮自动折叠进「更多」Popover */}
              <ComposerToolbar items={inputToolbarItems} trailing={<><TaskHistoryButton sessionId={sessionId} />{inputTrailingNode}</>} />
            </div>

    </div>
  )

  return (
    <>
    <QuoteSourceMarkers
      sessionId={sessionId}
      version={quoteMarkerVersion}
      getQuotes={getVisibleQuoteSelections}
    />
    <AgentSessionProvider sessionId={sessionId}>
    <AgentHistoryContext.Provider value={payloadHistory}>
    <SentWorkContext.Provider value={sentWork}>
      <div
        ref={minimapHostRef}
        className="relative flex h-full min-h-0 min-w-0 w-full flex-1"
        style={RAIL_INSET_STYLE}
      >
      <div data-profer-navigation-region="conversation" data-agent-session-id={sessionId} tabIndex={-1} className="agent-conversation relative flex h-full min-h-0 min-w-0 w-full flex-1 flex-col">
        <div className="shrink-0">
          {!standalone && <AgentHeader sessionId={sessionId} />}
        </div>
        {!delegationRuntimeDisplay?.visible && (observedActivity === 'unknown' || (observedActivity === 'active' && !ownerStreaming && !backgroundWaiting)) && (
          <div role="status" className="shrink-0 px-3 py-1 text-xs text-muted-foreground">
            {observedActivity === 'active' ? 'Agent 运行中' : '运行状态待确认'}
          </div>
        )}
        {delegationRuntimeDisplay && <div className="shrink-0"><DelegationRuntimeBar display={delegationRuntimeDisplay} /></div>}
        {/* 探索分支：来源标注 + 带回主线（原侧面板分支条，随分支 Tab 化迁入）。
            独立会话窗口没有父会话 Tab，避免把引用写进本窗口的临时草稿。 */}
        {!standalone && isExplorationBranch && <ExplorationBranchBar branchSessionId={sessionId} />}
        <div className="shrink-0">
          <GoalStatusBar sessionId={sessionId} />
        </div>
        <GoalStatusDialog sessionId={sessionId} open={goalStatusOpen} onOpenChange={setGoalStatusOpen} />
        <AlertDialog open={Boolean(pendingGoalReplacement)} onOpenChange={(open) => { if (!open && !replacingGoal) setPendingGoalReplacement(null) }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>归档当前 Goal 并开始新目标？</AlertDialogTitle>
              <AlertDialogDescription>
                当前目标「{pendingGoalReplacement?.previous.goal}」尚未完成（{pendingGoalReplacement ? GOAL_STATUS_LABELS[pendingGoalReplacement.previous.status] : ''}）。确认后会先停止并归档当前目标与轮次历史，再沿用此会话上下文执行「{pendingGoalReplacement?.goal}」。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={replacingGoal}>保留当前目标</AlertDialogCancel>
              <AlertDialogAction disabled={replacingGoal || pendingGoalReplacement?.previous.status === 'stopping'} onClick={(event) => {
                event.preventDefault()
                if (!pendingGoalReplacement || replacingGoal) return
                const pending = pendingGoalReplacement
                setReplacingGoal(true)
                void startGoalWithReplacement(window.electronAPI, sessionId, pending, pending.previous.id).then((result) => {
                  if (result.state) setCurrentGoal(result.state)
                  setPendingGoalReplacement(null)
                  clearComposer()
                  toast.success('旧 Goal 已归档，新 Goal 已启动')
                }).catch((error) => {
                  toast.error('Goal 替换失败', { description: error instanceof Error ? error.message : String(error) })
                }).finally(() => setReplacingGoal(false))
              }}>{replacingGoal ? '正在归档并启动…' : '归档并开始新目标'}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {payloadHistory.error && <div role="alert" className="px-3 py-2 text-xs text-destructive">{payloadHistory.error} <button type="button" className="underline" onClick={() => { void payloadHistory.controller.refresh() }}>重试</button></div>}
        {/* 消息区域（空会话时仅隐藏，欢迎语与输入框由下方居中容器承载） */}
        <AgentMessages
          minimapHostRef={minimapHostRef}
          sessionId={sessionId}
          sessionModelId={agentModelId || undefined}
          agentRuntime={sessionAgentRuntime}
          messagesLoaded={messagesLoaded}
          persistedSDKMessages={persistedSDKMessages}
          streaming={conversationRunState.streaming}
          observedActivity={observedActivity}
          runStartedAtFallback={conversationRunState.startedAt ?? delegationFallbackStartedAt}
          streamState={streamState}
          runningDelegationCount={runningDelegationCount}
          liveMessages={liveMessages}
          sessionPath={sessionPath}
          attachedDirs={allAttachedDirs}
          stoppedByUser={stoppedByUser}
          streamError={agentError}
          onRetry={handleRetry}
          onRetryInNewSession={standalone ? undefined : handleRetryInNewSession}
          onRegenerateLastTurn={canRegenerateLastTurn ? handleRegenerateLastTurn : undefined}
          onEditUserMessage={handleEditUserMessage}
          onSubmitEditUserMessage={handleSubmitEditUserMessage}
          onCancelEditUserMessage={handleCancelEditUserMessage}
          editingUserMessageUuid={editingUserMessageUuid}
          onFork={!standalone && canFork ? handleFork : undefined}
          onExplore={!standalone && canExplore ? handleExplore : undefined}
          onRewind={handleRewindRequest}
          onCompact={handleCompact}
          onLoadEarlierHistory={handleLoadEarlierHistory}
          historyMoreAvailable={historyHasMore}
          historyLoadingEarlier={historyLoading}
          explorationEnabled={!isExplorationBranch}
          hidden={isEmptySession}
        />

        {/* 权限请求横幅 */}
        <div className="shrink-0">
          <PermissionBanner sessionId={sessionId} onRequestStop={handleStop} />

          {/* AskUserQuestion 交互式问答横幅 */}
          <AskUserBanner sessionId={sessionId} onRequestStop={handleStop} />

          {/* ExitPlanMode 计划审批横幅 */}
          <ExitPlanModeBanner sessionId={sessionId} onRequestStop={handleStop} />

          {/* 模型主动提议建立 Goal：不阻塞当前轮，只等用户确认 */}
          <GoalProposalBanner sessionId={sessionId} />
        </div>

        {/* 输入区域 — 交互横幅显示时隐藏，由横幅替代。
            空会话与非空会话共用同一个容器元素：只切换 className，不让父链类型变化，
            否则发送第一条消息的瞬间 composerStack 整棵子树会被卸载重建
            （ProseMirror 实例、滚动位置、选区全部丢失）。 */}
        {!hasBannerOverlay && (
          <div
            className={cn(
              isEmptySession
                /* 新会话：欢迎语 + 输入框整体略低于中线；矮窗口自动收回顶部留白 */
                ? 'flex min-h-0 flex-1 flex-col items-center justify-center gap-5 px-4 pb-8 pt-[clamp(0px,calc(30vh-242px),8rem)]'
                /* 普通会话：上方留 8/12px 呼吸位，不把卡片圆角直接顶在滚动视口底边上 */
                : 'shrink-0 pt-2 pb-2.5 md:pt-3 md:pb-[18px]',
            )}
            data-input-mode="agent"
          >
            {/* 欢迎语只在空会话渲染；非空时占位为 null，不影响 composer 容器的位置与身份 */}
            {isEmptySession && <WelcomeEmptyState variant="inline" />}
            <div
              key="agent-composer"
              className="relative mx-auto w-full"
              style={{ maxWidth: `min(${chatContentWidth}px, 100%)` }}
            >
              <ComposerWidthGrip side="left" />
              <ComposerWidthGrip side="right" />
              <div className="px-2.5 md:px-[18px]">{composerStack}</div>
            </div>
          </div>
        )}
      </div>
      </div>
    </SentWorkContext.Provider>
    </AgentHistoryContext.Provider>
    </AgentSessionProvider>

    {/* 任务图悬浮画板 */}
    <Dialog open={graphDialogOpen} onOpenChange={setGraphDialogOpen}>
      <DialogContent className="w-[85vw] max-w-[1200px] h-[80vh] max-h-[850px] p-0 gap-0" hideClose={false}>
        <DialogTitle className="sr-only">任务图</DialogTitle>
        <ProjectGraphPanel refreshVersion={graphRefreshVersion} />
      </DialogContent>
    </Dialog>

    {supportsRewindReceipts && <div className="mx-2 my-1 text-xs">
      <button type="button" onClick={() => { if (recoveryList) setRecoveryList(null); else void loadRewindRecoveries() }}>
        {recoveryList ? '关闭回退记录' : '回退记录'}
      </button>
      {recoveryList && <RewindRecoveryPanel sessionId={sessionId} records={recoveryList} client={recoveryClient} onUndone={() => {
        if (store.get(coreTargetsAtom).generation !== recoveryScope.generation) return
        payloadHistory.controller.discardStaleReadsAfterRewind()
        store.set(agentMessageRefreshAtom, previous => new Map(previous).set(sessionId, (previous.get(sessionId) ?? 0) + 1))
        store.set(agentDiffRefreshVersionAtom, previous => new Map(previous).set(sessionId, (previous.get(sessionId) ?? 0) + 1))
        void loadRewindRecoveries()
      }} />}
    </div>}
    {rewindResend && rewindResend.input.sessionId === sessionId && rewindResend.targetId === coreTarget.currentId
      && rewindResend.coreId === coreTarget.targets.find(item => item.id === coreTarget.currentId)?.coreId && (
      <div className="mx-2 my-1 rounded border p-2 text-xs" role="status">
        <p>{rewindResend.status === 'pending' ? '对话已回退，正在确认重发…' : '对话已回退，草稿已保留。'}</p>
        <p className="max-h-20 overflow-auto whitespace-pre-wrap">{rewindResend.text}</p>
        {rewindResend.status === 'dispatch-unknown' && <button type="button" onClick={() => { void submitCommittedRewind(rewindResend, true) }}>查询同一重发提交</button>}
        {rewindResend.status !== 'pending' && <button type="button" onClick={() => {
          setInputContent(rewindResend.text); setInputHtmlContent(''); setRewindResend(null)
        }}>取回草稿</button>}
      </div>
    )}
    <RewindDialog
      open={rewindRequest !== null && rewindRequest.scope.targetId === coreTarget.currentId && rewindRequest.scope.generation === coreTarget.generation}
      onOpenChange={(open) => { if (!open) setRewindRequest(null) }}
      sessionId={sessionId}
      target={rewindRequest?.target ?? { kind: 'session-start' }}
      client={rewindClient}
      intent={rewindRequest?.intent ?? 'rewind'}
      draft={rewindRequest?.draft}
      onCommitted={handleRewindCommitted}
      onError={handleRewindError}
    />

    </>
  )
}
