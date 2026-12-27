import { useAgentHistoryContext } from './agent-history-context'
/**
 * AgentMessages — Agent 消息列表
 *
 * 复用 Chat 的 Conversation/Message 原语组件，
 * 流式输出通过 SDK 渲染路径（MessageGroupRenderer）展示工具活动。
 */

import * as React from 'react'
import { useStore, useAtomValue, useSetAtom } from 'jotai'
import { visualizationsAtom, updateVisualizationSessionCache } from '@/atoms/visualization-atoms'
import { Bot, RotateCw, AlertTriangle, ChevronDown, ChevronRight, ArrowUp, XCircle } from 'lucide-react'
import { WelcomeEmptyState } from '@/components/welcome/WelcomeEmptyState'
import {
  Message,
  MessageHeader,
  MessageContent,
  BasePathsProvider,
} from '@/components/ai-elements/message'
import { FileAccessSessionProvider } from '@/components/ai-elements/file-access-context'
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import { useConversationScroll } from '@/components/ai-elements/conversation-scroll'
import { ConversationFollowTrigger } from '@/components/ai-elements/conversation-follow-trigger'
import { ConversationHistoryButton } from '@/components/ai-elements/conversation-history-button'
import { ScrollMinimap } from '@/components/ai-elements/scroll-minimap'
import type { MinimapItem } from '@/components/ai-elements/scroll-minimap'
import { StickyUserMessage } from '@/components/ai-elements/sticky-user-message'
import { useCompletionTransition } from '@/hooks/useCompletionTransition'
import { formatMessageTime } from '@/components/chat/ChatMessageItem'
import { getModelLogo, resolveModelDisplayName, resolveModelProvider } from '@/lib/model-logo'
import { userProfileAtom } from '@/atoms/user-profile'
import { chatContentWidthAtom } from '@/atoms/ui-preferences'
import { tabMinimapCacheAtom, writeTabMinimapCache } from '@/atoms/tab-atoms'
import { channelsAtom } from '@/atoms/chat-atoms'
import { resolvedBlobMessagesAtom, agentSessionsAtom } from '@/atoms/agent-atoms'
import { agentSessionTurnCountAtom } from '@/atoms/session-handoff'
import { ScrollPositionManager } from '@/hooks/useScrollPositionMemory'
import { cn } from '@/lib/utils'
import { Spinner } from '@profer/ui/primitives/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { groupIntoTurns, MessageGroupRenderer, getGroupId, getGroupNavKey, getGroupPreview, parseAttachedFiles as sdkParseAttachedFiles, isImageFile as sdkIsImageFile, CompactingIndicator, buildHistoricalTaskSubjects, type MessageGroup, type EditResendRequest } from './SDKMessageRenderer'
import { extractUserText } from '@profer/session-core'
import { shouldRegenerateFromRetry } from '@/lib/agent-regenerate-anchor'
import { buildLiveGroupSet, findStreamingTurnGroup, hasAssistantOutputAfterLastUser, hasAssistantTurnInCurrentTurn } from './live-group-set'
import { mergeMessagesByUuid } from '@/lib/agent-message-merge'
import { applyResolvedBlobMessages } from '@/lib/resolved-blob-messages'
import { orderTranscriptMessages } from '@/lib/agent-transcript-order'
import { getAgentMessageIdentity } from '@/lib/agent-message-identity'
import { isTaskSourceInput, projectTaskInputTimeline } from '@/lib/task-input-timeline'
import { deriveAgentRuntimeDisplay } from '@/domains/agent-runtime/agent-runtime-display-policy'
import { AgentRuntimeStatus } from './AgentRuntimeStatus'
import { ChaoticOrbitLoader } from '@/components/ai-elements/chaotic-orbit-loader'
import {
  AGENT_RUNNING_PHRASES,
  RUNNING_PHRASE_INTERVAL_MS,
  createRunningPhrasePicker,
  pickInitialRunningPhrase,
} from './running-phrases'
import { useLiveToolImagePreview } from './LiveToolImagePreview'
import { ContentBlock } from './ContentBlock'
import { parseThinkTagsFromText } from './thinking-tag-parser'
import { AgentHistorySelectionLayer } from './AgentHistorySelectionLayer'
import type { AgentEventUsage, RetryAttempt, SDKMessage, AgentImageGenerationCard, AgentRuntime, AgentNavigationIndexEntry, AgentNavigationIndexPayload } from '@profer/shared'
import { isGoalIterationMessage, shouldShowAgentThinking, OPENAI_UPSTREAM_BUSY_MESSAGE, isOpenAIUpstreamBusyText } from '@profer/shared'
import type { AgentStreamState } from '@/atoms/agent-atoms'
import { REACT_PROFILE_ID, REACT_PROFILE_ENABLED, recordReactProfileCommit } from '@/lib/react-profile'
import { AgentImageGenerationCardView } from './AgentImageGenerationCard'
import { getPendingImageGenerationCards, mergeAgentImageGenerationTimeline } from './agent-image-generation-timeline'
import { buildNavigationItems } from './navigation-items'

function stableStringify(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

/** 消息对象引用 → 稳定 key 缓存，避免内容相同的消息产生重复 key */
const stableKeyCache = new WeakMap<object, string>()
let stableKeyFallbackCounter = 0

function getSDKMessageStableKey(message: SDKMessage): string {
  const identity = getAgentMessageIdentity(message)
  if (identity) return identity
  const record = message as Record<string, unknown>

  // 已缓存的消息对象直接返回，保证跨渲染稳定
  if (stableKeyCache.has(message)) {
    return stableKeyCache.get(message)!
  }

  const parentToolUseId = typeof record.parent_tool_use_id === 'string'
    ? record.parent_tool_use_id
    : ''
  const sessionId = typeof record.session_id === 'string' ? record.session_id : ''

  let key: string

  if (message.type === 'result') {
    const result = record as { subtype?: unknown; terminal_reason?: unknown; result?: unknown }
    key = `result:${sessionId}:${String(result.subtype ?? '')}:${String(result.terminal_reason ?? '')}:${String(result.result ?? '')}:${++stableKeyFallbackCounter}`
  } else if (message.type === 'system') {
    const sys = record as { subtype?: unknown; task_id?: unknown; tool_use_id?: unknown }
    key = `system:${sessionId}:${String(sys.subtype ?? '')}:${String(sys.task_id ?? '')}:${String(sys.tool_use_id ?? '')}:${stableStringify(record)}:${++stableKeyFallbackCounter}`
  } else if ('message' in record) {
    const inner = record.message as { content?: unknown } | undefined
    key = `${message.type}:${sessionId}:${parentToolUseId}:${stableStringify(inner?.content)}:${++stableKeyFallbackCounter}`
  } else {
    key = `${message.type}:${sessionId}:${parentToolUseId}:${stableStringify(record)}:${++stableKeyFallbackCounter}`
  }

  stableKeyCache.set(message, key)
  return key
}

/** AgentMessages 属性接口 */
interface AgentMessagesProps {
  /** 全宽会话区域，用于固定消息导航轨道。 */
  minimapHostRef?: React.RefObject<HTMLDivElement | null>
  sessionId: string
  /** 用户在前端选择的模型 ID（用于显示渠道配置的 Model Name） */
  sessionModelId?: string
  /** 当前 Agent runtime；与渠道 provider 一同决定 thinking 块是否渲染（见 shouldShowAgentThinking）。 */
  agentRuntime?: AgentRuntime
  /** 消息是否已完成首次加载 */
  messagesLoaded?: boolean
  /** Phase 4: 持久化的 SDKMessage（新格式） */
  persistedSDKMessages?: SDKMessage[]
  /** 只用于操作门禁与显示；观察状态不能让历史中的助手消息变成实时消息。 */
  observedActivity?: 'active' | 'inactive' | 'unknown'
  streaming: boolean
  /**
   * 运行态兜底起点：渲染层没有实时流状态时（委派子会话常见），用它代替
   * `streamState.startedAt` 驱动运行计时与「本轮仍是 live」的时间判据。
   */
  runStartedAtFallback?: number
  streamState?: AgentStreamState
  /** 仍在运行中的直接协作子会话数；父会话本轮结束后用于展示等待态。 */
  runningDelegationCount?: number
  /** Phase 2: 实时 SDKMessage 列表（流式期间累积） */
  liveMessages?: SDKMessage[]
  /** 当前会话工作目录，用于解析相对文件路径 */
  sessionPath?: string | null
  /**
   * 草稿区判定基准（会话 storageDir）。
   *
   * 缺省时组件自己按会话所属工作区向主进程只读解析：managed = 会话目录，project = 中央
   * `sessions/<sid>`。绝不能回退到 `sessionPath`：project 下它是项目根，会把项目内改动全当草稿隐藏。
   */
  draftRoot?: string | null
  /** 附加目录列表（与 sessionPath 一并用作相对路径解析候选） */
  attachedDirs?: string[]
  /** 最后一轮是否被用户中断 */
  stoppedByUser?: boolean
  /** 当前会话已收到终态流式错误；用于防止错误卡片下方继续显示运行中指示器。 */
  streamError?: string | null
  onRetry?: () => void
  onRetryInNewSession?: () => void
  /**
   * 重新生成最后一轮（截断最后一轮再重发）；唯一入口是最新一轮错误卡片的「重试」
   * （用户消息下的重新生成按钮已移除，改走「修改重发」）。
   * 不传时错误卡片回落 `onRetry` 的追加语义（无回退锚点，如首轮就失败）。
   */
  onRegenerateLastTurn?: () => void
  /** 任意用户消息可进入原地编辑态（「修改重发」）；编辑框渲染在消息里，提交时才回退重发。 */
  onEditUserMessage?: (userMessageUuid: string) => void
  /** 提交原地编辑：上层按 userMessageUuid 回退到该轮并重发编辑后的正文。 */
  onSubmitEditUserMessage?: (request: EditResendRequest) => void
  /** 取消原地编辑。 */
  onCancelEditUserMessage?: () => void
  /** 当前处于原地编辑态的消息 uuid（由上层持有，保证只可能有一条在编辑）。 */
  editingUserMessageUuid?: string | null
  onFork?: (upToMessageUuid: string) => void
  /** 探索分支回调（Pi `/tree`）；仅 Pi 会话可用 */
  onExplore?: (upToMessageUuid: string) => void
  onRewind?: (assistantMessageUuid: string) => void
  onCompact?: () => void
  /** Desktop-only durable image generation timeline cards. */
  imageGenerations?: AgentImageGenerationCard[]
  /** 移动端触顶自动加载：还有更早消息时可触发。 */
  onLoadEarlierHistory?: () => void
  /** 移动端：更早是否还有内容（服务端 hasMore）。 */
  historyMoreAvailable?: boolean
  /** 移动端：正在补拉更早消息（防抖 + 顶部状态）。 */
  historyLoadingEarlier?: boolean
  /** 嵌入在右侧探索分支时关闭探索入口，避免无限嵌套。 */
  explorationEnabled?: boolean
  /**
   * 当前历史只读（旧 Claude 历史 / 身份未辨认）：只能查看或导出，不展示执行类操作入口。
   * 真实保护在宿主执行准入；这里只是让界面与之一致，不靠隐藏代替服务端拒绝。
   */
  historyReadOnly?: boolean
  /** 只读时展示的提示文案；缺失时用通用说明。 */
  historyReadOnlyNotice?: string
  /** 只读历史的唯一动作：另开一个全新 Pi 会话（旧会话原样保留，不迁移、不改写）。 */
  onOpenPiSession?: () => void
  /**
   * 空会话时隐藏整个消息区（欢迎语与输入框由外层居中容器承载）。
   * 仅隐藏不卸载：滚动位置、回调与实时消息订阅保持存活。
   */
  hidden?: boolean
}

/** 空状态引导 — 使用 WelcomeEmptyState */
function EmptyState(): React.ReactElement {
  return <WelcomeEmptyState />
}

/**
 * 解析当前会话的草稿区（storageDir）。
 *
 * 显式传入的 `explicit` 优先（测试 / 嵌入方已知时不再多打一次 IPC）；否则按会话所属工作区
 * 向主进程做一次只读解析。拿不到（工作区已移除 / 无工作区）时返回 `undefined`，
 * 表示「不做草稿过滤」——宁可多显示 chip，也不能因基准用错把整轮改动隐藏。
 */
function useAgentSessionDraftRoot(
  sessionId: string,
  explicit: string | null | undefined,
): string | undefined {
  const sessions = useAtomValue(agentSessionsAtom)
  const workspaceId = React.useMemo(
    () => sessions.find((session) => session.id === sessionId)?.workspaceId,
    [sessions, sessionId],
  )
  // 带上 sessionId：切会话后旧值不能被当成新会话的草稿区。
  const [fetched, setFetched] = React.useState<{ sessionId: string; path: string | null } | null>(null)

  React.useEffect(() => {
    if (explicit) return
    if (!workspaceId) {
      setFetched(null)
      return
    }
    let cancelled = false
    window.electronAPI
      .getAgentSessionStoragePath(workspaceId, sessionId)
      .then((path) => {
        if (!cancelled) setFetched({ sessionId, path: path ?? null })
      })
      .catch(() => {
        if (!cancelled) setFetched(null)
      })
    return () => { cancelled = true }
  }, [explicit, workspaceId, sessionId])

  return explicit ?? (fetched?.sessionId === sessionId ? fetched.path ?? undefined : undefined)
}

/**
 * 移动端触顶自动加载控制器（必须渲染在 <Conversation>(=StickToBottom) 内部，
 * 才能获取 scrollRef）。在滚动到接近顶部时触发拉取更早消息，并渲染顶部状态条。
 */
function TopHistoryLoader({
  onLoadEarlierHistory,
  historyMoreAvailable,
  historyLoadingEarlier,
}: {
  onLoadEarlierHistory?: () => void
  historyMoreAvailable?: boolean
  historyLoadingEarlier?: boolean
}): React.ReactElement | null {
  const { scrollRef, beginPrepend, following } = useConversationScroll()
  const armedRef = React.useRef(true)

  React.useEffect(() => {
    if (!onLoadEarlierHistory || following) return
    // 不在加载完成后无条件重新武装：分页结果落到 DOM 前 scrollTop 仍停在顶部，
    // 无条件武装会让一次触顶连续拉完整个历史（用户看到的就是「直接跳到第一条」）。
    // 只由用户真正滚离顶部（top > 40）时重新武装；按钮始终保留手动入口。
    const el = scrollRef.current
    if (!el) return
    const handleScroll = (): void => {
      const top = el.scrollTop
      if (top > 40) {
        // 用户滚离顶部 → 重新武装，允许下次触顶再触发（避免拉取中反复触发）。
        armedRef.current = true
        return
      }
      if (
        top <= 40 &&
        historyMoreAvailable !== false &&
        !historyLoadingEarlier &&
        armedRef.current
      ) {
        armedRef.current = false
        beginPrepend()
        onLoadEarlierHistory()
      }
    }
    el.addEventListener('scroll', handleScroll, { passive: true })
    return () => el.removeEventListener('scroll', handleScroll)
  }, [onLoadEarlierHistory, historyMoreAvailable, historyLoadingEarlier, scrollRef, beginPrepend, following])

  return null
}

function AssistantLogo({ model }: { model?: string }): React.ReactElement {
  const channels = useAtomValue(channelsAtom)
  if (model) {
    return (
      <img
        src={getModelLogo(model, resolveModelProvider(model, channels))}
        alt={model}
        className="size-9 rounded-[22%] object-cover"
      />
    )
  }
  return (
    <div className="size-9 rounded-[22%] bg-primary/10 flex items-center justify-center">
      <Bot size={18} className="text-primary" />
    </div>
  )
}

/** 重试提示组件 - 折叠式 */
function RetryingNotice({ retrying }: { retrying: NonNullable<AgentStreamState['retrying']> }): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [countdown, setCountdown] = React.useState(0)
  const latestReason = retrying.history[retrying.history.length - 1]?.reason ?? ''
  const isOpenAIUpstreamBusy = isOpenAIUpstreamBusyText(latestReason)

  // 倒计时逻辑
  React.useEffect(() => {
    if (retrying.failed || retrying.history.length === 0) {
      setCountdown(0)
      return
    }

    const lastAttempt = retrying.history[retrying.history.length - 1]
    if (!lastAttempt) return

    // 计算倒计时
    const updateCountdown = (): void => {
      const elapsed = (Date.now() - lastAttempt.timestamp) / 1000 // 已过去的秒数
      const remaining = Math.max(0, lastAttempt.delaySeconds - elapsed)
      setCountdown(Math.ceil(remaining))

      if (remaining <= 0) {
        setCountdown(0)
      }
    }

    // 立即更新一次
    updateCountdown()

    // 每 100ms 更新一次倒计时
    const timer = setInterval(updateCountdown, 100)
    return () => clearInterval(timer)
  }, [retrying.failed, retrying.history])

  return (
    <div className="mb-3 rounded-xl border border-warning/35 bg-warning/10 p-3">
      {/* 头部：简洁状态 */}
      <button
        type="button"
        className="flex items-center gap-2 w-full text-left hover:opacity-80 transition-opacity"
        onClick={() => setExpanded(!expanded)}
      >
        {retrying.failed ? (
          <AlertTriangle className="size-4 text-warning-text shrink-0" />
        ) : (
          <RotateCw className="size-4 animate-spin text-warning-text shrink-0 motion-reduce:animate-none" />
        )}
        <span className="text-sm text-foreground flex-1 tabular-nums">
          {retrying.failed
            ? `重试失败 ${retrying.currentAttempt}/${retrying.maxAttempts}`
            : countdown > 0
              ? `重试 ${retrying.currentAttempt}/${retrying.maxAttempts} · ${countdown}秒后继续`
              : `重试 ${retrying.currentAttempt}/${retrying.maxAttempts}`}
          {!isOpenAIUpstreamBusy && latestReason && ` · ${latestReason}`}
        </span>
        {isOpenAIUpstreamBusy && (
          <span className="text-xs text-warning-text shrink-0">
            官方服务繁忙
          </span>
        )}
        {expanded ? (
          <ChevronDown className="size-4 text-warning-text shrink-0" />
        ) : (
          <ChevronRight className="size-4 text-warning-text shrink-0" />
        )}
      </button>

      {isOpenAIUpstreamBusy && (
        <div className="mt-2 border-t border-warning/25 pt-2 text-xs text-muted-foreground space-y-0.5">
          <div className="leading-relaxed">{OPENAI_UPSTREAM_BUSY_MESSAGE}</div>
        </div>
      )}

      {/* 展开内容：重试历史 */}
      {expanded && retrying.history.length > 0 && (
        <div className="mt-3 space-y-3 border-t border-warning/25 pt-3">
          <div className="text-xs font-medium text-foreground">
            尝试历史：
          </div>
          {retrying.history.map((attempt, index) => (
            <RetryAttemptItem
              key={attempt.timestamp}
              attempt={attempt}
              isLatest={index === retrying.history.length - 1}
              isFailed={retrying.failed && index === retrying.history.length - 1}
            />
          ))}
          {!retrying.failed && (
            <div className="flex items-center gap-2 text-xs text-warning-text pl-6 tabular-nums">
              {countdown > 0 ? (
                <>
                  <RotateCw className="size-3 animate-spin motion-reduce:animate-none" />
                  <span>等待 {countdown} 秒后开始第 {retrying.currentAttempt} 次尝试</span>
                </>
              ) : (
                <>
                  <RotateCw className="size-3 animate-spin motion-reduce:animate-none" />
                  <span>正在进行第 {retrying.currentAttempt} 次尝试...</span>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 单条重试尝试记录 */
function RetryAttemptItem({
  attempt,
  isLatest,
  isFailed,
}: {
  attempt: RetryAttempt
  isLatest: boolean
  isFailed: boolean
}): React.ReactElement {
  const [showStderr, setShowStderr] = React.useState(false)
  const [showStack, setShowStack] = React.useState(false)

  const time = new Date(attempt.timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })

  return (
    <div className={cn('pl-6 space-y-2', isLatest && 'font-medium')}>
      {/* 尝试头部 */}
      <div className="flex items-start gap-2">
        <XCircle className="mt-0.5 size-3.5 shrink-0 text-destructive-text" aria-hidden="true" />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="text-xs text-foreground tabular-nums">
            第 {attempt.attempt} 次 ({time}) - {attempt.reason}
          </div>
          <div className="text-xs text-warning-text font-mono break-words">
            {attempt.errorMessage}
          </div>

          {/* 环境信息 */}
          {attempt.environment && (
            <div className="text-[11px] text-muted-foreground space-y-0.5">
              <div>运行时: {attempt.environment.runtime}</div>
              <div>平台: {attempt.environment.platform}</div>
              <div>模型: {attempt.environment.model}</div>
              {attempt.environment.workspace && <div>工作区: {attempt.environment.workspace}</div>}
            </div>
          )}

          {/* 可展开的 stderr */}
          {attempt.stderr && (
            <div className="mt-2">
              <button
                type="button"
                className="text-[11px] text-warning-text hover:underline flex items-center gap-1"
                onClick={() => setShowStderr(!showStderr)}
              >
                {showStderr ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
                显示 stderr 输出
              </button>
              {showStderr && (
                <pre className="mt-1 max-h-[200px] overflow-x-auto overflow-y-auto rounded-lg border border-surface-border/55 bg-surface-sunken p-2.5 font-mono text-[11px] text-foreground/85">
                  {attempt.stderr}
                </pre>
              )}
            </div>
          )}

          {/* 可展开的堆栈跟踪 */}
          {attempt.stack && (
            <div className="mt-2">
              <button
                type="button"
                className="text-[11px] text-warning-text hover:underline flex items-center gap-1"
                onClick={() => setShowStack(!showStack)}
              >
                {showStack ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
                显示堆栈跟踪
              </button>
              {showStack && (
                <pre className="mt-1 max-h-[200px] overflow-x-auto overflow-y-auto rounded-lg border border-surface-border/55 bg-surface-sunken p-2.5 font-mono text-[11px] text-foreground/85">
                  {attempt.stack}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** 格式化耗时（毫秒 → 可读字符串） */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}m ${s.toFixed(0)}s`
}

/** 构建 usage tooltip 多行文本 */
export function buildUsageTooltip(durationMs: number, usage?: AgentEventUsage): string {
  const lines: string[] = []
  lines.push(`耗时: ${formatDuration(durationMs)}`)

  if (usage) {
    const pureInput = (usage.inputTokens ?? 0) - (usage.cacheReadTokens ?? 0) - (usage.cacheCreationTokens ?? 0)
    if (pureInput > 0) lines.push(`输入: ${pureInput.toLocaleString()}`)
    if (usage.outputTokens) lines.push(`输出: ${usage.outputTokens.toLocaleString()}`)
    if (usage.cacheCreationTokens) lines.push(`缓存写入: ${usage.cacheCreationTokens.toLocaleString()}`)
    if (usage.cacheReadTokens) lines.push(`缓存读取: ${usage.cacheReadTokens.toLocaleString()}`)
  }

  return lines.join('\n')
}

/** 耗时徽章 — 悬浮显示 token 用量明细 */
export function DurationBadge({ durationMs, usage }: { durationMs: number; usage?: AgentEventUsage }): React.ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="text-xs font-normal text-muted-foreground tabular-nums cursor-default">
          {formatDuration(durationMs)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p className="whitespace-pre-line text-left">{buildUsageTooltip(durationMs, usage)}</p>
      </TooltipContent>
    </Tooltip>
  )
}

/** Agent 运行指示器 — Chaotic Orbit 18px 加载动画 + 轮换状态文案 + 运行时间 */
function AgentRunningIndicator({ startedAt, trailing }: { startedAt?: number; trailing?: React.ReactNode }): React.ReactElement {
  const [elapsed, setElapsed] = React.useState(0)
  const [phrase, setPhrase] = React.useState(() => pickInitialRunningPhrase(startedAt))

  React.useEffect(() => {
    const start = startedAt ?? Date.now()
    const update = (): void => setElapsed((Date.now() - start) / 1000)
    update()
    const timer = setInterval(update, 100)
    return () => clearInterval(timer)
  }, [startedAt])

  React.useEffect(() => {
    const initial = pickInitialRunningPhrase(startedAt)
    setPhrase(initial)
    const nextPhrase = createRunningPhrasePicker(AGENT_RUNNING_PHRASES, initial)
    const timer = window.setInterval(() => {
      if (document.hidden) return
      setPhrase(nextPhrase())
    }, RUNNING_PHRASE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [startedAt])

  const formatTime = (seconds: number): string => {
    if (seconds < 60) return `${seconds.toFixed(1)}s`
    const m = Math.floor(seconds / 60)
    const s = seconds % 60
    return `${m}m ${s.toFixed(1)}s`
  }

  return (
    <div className="flex items-center gap-2 min-h-[28px]" data-agent-running-indicator="true">
      <ChaoticOrbitLoader size={18} className="text-primary/85 shrink-0" />
      <span className="flex items-center gap-1.5 text-[13px] font-normal text-muted-foreground min-w-0">
        <span
          key={phrase}
          className="truncate motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300"
        >
          {phrase}
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground/75">{formatTime(elapsed)}</span>
      </span>
      {trailing}
    </div>
  )
}

/** 给 SDKMessage 打稳定 key；持久化消息在流式期间不变，应该复用结果而不是每帧重算。 */
function stampStableKey(message: SDKMessage): SDKMessage {
  const key = getSDKMessageStableKey(message)
  return { ...message, _proferStableKey: key } as SDKMessage
}

export function AgentMessages({ minimapHostRef, sessionId, sessionModelId, agentRuntime, messagesLoaded, persistedSDKMessages, streaming, observedActivity, runStartedAtFallback, streamState, runningDelegationCount = 0, liveMessages, sessionPath, draftRoot, attachedDirs, stoppedByUser, streamError, onRetry, onRetryInNewSession, onRegenerateLastTurn, onEditUserMessage, onSubmitEditUserMessage, onCancelEditUserMessage, editingUserMessageUuid, onFork, onExplore, onRewind, onCompact, imageGenerations, onLoadEarlierHistory, historyMoreAvailable, historyLoadingEarlier, explorationEnabled = true, historyReadOnly = false, historyReadOnlyNotice, onOpenPiSession, hidden = false }: AgentMessagesProps): React.ReactElement {
  const store = useStore()
  const isRemoteSession = sessionId.startsWith('core:')
  // 草稿区基准（storageDir）：显式传入优先，否则按会话所属工作区只读解析。
  const resolvedDraftRoot = useAgentSessionDraftRoot(sessionId, draftRoot)
  React.useEffect(() => {
    // 当前可视化 IPC 只读取桌面本机记录，不能拿远程会话 ID 查本机文件。
    if (isRemoteSession || !window.electronAPI?.listVisualizations) return
    let cancelled = false
    window.electronAPI.listVisualizations(sessionId).then((records) => {
      if (cancelled) return
      store.set(visualizationsAtom, (previous) => updateVisualizationSessionCache(previous, sessionId, records))
    }).catch((error: unknown) => console.error('[可视化] 加载结果失败:', error))
    return () => { cancelled = true }
  }, [isRemoteSession, sessionId, store])
  const userProfile = useAtomValue(userProfileAtom)
  const chatContentWidth = useAtomValue(chatContentWidthAtom)
  const setMinimapCache = useSetAtom(tabMinimapCacheAtom)
  const channels = useAtomValue(channelsAtom)
  /** 淡入控制：切换会话时先隐藏，等布局完成后再显示。 */
  const [ready, setReady] = React.useState(false)
  // 空会话无需淡入过渡（无消息则无滚动位置问题）
  const [skipFadeIn, setSkipFadeIn] = React.useState(false)
  const prevSessionIdRef = React.useRef<string | null>(null)
  const historySelectionRootRef = React.useRef<HTMLDivElement>(null)
  // Long histories can contain hundreds of expensive Markdown/tool renderers.
  // Keep the full SDK array for all operations, but mount recent turn groups first.
  const [visibleGroupStart, setVisibleGroupStart] = React.useState<number | null>(null)
  const HISTORY_GROUP_PAGE_SIZE = 30

  React.useEffect(() => {
    if (sessionId !== prevSessionIdRef.current) {
      prevSessionIdRef.current = sessionId
      setReady(false)
      setSkipFadeIn(false)
      setVisibleGroupStart(null)
    }
  }, [sessionId])

  React.useEffect(() => {
    if (ready) return

    // 必须等消息加载完成，否则空 SDK 消息会被误判为空对话
    if (messagesLoaded === false) return

    // 流式进行中且有实时内容 → 跳过 fade 直接显示
    if (streaming && liveMessages && liveMessages.length > 0) {
      setReady(true)
      return
    }

    if ((!persistedSDKMessages || persistedSDKMessages.length === 0) && !streaming && runningDelegationCount === 0) {
      setSkipFadeIn(true)
      setReady(true)
      return
    }
    let cancelled = false
    requestAnimationFrame(() => {
      if (!cancelled) setReady(true)
    })
    return () => { cancelled = true }
  }, [streaming, liveMessages, persistedSDKMessages, messagesLoaded, runningDelegationCount])

  // 从 streamState 属性中计算派生值
  const streamingContent = streamState?.content ?? ''
  const streamingModelId = streamState?.model || sessionModelId
  const agentStreamingModel = streamingModelId ? resolveModelDisplayName(streamingModelId, channels) : undefined
  const activityUnconfirmed = observedActivity === 'unknown'
  const retrying = activityUnconfirmed ? undefined : streamState?.retrying
  const startedAt = streamState?.startedAt ?? runStartedAtFallback

  // 是否渲染模型的 thinking 块。
  // 早期实现是 `agentRuntime !== 'pi'`：它把「内核」当成了「模型能力」，在 Pi 内核只承载
  // GPT/Codex 的年代等价于「摘要型 reasoning 不展示」，但 Pi 后来接管了 deepseek / kimi /
  // GLM / qwen 等可读 CoT 模型，一刀切会让这些模型的思考被整轮折叠进「执行过程」而看不到。
  const showThinking = React.useMemo(
    () => shouldShowAgentThinking({
      agentRuntime,
      provider: streamingModelId ? resolveModelProvider(streamingModelId, channels) : undefined,
      modelId: streamingModelId,
    }),
    [agentRuntime, streamingModelId, channels],
  )

  // 直接使用最新 chunk；持久化完成清空时同帧移除 fallback，避免平滑队列残留。
  const visibleContent = streamingContent
  const visibleContentBlocks = React.useMemo(() => {
    if (!visibleContent) return []
    return parseThinkTagsFromText(visibleContent)
  }, [visibleContent])
  const hasVisibleTextContent = visibleContentBlocks.some((block) => block.type === 'text')

  // liveMessages 在持久化替换完成后清空；正文内容本身不代表仍在等待持久化。
  const transitioning = useCompletionTransition(
    streaming,
    (liveMessages?.length ?? 0) > 0,
  )

  // 合并持久化 + 实时 SDKMessage（供 ContentBlock 内查找工具结果）
  // persisted 在流式期间不变；每帧重新 map 会创建几百个新对象，直接抬高 GC 压力。
  const persistedStampedMessages = React.useMemo(
    () => (persistedSDKMessages ?? []).map(stampStableKey),
    [persistedSDKMessages],
  )

  const allSDKMessagesMerged = React.useMemo(() => {
    const keyOf = (message: SDKMessage): string =>
      (message as Record<string, unknown>)._proferStableKey as string

    const persistedWithKeys = persistedStampedMessages
    const liveWithKeys = (liveMessages ?? []).map(stampStableKey)
    // UUID 是跨 persisted/live 生命周期的唯一身份（尤其是 /compact 的乐观气泡）。
    // 先合并同 UUID 消息，再处理无 UUID 消息的有序尾部重叠；否则切换会话后
    // 每次重新挂载都会把同一条 live 消息再叠加一份。
    const mergedByUuid = mergeMessagesByUuid(persistedWithKeys, liveWithKeys)
    if (streaming || liveWithKeys.length === 0 || persistedWithKeys.length === 0) {
      return mergedByUuid
    }

    // 流式结束后的刷新中，持久化消息尾部可能已经包含 live 序列。
    // 只替换有序尾部重叠，避免按内容全局去重误删历史中的相同问答。
    let overlap = Math.min(persistedWithKeys.length, liveWithKeys.length)
    for (; overlap > 0; overlap--) {
      const persistedStart = persistedWithKeys.length - overlap
      const liveStart = liveWithKeys.length - overlap
      let matches = true
      for (let i = 0; i < overlap; i++) {
        if (keyOf(persistedWithKeys[persistedStart + i]!) !== keyOf(liveWithKeys[liveStart + i]!)) {
          matches = false
          break
        }
      }
      if (matches) break
    }

    if (overlap === 0) return mergedByUuid
    return mergeMessagesByUuid(
      persistedWithKeys.slice(0, persistedWithKeys.length - overlap),
      liveWithKeys,
    )
  }, [persistedStampedMessages, liveMessages, streaming])

  // 被外部化的消息在用户点击「加载全文」后会被换成完整版（见 resolvedBlobMessagesAtom）。
  // 覆盖只放在这一层：下游的 turn 分组、工具结果查找、任务映射都会自动看到完整内容，
  // 不需要任何组件知道「外部化」这件事存在。
  const historyContext = useAgentHistoryContext()
  const resolvedBlobMessagesBySession = useAtomValue(resolvedBlobMessagesAtom)
  const resolvedBlobMessages = resolvedBlobMessagesBySession.get(sessionId)
  const allSDKMessages = React.useMemo(
    () => resolvedBlobMessages
      ? applyResolvedBlobMessages(allSDKMessagesMerged, resolvedBlobMessages, historyContext?.policy ?? 'unavailable')
      : allSDKMessagesMerged,
    [allSDKMessagesMerged, resolvedBlobMessages, historyContext?.policy],
  )
  // 分组前先归一化：分页 prepend / 实时副本 / 外置覆盖三处拼接都可能让数组乱序或重复，
  // 而分组只看顺序——乱序会让同一轮被拆成两个模型头像（且头图时间是中间某个时刻）。
  const orderedSDKMessages = React.useMemo(
    () => orderTranscriptMessages(allSDKMessages) as SDKMessage[],
    [allSDKMessages],
  )
  const hasContent = allSDKMessages.length > 0 || (imageGenerations?.length ?? 0) > 0

  // 压缩流程进行中（含手动压缩 run 的收尾窗口：compact_boundary 已到但 result 未到）
  // → 抑制 AgentRunningIndicator 与尾部流式气泡，避免压缩分隔符切换期间闪烁。
  // compactInFlight 只代表「本轮 run 就是一次手动压缩」，直到 stream 结束才消失；
  // 自动压缩（阈值/溢出）只有 isCompacting，压缩结束后本轮继续执行时必须恢复运行指示与正文。
  const suppressAgentRunning = streamState?.isCompacting || streamState?.compactInFlight

  // 统一分组：将持久化 + 实时消息合并后再分组，确保 system 消息（如压缩分割线）出现在正确位置
  const allGroups = React.useMemo(() => {
    return groupIntoTurns(projectTaskInputTimeline(orderedSDKMessages), sessionModelId)
  }, [orderedSDKMessages, sessionModelId])

  // 诊断：同一条用户消息后面出现多个助手块时，把中间的分隔组落盘（dev 下由主进程写入
  // userData/diagnostics/agent-turn-debug.jsonl）。用于定位“一条消息两个模型头像”的真实断组来源，
  // 生产构建不执行。
  const turnSplitSignatureRef = React.useRef<string>('')
  React.useEffect(() => {
    if (!import.meta.env.DEV) return
    const anomalies: Array<Record<string, unknown>> = []
    let turnsInUser = 0
    let between: Array<Record<string, unknown>> = []
    for (const group of allGroups) {
      if (group.type === 'user') {
        turnsInUser = 0
        between = []
        continue
      }
      if (group.type === 'system') {
        between.push({
          subtype: (group.message as { subtype?: string }).subtype,
          createdAt: (group.message as { _createdAt?: number })._createdAt,
          uuid: (group.message as { uuid?: string }).uuid,
        })
        continue
      }
      turnsInUser += 1
      if (turnsInUser > 1) {
        const first = group.assistantMessages[0] as unknown as { uuid?: string; _createdAt?: number } | undefined
        anomalies.push({
          boundary: between,
          model: group.model,
          createdAt: group.createdAt,
          startsAfterWake: group.startsAfterWake === true,
          firstUuid: first?.uuid,
          firstCreatedAt: first?._createdAt,
          assistantCount: group.assistantMessages.length,
        })
        between = []
      }
    }
    if (anomalies.length === 0) {
      turnSplitSignatureRef.current = ''
      return
    }
    const signature = JSON.stringify(anomalies)
    if (signature === turnSplitSignatureRef.current) return
    turnSplitSignatureRef.current = signature
    console.warn(`[AGENT-TURN-DEBUG] ${JSON.stringify({
      sessionId,
      streaming,
      liveCount: liveMessages?.length ?? 0,
      persistedCount: persistedSDKMessages?.length ?? 0,
      anomalies,
    })}`)
  }, [allGroups, sessionId, streaming, liveMessages, persistedSDKMessages])

  // 分页模式（服务端懒加载，onLoadEarlierHistory 存在时）：显示全部已加载消息，
  // 触顶/按钮加载更早后 prepend 到头部，用户从上方看到新历史；
  // 全量老路径：只渲染尾部 30 组，防止大会话一次渲染过多。
  const pagedMode = onLoadEarlierHistory !== undefined
  const resolvedVisibleGroupStart = pagedMode
    ? 0
    : (visibleGroupStart ?? Math.max(0, allGroups.length - HISTORY_GROUP_PAGE_SIZE))
  // 输入草稿/运行状态更新不改变消息窗口，保持导航与时间线的依赖引用稳定。
  // 分页模式在流式期间也只挂载尾部窗口：AgentView 恒传 onLoadEarlierHistory，
  // 否则 pagedMode 永远渲染全部历史，每个 chunk 都要 reconcile 几百个 group。
  const visibleGroups = React.useMemo(
    () => pagedMode
      ? (streaming && allGroups.length > HISTORY_GROUP_PAGE_SIZE
        ? allGroups.slice(allGroups.length - HISTORY_GROUP_PAGE_SIZE)
        : allGroups)
      : allGroups.slice(resolvedVisibleGroupStart, resolvedVisibleGroupStart + HISTORY_GROUP_PAGE_SIZE),
    [allGroups, pagedMode, resolvedVisibleGroupStart, streaming],
  )
  // When SDK history is paged, do not inject cards older than the loaded message tail;
  // they appear naturally after the user loads the corresponding older message page.
  const visibleImageGenerations = React.useMemo(() => {
    const firstCreatedAt = visibleGroups
      .map((group) => group.type === 'assistant-turn' ? group.createdAt : (group.message as Record<string, unknown>)._createdAt)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      .reduce<number | undefined>((earliest, value) => earliest === undefined || value < earliest ? value : earliest, undefined)
    return getPendingImageGenerationCards(imageGenerations ?? [])
      .filter((card) => firstCreatedAt === undefined || card.createdAt >= firstCreatedAt)
  }, [visibleGroups, imageGenerations])
  const visibleTimeline = React.useMemo(
    () => mergeAgentImageGenerationTimeline(visibleGroups, visibleImageGenerations, getGroupId),
    [visibleGroups, visibleImageGenerations],
  )
  const hasEarlierGroups = !pagedMode && resolvedVisibleGroupStart > 0
  const loadEarlierGroups = React.useCallback(() => {
    // 全量老路径的本地 slice 前移一页；分页模式由 onLoadEarlierHistory 服务端拉取接管。
    setVisibleGroupStart((start) => Math.max(0, (start ?? Math.max(0, allGroups.length - HISTORY_GROUP_PAGE_SIZE)) - HISTORY_GROUP_PAGE_SIZE))
  }, [allGroups.length])
  const requestEarlierNavigation = React.useCallback((target?: { id: string | null; matchKey?: string }) => {
    // 本地全量历史已经在内存，只是被渲染窗口裁掉：直接把窗口切到目标附近，避免逐页挂载。
    if (!pagedMode && target) {
      const targetIndex = allGroups.findIndex((group) => {
        if (target.id) return getGroupId(group) === target.id
        return target.matchKey ? getGroupNavKey(group) === target.matchKey : false
      })
      if (targetIndex >= 0) {
        const maxStart = Math.max(0, allGroups.length - HISTORY_GROUP_PAGE_SIZE)
        const targetStart = Math.max(0, targetIndex - 10)
        setVisibleGroupStart(Math.min(maxStart, targetStart))
        return
      }
    }

    // 分页模式仍由主进程接口拉取更早历史；找不到本地目标时按原逻辑请求一页。
    if (onLoadEarlierHistory) {
      onLoadEarlierHistory()
      return
    }
    if (hasEarlierGroups) loadEarlierGroups()
  }, [allGroups, hasEarlierGroups, loadEarlierGroups, onLoadEarlierHistory, pagedMode])

  // 跨 turn 历史 TaskCreate id → subject 映射：顶层算一次，避免每个 AssistantTurnRenderer
  // 都对全量 allMessages 做 O(M) 扫描（流式期间 useMemo 因 allMessages 引用变化失效，
  // 长会话会触发 O(T × M) 雪崩）。
  const historicalTaskSubjects = React.useMemo(() => {
    return buildHistoricalTaskSubjects(orderedSDKMessages)
  }, [orderedSDKMessages])

  // 标记哪些 group 属于实时流式消息（用于 isStreaming / onFork 差异化渲染）
  const liveGroupSet = React.useMemo(() => {
    return buildLiveGroupSet({
      allGroups,
      liveMessages,
      streaming,
    })
  }, [allGroups, liveMessages, streaming])

  // ── 迷你地图数据 ──
  //
  // 总数必须来自全会话：渲染层手上只有已加载的尾部消息，本地还会再切一刀渲染窗口
  // （HISTORY_GROUP_PAGE_SIZE），用它当导航总数就会出现「会话越长总数越小」。
  // 所以导航骨架取主进程的全量轮次索引（同一套分组口径与 id 规则）；本地已加载的
  // 分组在索引里就地补上头像（头像来自本地 profile，不进入主进程）。

  const [sessionNavEntries, setSessionNavEntries] = React.useState<AgentNavigationIndexEntry[] | null>(null)

  // 持久化消息的身份签名（条数 + 首尾 uuid）。落盘窗口变化（发送、流式结束、回退、重生成、
  // 压缩截断）都会改变它，据此重建索引：因为主进程索引按文件版本缓存，而回退/重生成会
  // 把会话文件截短，光靠会话切换与「本地只多不少」的追加是无法反映的。
  // 取 uuid 而不是数组引用：流式期间每帧新数组引用，不能当依赖。
  const persistedNavSignature = React.useMemo(() => {
    const msgs = persistedSDKMessages ?? []
    if (msgs.length === 0) return '0'
    const uuidOf = (m: SDKMessage): string => {
      const uuid = (m as unknown as Record<string, unknown>).uuid
      return typeof uuid === 'string' ? uuid : ''
    }
    return `${msgs.length}:${uuidOf(msgs[0]!)}:${uuidOf(msgs[msgs.length - 1]!)}`
  }, [persistedSDKMessages])

  React.useEffect(() => {
    setSessionNavEntries(null)
    // 远程 Core 还没有全量索引端点，直接沿用已加载消息的导航。
    if (isRemoteSession) return
    const api = window.electronAPI as unknown as {
      getAgentNavigationIndex?: (id: string) => Promise<AgentNavigationIndexPayload>
    }
    if (!api.getAgentNavigationIndex) return
    let cancelled = false
    api.getAgentNavigationIndex(sessionId)
      .then((payload) => {
        if (cancelled) return
        setSessionNavEntries(payload?.entries ?? [])
      })
      .catch((error: unknown) => {
        // 索引不可用（会话新建无文件 / 读取失败）时不阻塞会话：回退到本地分组。
        console.warn('[消息导航] 加载全会话索引失败，回退到已加载消息:', error)
        if (!cancelled) setSessionNavEntries(null)
      })
    return () => { cancelled = true }
    // 会话切换或落盘窗口变化时重建；流式期间靠本地分组即时反映新轮次，不每帧打主进程。
  }, [isRemoteSession, sessionId, persistedNavSignature])

  /**
   * 把「用户提问轮数」发布给会话交接建议条。
   *
   * 只有这里能拿到**全量**轮次：AgentView 的持久化消息按 tail 分页加载，
   * 长会话必然少算——而那恰好是唯一需要这个计数的场景。
   * 导航索引一条用户消息就是一轮，直接数 role 即可，不需要再分组。
   */
  const setSessionTurnCounts = useSetAtom(agentSessionTurnCountAtom)
  React.useEffect(() => {
    if (!sessionNavEntries) return
    const count = sessionNavEntries.filter((entry) => entry.role === 'user').length
    setSessionTurnCounts((prev) => {
      if (prev.get(sessionId) === count) return prev
      const next = new Map(prev)
      next.set(sessionId, count)
      return next
    })
  }, [sessionNavEntries, sessionId, setSessionTurnCounts])

  const minimapItems: MinimapItem[] = React.useMemo(
    () => buildNavigationItems(sessionNavEntries, visibleGroups, userProfile.avatar, orderedSDKMessages),
    [sessionNavEntries, visibleGroups, userProfile.avatar, orderedSDKMessages],
  )

  // 同步 minimap 缓存到 Tab 级别（供 Tab hover 预览使用）；写入走上限淘汰，避免只增不减
  React.useEffect(() => {
    if (minimapItems.length > 0) {
      setMinimapCache((prev) => writeTabMinimapCache(prev, sessionId, minimapItems))
    }
  }, [sessionId, minimapItems, setMinimapCache])

  // 所有用户消息的数据 — 供 StickyUserMessage 使用（Goal 迭代分隔条不是用户发言，不参与）
  const allUserMessagesData = React.useMemo(() => {
    return visibleGroups
      .filter((g): g is MessageGroup & { type: 'user' } => g.type === 'user' && !isGoalIterationMessage(g.message) && !isTaskSourceInput(g.message))
      .map((g) => {
        const rawText = extractUserText(g.message) ?? ''
        const { files, text } = sdkParseAttachedFiles(rawText)
        return {
          id: getGroupId(g),
          text,
          attachments: files.map((f) => ({ filename: f.filename, isImage: sdkIsImageFile(f.filename) })),
        }
      })
  }, [visibleGroups])

  // 实时消息中是否已有可渲染的助手内容
  // 流式中：以「当前这轮是否处于 live 态」判断（对象身份失配时用本轮起点兜底）
  // 流式结束后：直接检查 liveMessages 中是否有助手消息，
  // 防止 streaming→false 到 liveMessages 被清除之间的过渡帧中 fallback 气泡重复渲染
  const streamingTurnGroup = React.useMemo(() => findStreamingTurnGroup({
    allGroups,
    liveGroupSet,
    streaming,
    runStartedAt: startedAt,
  }), [allGroups, liveGroupSet, streaming, startedAt])
  const hasLiveAssistantContent = streaming
    ? (streamingTurnGroup != null || allGroups.some((g) => g.type === 'assistant-turn' && liveGroupSet.has(g)))
    : (liveMessages != null && liveMessages.some((m) => (m as { type: string }).type === 'assistant'))

  // 本轮是否已经有渲染出来的助手内容。尾部流式气泡靠它决定要不要再画一次头像：
  // 落盘水位和实时缓冲不同步时（上一段已落盘、下一段 live 消息还没到），只按
  // liveMessages 判断会多画一个带头像的气泡，同一条用户消息看起来就是两个模型回复。
  const currentTurnHasAssistantContent = React.useMemo(
    () => hasAssistantTurnInCurrentTurn(allGroups),
    [allGroups],
  )

  const runtimeDisplay = deriveAgentRuntimeDisplay({
    running: streaming,
    stopping: streamState?.stopping,
    backgroundWaiting: streamState?.backgroundWaiting,
    isCompacting: streamState?.isCompacting,
    compactInFlight: streamState?.compactInFlight,
    retrying: retrying !== undefined,
    retryFailed: retrying?.failed,
    streamError,
    liveMessages,
    runningDelegationCount,
  })
  const showAgentRunningIndicator = !activityUnconfirmed && runtimeDisplay.showRunningIndicator
  const showRuntimeStatus = runtimeDisplay.kind === 'stopping'
    || (runtimeDisplay.kind === 'interrupted' && !runtimeDisplay.showRetry)
    || runtimeDisplay.kind === 'background'
    || runtimeDisplay.kind === 'delegation'

  const resolvedBasePaths = React.useMemo(
    () => [...(sessionPath ? [sessionPath] : []), ...(attachedDirs ?? [])],
    [sessionPath, attachedDirs],
  )

  const preview = useLiveToolImagePreview(
    sessionId, startedAt, showAgentRunningIndicator ? liveMessages : undefined, hidden,
  )

  const conversationTree = (
    <FileAccessSessionProvider sessionId={sessionId}>
    <BasePathsProvider basePaths={resolvedBasePaths}>
    <div ref={historySelectionRootRef} className={cn('relative flex min-h-0 flex-1 flex-col', hidden && 'hidden')}>
    <Conversation key={sessionId} resize={ready && !transitioning ? 'smooth' : 'instant'} className={ready ? (skipFadeIn ? 'opacity-100' : 'opacity-100 motion-safe:transition-opacity motion-safe:duration-200') : 'opacity-0'}>
      <ScrollPositionManager id={sessionId} ready={ready} />
      <TopHistoryLoader
        onLoadEarlierHistory={onLoadEarlierHistory}
        historyMoreAvailable={historyMoreAvailable}
        historyLoadingEarlier={historyLoadingEarlier}
      />
      <ConversationFollowTrigger sessionId={sessionId} loaded={messagesLoaded !== false && ready} />
      {/* mask-fade-bottom + pb-8：视口底边是直角裁切线，正好压在输入卡片的 24px 圆角缺口上，
          不渐隐就会把内容一刀切在圆角处（看起来像圆角穿帮）。底部内边距必须 ≥ 渐隐高度，
          否则滚到底时最后一行会落在渐隐区里发虚。 */}
      <ConversationContent className="agent-message-column px-2 pb-8" scrollClassName="mask-fade-bottom" style={{ maxWidth: `min(${chatContentWidth}px, 100%)`, marginInline: 'auto' }}>
        {historyReadOnly && (
          <div role="status" data-agent-history-readonly="true" className="mx-auto mb-2 flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1">{historyReadOnlyNotice ?? '此历史会话仅可查看或导出；请新建会话继续。'}</span>
            {onOpenPiSession && (
              <button
                type="button"
                className="shrink-0 rounded-md border border-border/60 bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                aria-label="新建会话"
                data-agent-open-pi-session="true"
                onClick={() => onOpenPiSession()}
              >
                新建会话
              </button>
            )}
          </div>
        )}
        {onLoadEarlierHistory && hasContent && (
          <div className="flex justify-center py-3">
            <ConversationHistoryButton
              type="button"
              disabled={!historyMoreAvailable || historyLoadingEarlier}
              className="rounded-md border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-60"
              onClick={() => onLoadEarlierHistory()}
            >
              {historyLoadingEarlier ? (
                <span className="inline-flex items-center gap-1.5">
                  <Spinner size="sm" className="text-muted-foreground/40" />
                  正在加载更早消息…
                </span>
              ) : historyMoreAvailable === false ? (
                '已到最早消息'
              ) : (
                <span className="inline-flex items-center gap-1">
                  <ArrowUp size={12} className="shrink-0" aria-hidden />
                  加载更早消息
                </span>
              )}
            </ConversationHistoryButton>
          </div>
        )}
        {!onLoadEarlierHistory && hasEarlierGroups && (
          <div className="flex justify-center py-3">
            <ConversationHistoryButton
              type="button"
              className="rounded-md border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={loadEarlierGroups}
            >
              加载更早消息（还剩 {resolvedVisibleGroupStart} 组）
            </ConversationHistoryButton>
          </div>
        )}
        {!hasContent && !showRuntimeStatus && !runtimeDisplay.active && observedActivity !== 'active' ? (
          <EmptyState />
        ) : (
          <>
            {/* 统一时间线：SDK 消息组和持久化图片卡按创建时间合并，卡片不依赖 tool nesting。 */}
            {visibleTimeline.map((item) => {
              if (item.kind === 'image') return <AgentImageGenerationCardView key={`generation:${item.id}`} card={item.card} />
              const group = item.group
              const isLive = liveGroupSet.has(group) || group === streamingTurnGroup
              // 只读历史：所有执行类操作入口都不暴露（真实拒绝在宿主，这里仅与之一致）。
              const shouldDisableActions = isLive || historyReadOnly
              // 会话活跃态（streaming）时禁用压缩/重试操作，
              // 防止用户误操作触发与正在运行的 agent session 冲突
              const isSessionActive = streaming || observedActivity === 'active' || activityUnconfirmed || runningDelegationCount > 0
              // 仅在最后一个 assistant-turn 上显示"已被用户中断" badge。
              // 被中断的一轮可能没有任何 assistant 输出（刚发消息就停止），此时磁盘上
              // 不存在新的 assistant-turn，findLast 会错误指向上一个有内容的轮次——
              // 先确认最后一条用户消息之后确实有助手输出，再比对是否为最后一轮。
              const isLastAssistantTurn = !streaming && stoppedByUser
                && group.type === 'assistant-turn'
                && hasAssistantOutputAfterLastUser(allGroups)
                && getGroupId(group) === getGroupId(allGroups.findLast((g) => g.type === 'assistant-turn') ?? group)
              // 「确认已读」按钮的「最新一轮」判据：同一 findLast 口径，但不依赖中断状态
              // （中断态不显示分叉/回退属预期，但未读仍应可确认）。
              const isLatestAssistantTurn = group.type === 'assistant-turn'
                && getGroupId(group) === getGroupId(allGroups.findLast((g) => g.type === 'assistant-turn') ?? group)
              // 最新一轮错误卡片的「重试」也走重新生成（截断+重发）；历史错误卡片不带这个回调，
              // 否则会用一个只认「最后一条用户消息」的锚点去截断与本卡片无关的最新一轮。
              const retryLatestTurn = shouldRegenerateFromRetry({ isLatestTurn: isLatestAssistantTurn, sessionActive: isSessionActive })
                ? onRegenerateLastTurn
                : undefined
              // 「修改重发」入口挂在**每一条**用户消息上（对齐 Chat 模式）：点击后该条消息原地
              // 变成编辑框，提交时由 AgentView 回退到该轮之前再重发。会话活跃
              //（流式/后台任务/子 Agent）时不暴露入口，避免与正在运行的 agent session 冲突。
              const canEditUserMessage = group.type === 'user'
                && !isGoalIterationMessage(group.message)
                && !isTaskSourceInput(group.message)
                && !shouldDisableActions
                && !isSessionActive
              return (
                <MessageGroupRenderer
                  key={getGroupId(group)}
                  sessionId={sessionId}
                  group={group}
                  allMessages={orderedSDKMessages}
                  historicalTaskSubjects={historicalTaskSubjects}
                  basePath={sessionPath || undefined}
                  basePaths={resolvedBasePaths}
                  draftRoot={resolvedDraftRoot}
                  onFork={shouldDisableActions ? undefined : onFork}
                  onExplore={shouldDisableActions ? undefined : onExplore}
                  onRewind={shouldDisableActions ? undefined : onRewind}
                  onRetry={shouldDisableActions ? undefined : (retryLatestTurn ?? onRetry)}
                  onRetryInNewSession={shouldDisableActions ? undefined : onRetryInNewSession}
                  onCompact={(shouldDisableActions || isSessionActive) ? undefined : onCompact}
                  onEditUserMessage={canEditUserMessage ? onEditUserMessage : undefined}
                  onSubmitEditUserMessage={onSubmitEditUserMessage}
                  onCancelEditUserMessage={onCancelEditUserMessage}
                  editingUserMessageUuid={editingUserMessageUuid ?? null}
                  isStreaming={isLive || undefined}
                  stoppedByUser={isLastAssistantTurn || undefined}
                  sessionModelId={sessionModelId}
                  showThinking={showThinking}
                  isLatestAssistantTurn={isLatestAssistantTurn}
                  runStartedAt={isLive ? startedAt : undefined}
                />
              )
            })}

            {/* 有实时助手内容时：显示运行指示器或占位（防止 streaming 结束到 Actions Bar 出现之间的高度跳动） */}
            {/* 不使用 mt：ConversationContent 的 gap-1(4px) 已提供间距，
                匹配内部 MessageActions 的 gap-0.5(2px)+mt-0.5(2px)=4px 间距 */}
            {/* 历史还在加载时（切回大会话）allGroups 为空，不能据此认为“本轮没有内容”，
                先只画不带头像的运行行，避免加载完成后同一轮再画一次头像。 */}
            {(hasLiveAssistantContent || messagesLoaded === false) && !suppressAgentRunning && (showAgentRunningIndicator || retrying) && (
              <div className={cn('pl-2.5 min-h-[28px]', preview.entry && 'agent-running-with-images')}>
                {retrying && <RetryingNotice retrying={retrying} />}
                {showAgentRunningIndicator && <AgentRunningIndicator startedAt={startedAt} trailing={preview.entry} />}
              </div>
            )}

            {/* 无实时助手内容时：显示完整气泡（含头像/名称/时间） */}
            {/* 注意：工具活动已通过 SDK 渲染路径（liveGroups）展示 */}
            {/* 本轮已有内容时只续接正文，不再画第二份头像/模型名：同一轮内的流式正文 */}
            {/* 属于上面那条消息，另起一个 header 会让人以为模型回了两条。 */}
            {!hasLiveAssistantContent && messagesLoaded !== false && !suppressAgentRunning && (showAgentRunningIndicator || visibleContent || retrying) && (
              <Message from="assistant">
                {!currentTurnHasAssistantContent && (
                  <MessageHeader
                    model={agentStreamingModel}
                    time={formatMessageTime(startedAt ?? Date.now())}
                    logo={<AssistantLogo model={streamingModelId} />}
                  />
                )}
                <MessageContent>
                  {retrying && <RetryingNotice retrying={retrying} />}
                  {visibleContent ? (
                    <>
                      <div className={cn('space-y-2')}>
                        {visibleContentBlocks.map((block, index) => (
                          <ContentBlock
                            key={index}
                            block={block}
                            allMessages={orderedSDKMessages}
                            basePath={sessionPath || undefined}
                            basePaths={resolvedBasePaths}
                            index={index}
                            dimmed={hasVisibleTextContent && block.type !== 'text'}
                            isStreaming={streaming}
                            isTailBlock={index === visibleContentBlocks.length - 1}
                            showThinking={showThinking}
                          />
                        ))}
                      </div>
                      {showAgentRunningIndicator && <AgentRunningIndicator startedAt={startedAt} trailing={preview.entry} />}
                    </>
                  ) : (
                    showAgentRunningIndicator && <AgentRunningIndicator startedAt={startedAt} trailing={preview.entry} />
                  )}
                </MessageContent>
              </Message>
            )}

            {/* 压缩中指示器：由 isCompacting flag 驱动的尾部元素，compact_boundary 到达时 flag 翻 false 自然消失，
                视觉上被流中新出现的"上下文已压缩"分隔符无缝替换 */}
            {streamState?.isCompacting && <CompactingIndicator />}

            {!activityUnconfirmed && showRuntimeStatus && !suppressAgentRunning && (
              <div className="pl-2.5 min-h-[28px]">
                <AgentRuntimeStatus display={runtimeDisplay} />
              </div>
            )}

          </>
        )}
      </ConversationContent>
      <ScrollMinimap items={minimapItems} onRequestEarlier={requestEarlierNavigation} railHostRef={minimapHostRef} />
      <ConversationScrollButton />
      {allUserMessagesData.length > 0 && (
        <StickyUserMessage userMessages={allUserMessagesData} />
      )}
    </Conversation>
      <AgentHistorySelectionLayer sessionId={sessionId} rootRef={historySelectionRootRef} explorationEnabled={!historyReadOnly && explorationEnabled && agentRuntime === 'pi'} />
    </div>
    {preview.lightbox}
    </BasePathsProvider>
    </FileAccessSessionProvider>
  )

  // opt-in React Profiler：未启用时直接返回原 JSX（不引入额外节点）；启用时只包一层 Profiler。
  if (!REACT_PROFILE_ENABLED) return conversationTree
  return (
    <React.Profiler
      id={REACT_PROFILE_ID}
      onRender={(id, phase, actualDuration, baseDuration, startTime, commitTime) => {
        recordReactProfileCommit(id, phase, actualDuration, baseDuration, startTime, commitTime)
      }}
    >
      {conversationTree}
    </React.Profiler>
  )
}
