import { useAgentHistoryContext } from './agent-history-context'
import { PluginMessageActions } from '@/components/plugins/PluginEntries'
/**
 * SDKMessageRenderer — 渲染 SDKMessage 对象
 *
 * 支持两种渲染模式：
 * 1. 单条消息：SDKMessageRenderer（用于实时流式消息）
 * 2. Turn 分组：AssistantTurnRenderer（用于持久化消息，一个 turn 一个 header）
 *
 * Turn 分组规则：
 * - 用户消息后到下一条用户消息之间的所有 assistant 消息组成一个 turn
 * - user(tool_result) 消息属于当前 turn（不中断分组）
 * - system 消息独立渲染
 */

import * as React from 'react'
import { extractUserText, isUserInputMessage, stripUserContextBlocks } from '@profer/session-core'
import { isGoalIterationMessage, projectMessageProvenance } from '@profer/shared'
import { isScheduledTaskInput, isTaskSourceInput, projectTaskInputTimeline } from '@/lib/task-input-timeline'
import { getAgentMessageIdentity } from '@/lib/agent-message-identity'
import { useOpenSession } from '@/hooks/useOpenSession'
import { Bot, Loader2, AlertTriangle, FileText, FileImage, Download, Split, GitFork, Undo2, RotateCw, Pencil, Plus, Minimize2, Wrench, Settings, ExternalLink, Quote, Clock, GitBranch, Wallet, Cpu, PackageOpen, Target } from 'lucide-react'
import { useAtomValue, useSetAtom } from 'jotai'
import { cn } from '@/lib/utils'
import { parseQuotedSelectionRefs, type ParsedQuotedSelectionRef } from '@/lib/quoted-selection'
import { resolveUserMessagePopIn } from '@/lib/user-message-pop-in'
import { ImageLightbox } from '@profer/ui/primitives/image-lightbox'
import {
  ChatImageContextMenu,
  useCopyChatImageAction,
} from '@/components/chat/chat-image-context-menu'
import { ContentBlock } from './ContentBlock'
import { AgentTurnImageOutput } from './AgentTurnImageOutput'
import { collectTurnContextImageOutputs, collectTurnImageOutputs } from './turn-image-outputs'
import { TimelineNoticeCard } from './TimelineNoticeCard'
import { TaskProgressCard } from './TaskProgressCard'
import { TurnFileChangesSummary, buildTurnFileNameMap } from './TurnFileChangesSummary'
import { ProcessBlockGroup } from './ProcessBlockGroup'
import { VisualizationResultInline } from '@/components/visualization/InlineVisualization'
import { visualizationsAtom } from '@/atoms/visualization-atoms'
import { visualizationsForTurn } from '@/lib/visualization-projection'
import { deriveAssistantTurnBlocks, buildAssistantTurnRenderItems, buildCompletedToolResultIds, shouldExpandThinkingByDefault, type StableContentBlock, type AssistantTurnRenderItem } from './render-block-derivation'
import { applyRenderWindow, DEFAULT_RENDER_WINDOW } from './render-window'
import { useProcessFoldGate } from './process-fold-gate'
import { FoldedSegmentsRegion } from './FoldedSegmentsRegion'
import { extractToolResultText, isTaskProgressTool, parseTaskCreateResult } from './task-progress'
import { normalizeThinkTagsInContentBlocks } from './thinking-tag-parser'
import { DurationBadge } from './AgentMessages'
import {
  Message,
  MessageHeader,
  MessageContent,
  MessageActions,
  MessageAction,
  MessageResponse,
  UserMessageContent,
  TurnFileMapProvider,
} from '@/components/ai-elements/message'
import { UserAvatar } from '@/components/chat/UserAvatar'
import { CopyButton } from '@/components/chat/CopyButton'
import { Button } from '@profer/ui/primitives/button'
import { Badge } from '@profer/ui/primitives/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { formatMessageTime } from '@/components/chat/ChatMessageItem'
import { getModelLogo, resolveModelDisplayName, resolveModelProvider } from '@/lib/model-logo'
import { userProfileAtom } from '@/atoms/user-profile'
import { channelsAtom, requestModelSelectorOpen } from '@/atoms/chat-atoms'
import { agentProcessGroupsKeepExpandedAtom, agentSessionsAtom, currentAgentSessionIdAtom, resolvedBlobMessagesAtom, unviewedCompletedSessionIdsAtom } from '@/atoms/agent-atoms'
import { manualReadConfirmEnabledAtom } from '@/atoms/agent-unread-settings'
import { shouldShowConfirmReadButton } from '@/lib/confirm-read-button'
import { ConfirmReadButton } from './ConfirmReadButton'
import { agentInterruptionMapAtom } from '@/atoms/preview-atoms'
import { activeSessionIdAtom } from '@/atoms/tab-atoms'
import { automationsAtom, automationFormAtom, automationToDraft } from '@/atoms/automation-atoms'
import { planningTabAtom } from '@/atoms/planning-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { environmentCheckDialogOpenAtom } from '@/atoms/environment'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKUserMessage,
  SDKSystemMessage,
  SDKContentBlock,
  SDKResultMessage,
  AgentEventUsage,
  SDKToolUseBlock,
  SDKToolResultBlock,
  RecoveryAction,
} from '@profer/shared'
import {
  THINKING_SIGNATURE_ERROR_CODE,
  THINKING_SIGNATURE_ERROR_TITLE,
  THINKING_SIGNATURE_ERROR_MESSAGE,
  isThinkingSignatureError,
  readSessionBlobRefs,
  resolveContextWindowFromModelUsage,
} from '@profer/shared'
import type { ToolActivity } from '@/atoms/agent-atoms'

// ===== SDKMessageRenderer Props =====

export interface SDKMessageRendererProps {
  /** 要渲染的消息 */
  message: SDKMessage
  /** 所有消息（用于 ContentBlock 内查找工具结果） */
  allMessages: SDKMessage[]
  /** 相对路径解析基准 */
  basePath?: string
  /** 附加目录候选，用于解析相对文件路径。 */
  basePaths?: string[]
  /** 是否显示消息头部（模型 icon + 名称），默认 true */
  showHeader?: boolean
  /** 用户在前端选择的模型 ID（优先用于显示名称） */
  sessionModelId?: string
}

// ===== system 消息：上下文压缩分割线 =====

function getProvenanceAuthorLabel(message: SDKMessage | undefined): string {
  const author = projectMessageProvenance(message?._provenance)?.author
  if (!author) return '未知作者'
  const labels: Record<string, string> = {
    user: '用户', agent: 'Agent', automation: '定时任务', external: '外部请求', system: 'Profer', unknown: '未知作者',
  }
  return labels[author.type] ?? '未知作者'
}

function CompactBoundaryDivider(): React.ReactElement {
  return (
    <div className="flex items-center gap-3 my-4 px-1">
      <div className="flex-1 h-px bg-border/40" />
      <span className="shrink-0 text-[11px] text-muted-foreground/60 px-2 py-0.5 rounded-full border border-border/30 bg-muted/20">
        上下文已压缩
      </span>
      <div className="flex-1 h-px bg-border/40" />
    </div>
  )
}

/**
 * Goal 迭代分隔条：Goal 每轮注入的控制 prompt（预算/契约/goal_result 协议）是机器协议，
 * 不渲染为用户气泡，只留一条轻量分隔标记，同时充当 turn 边界防止多轮合并。
 */
function GoalIterationDivider({ iteration }: { iteration?: number }): React.ReactElement {
  return (
    <div className="flex items-center gap-3 my-4 px-1" data-testid="goal-iteration-divider">
      <div className="flex-1 h-px bg-primary/20" />
      <span className="shrink-0 flex items-center gap-1 text-[11px] text-primary/70 px-2 py-0.5 rounded-full border border-primary/20 bg-primary/[0.06]">
        <Target className="size-3" aria-hidden="true" />
        {typeof iteration === 'number' ? `Goal 自动迭代 · 第 ${iteration} 轮` : 'Goal 自动迭代'}
      </span>
      <div className="flex-1 h-px bg-primary/20" />
    </div>
  )
}

function formatSystemToolName(toolName: string): string {
  const parts = toolName.split('__')
  if (parts[0] === 'mcp' && parts.length >= 3) {
    return `${parts[1]} / ${parts.slice(2).join('__')}`
  }
  return toolName
}

/** 系统提示条：宿主侧拦下的操作（Skill 未加载、压缩被跳过等）直接给用户看，不依赖模型转述。 */
function AgentNotice({ message, fallback }: { message: SDKSystemMessage; fallback: string }): React.ReactElement {
  const text = typeof message.message === 'string' && message.message.length > 0 ? message.message : fallback
  return (
    <TimelineNoticeCard tone="warning">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-text" />
        <p className="min-w-0 break-words">{text}</p>
      </div>
    </TimelineNoticeCard>
  )
}

/**
 * v0.16.26 曾把「已加载 Skill」写成同一个 `skill_routing_notice` 的成功提示。
 * 该提示已移除；历史 JSONL 里仍然落盘过这类消息，不能再按警告样式补渲染。
 */
function isLegacySkillAppliedNotice(message: SDKSystemMessage): boolean {
  return typeof message.message === 'string' && message.message.startsWith('已加载 Skill')
}

/** 来源事实展示复用中性 token，不使用警告样式或推断可访问的跳转链接。 */
function TaskTriggerNotice({ message, taskInput, basePath, basePaths }: { message: SDKSystemMessage | SDKUserMessage; taskInput?: SDKUserMessage; basePath?: string; basePaths?: string[] }): React.ReactElement {
  const provenance = projectMessageProvenance(message._provenance)
  const sourceReference = provenance?.source
  const sourceSessionId = sourceReference?.type === 'session' ? sourceReference.id
    : sourceReference?.type === 'run' && provenance?.author.type === 'agent' ? provenance.author.id
      : undefined
  const sessions = useAtomValue(agentSessionsAtom)
  const automations = useAtomValue(automationsAtom)
  const openSession = useOpenSession()
  const setForm = useSetAtom(automationFormAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setPlanningTab = useSetAtom(planningTabAtom)
  const sourceSession = sourceSessionId ? sessions.find(session => session.id === sourceSessionId) : undefined
  const sourceAutomation = sourceReference?.type === 'automation'
    ? automations.find(automation => automation.id === sourceReference.id) : undefined
  const actorLabels: Record<string, string> = {
    user: '用户输入', agent: 'Agent 任务交接', automation: '定时任务触发',
    external: '外部请求', system: '系统任务接续', unknown: '未知来源',
  }
  const readableSource = sourceSessionId
    ? sourceSession ? `来自会话「${sourceSession.title}」` : '来源会话不可访问'
    : sourceReference?.type === 'automation'
      ? sourceAutomation ? `来自定时任务「${sourceAutomation.name}」` : '来源定时任务不可访问'
      : sourceReference?.type === 'task' ? '来自上级任务'
        : sourceReference?.type === 'request' ? '来自外部请求'
          : sourceReference?.type === 'message' ? '关联到来源消息'
            : undefined
  const scheduled = taskInput && isScheduledTaskInput(taskInput)
  const readableSummary = scheduled ? '定时任务触发' : provenance
    ? actorLabels[provenance.author.type] ?? '未知来源'
    : '历史任务来源'
  const taskText = taskInput ? stripUserContextBlocks(stripScheduledRunMarker(extractUserText(taskInput) ?? '')) : undefined
  const createdAt = extractMeta(message).createdAt
  const taskReturnReferences = '_taskReturnReferences' in message && Array.isArray(message._taskReturnReferences) ? message._taskReturnReferences : []
  const hasTaskReturns = taskReturnReferences.length > 0
  return (
    <TimelineNoticeCard data-testid="task-trigger-notice">
      <div>
        <div className="flex items-center gap-2 font-medium text-foreground/80">
          {scheduled ? <Clock className="size-4 shrink-0" aria-hidden="true" /> : <Bot className="size-4 shrink-0" aria-hidden="true" />}
          <span>{hasTaskReturns ? '子会话返回' : readableSummary}</span>
          {createdAt !== undefined && <span className="ml-auto text-xs font-normal text-muted-foreground">{formatMessageTime(createdAt)}</span>}
        </div>
        {!hasTaskReturns && readableSource && <p className="mt-1.5 break-words text-muted-foreground">{readableSource}</p>}
        {!provenance && !taskInput && !hasTaskReturns && <p className="mt-1.5 text-muted-foreground">此历史来源记录缺少可验证的来源信息。</p>}
        {taskText && !hasTaskReturns && <div className="mt-3"><MessageResponse basePath={basePath} basePaths={basePaths}>{taskText}</MessageResponse></div>}
        {sourceSession && <Button variant="ghost" size="sm" className="mt-2 h-8 px-2 text-[length:inherit]" onClick={() => openSession('agent', sourceSession.id, sourceSession.title)}><ExternalLink className="mr-1.5 size-4" />查看来源会话</Button>}
        {sourceAutomation && <Button variant="ghost" size="sm" className="mt-2 h-8 px-2 text-[length:inherit]" onClick={() => {
          setPlanningTab('automations')
          setActiveView('planning')
          setForm({ open: true, draft: automationToDraft(sourceAutomation) })
        }}><Clock className="mr-1.5 size-4" />查看定时任务</Button>}
        {hasTaskReturns && <div className="mt-2 space-y-2" data-testid="task-return-section">
          {taskReturnReferences.map((reference, index) => {
            const sourceSession = sessions.find(session => session.id === reference.sessionId)
            const status = reference.status === 'completed' ? '已完成' : reference.status === 'failed' ? '失败' : reference.status === 'cancelled' ? '已取消' : '已中断'
            return <Button key={`${reference.sessionId}:${index}`} variant="ghost" className="flex h-auto min-h-12 w-full min-w-0 justify-start gap-2 rounded-md bg-background/55 px-3 py-2 text-left" data-testid="task-return-card" title={`返回子会话「${reference.title}」查看`} onClick={() => openSession('agent', reference.sessionId, sourceSession?.title ?? reference.title)}>
              <GitBranch className="size-4 shrink-0 text-primary/80" />
              <span className="min-w-0 flex-1 truncate font-medium">{reference.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">子会话返回 · {status}</span>
              <ExternalLink className="size-4 shrink-0 text-muted-foreground" />
            </Button>
          })}
        </div>}
      </div>
    </TimelineNoticeCard>
  )
}

function PermissionDeniedNotice({ message }: { message: SDKSystemMessage }): React.ReactElement {
  const toolName = typeof message.tool_name === 'string' ? formatSystemToolName(message.tool_name) : undefined
  const denialMessage = typeof message.message === 'string' ? message.message : undefined
  const reason = typeof message.decision_reason === 'string' ? message.decision_reason : undefined

  return (
    <TimelineNoticeCard tone="warning">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-text" />
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">自动审批已拒绝操作</span>
            {toolName && (
              <span className="rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {toolName}
              </span>
            )}
          </div>
          {denialMessage && (
            <p className="break-words text-muted-foreground">{denialMessage}</p>
          )}
          {reason && reason !== denialMessage && (
            <p className="break-words text-muted-foreground/70">{reason}</p>
          )}
        </div>
      </div>
    </TimelineNoticeCard>
  )
}

// ===== system 消息：正在压缩指示器（与 CompactBoundaryDivider 同款横线样式，pill 内带 spinner） =====

export function CompactingIndicator(): React.ReactElement {
  return (
    <div className="flex items-center gap-3 my-4 px-1">
      <div className="flex-1 h-px bg-border/40" />
      <span className="shrink-0 inline-flex items-center gap-1.5 text-[11px] text-muted-foreground/70 px-2 py-0.5 rounded-full border border-border/30 bg-muted/20">
        <Loader2 className="size-3 animate-spin" />
        正在压缩...
      </span>
      <div className="flex-1 h-px bg-border/40" />
    </div>
  )
}

// ===== 辅助：从 SDKMessage 提取元数据 =====

interface MessageMeta {
  createdAt?: number
}

function extractMeta(message: SDKMessage): MessageMeta {
  const msg = message as Record<string, unknown>
  return {
    createdAt: typeof msg._createdAt === 'number' ? msg._createdAt : undefined,
  }
}

/** 从 turn 消息列表中提取 result 消息的耗时和用量数据 */
export function extractTurnUsage(
  turnMessages: SDKMessage[],
  sessionModelId?: string,
): { durationMs?: number; usage?: AgentEventUsage } {
  const toUsage = (message: SDKMessage): AgentEventUsage | undefined => {
    const raw = message as Record<string, unknown>
    const u = message.type === 'result'
      ? (message as SDKResultMessage).usage
      : ((message as SDKAssistantMessage).message?.usage)
    if (!u) return undefined
    const contextWindow = message.type === 'result'
      ? resolveContextWindowFromModelUsage(
        (message as SDKResultMessage).modelUsage,
        (message as SDKResultMessage)._channelModelId ?? sessionModelId,
      )
      : undefined
    return {
      inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens,
      cacheCreationTokens: u.cache_creation_input_tokens,
      ...(message.type === 'result' ? { costUsd: (message as SDKResultMessage).total_cost_usd, contextWindow } : {}),
    }
  }

  // 正常完成优先使用 result；异常停止/断流可能没有 result，回退到最后一条 assistant。
  for (const msg of turnMessages) {
    if (msg.type !== 'result') continue
    const raw = msg as Record<string, unknown>
    return {
      durationMs: typeof raw._durationMs === 'number' ? raw._durationMs : undefined,
      usage: toUsage(msg),
    }
  }

  for (let index = turnMessages.length - 1; index >= 0; index -= 1) {
    const msg = turnMessages[index]
    if (msg?.type !== 'assistant') continue
    const raw = msg as Record<string, unknown>
    const durationMs = typeof raw._durationMs === 'number' ? raw._durationMs : undefined
    const usage = toUsage(msg)
    if (durationMs !== undefined || usage !== undefined) return { durationMs, usage }
  }

  return {}
}

// ===== 辅助：从 user 消息中提取纯文本内容 =====
// extractUserText / isUserInputMessage 统一由 @profer/session-core 提供，
// 保证服务端分页 turn 边界与渲染层 groupIntoTurns 判定一致。

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function extractStructuredToolResultText(message: SDKUserMessage): string | undefined {
  const raw = message as unknown as Record<string, unknown>
  const result = raw.toolUseResult ?? raw.tool_use_result
  if (!isRecord(result)) return undefined
  try {
    return JSON.stringify(result)
  } catch {
    return undefined
  }
}

function extractToolResultForTask(message: SDKUserMessage, resultBlock: SDKToolResultBlock): string | undefined {
  return extractStructuredToolResultText(message) ?? extractToolResultText(resultBlock.content)
}

/**
 * 从结构化 tool_result 直接解析 TaskCreate 输出。
 *
 * 与 `parseTaskCreateResult(JSON.stringify(value))` 结果一致，但优先直接读取对象，
 * 避免为了取 id/subject 两个字段而序列化整个 tool_use_result —— 该字段在 Pi runtime 下
 * 是 tool_result 正文的完整副本，单条可达数 MB，在流式期间逐帧序列化会造成大量临时分配。
 */
function parseTaskCreateResultFromStructuredValue(
  value: Record<string, unknown>,
): { id: string; subject?: string } | null {
  const task = value.task
  if (isRecord(task) && (typeof task.id === 'string' || typeof task.id === 'number')) {
    return {
      id: String(task.id),
      subject: typeof task.subject === 'string' ? task.subject : undefined,
    }
  }

  // result 可能被包在 content block 数组里：[{type:"text",text:'{"task":{...}}'}]
  const extracted = extractToolResultText(value)
  if (extracted) {
    const parsed = parseTaskCreateResult(extracted)
    if (parsed) return parsed
  }

  // 兜底：与 parseTaskCreateResult(JSON.stringify(value)) 完全一致（仅在上述快路径均未命中时执行）
  return parseTaskCreateResult(JSON.stringify(value))
}

// ===== 辅助：判断 user 消息是否为真正的人类用户输入（非工具结果/子代理提示） =====
// 见文件头 import：isUserInputMessage 引自 @profer/session-core（与服务端分页共用同一判据）

// ===== 助手头像 =====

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

// ===== Turn 分组类型 =====

export interface AssistantTurn {
  type: 'assistant-turn'
  /** 当前 turn 内所有 assistant 消息 */
  assistantMessages: SDKAssistantMessage[]
  /** 当前 turn 内所有消息（含 tool_result user 消息，供工具结果查找） */
  turnMessages: SDKMessage[]
  /** 仅供文件汇总：自动压缩前段为 null，末段接收整轮消息。 */
  fileChangeMessages?: SDKMessage[] | null
  /** 模型名称（取首条 assistant 消息的 model） */
  model?: string
  /** 创建时间（取首条 assistant 消息的时间） */
  createdAt?: number
  /**
   * 该 turn 由后台任务完成通知（task_notification）唤醒后开始。
   * 用于阻断与前一 turn 的合并，让自动唤醒的新输出独立成块，而不是被追加进上一轮的消息块。
   */
  startsAfterWake?: boolean
}

export type MessageGroup =
  | { type: 'user'; message: SDKUserMessage }
  | { type: 'system'; message: SDKSystemMessage }
  | AssistantTurn

/**
 * 将 SDKMessage 列表分组为可渲染的 Turn
 *
 * 规则：
 * 1. user（真正用户输入）→ 单独的 user group
 * 2. assistant + user(tool_result) + assistant... → 合并为一个 assistant-turn
 * 3. system（compact_boundary / compacting / permission_denied / compact_skipped 等）→ 独立渲染，其他归入当前 turn
 * 4. 其他类型（result, tool_progress 等）→ 归入当前 assistant-turn
 * 5. 后处理：合并相邻同模型的 assistant-turn（处理子代理切换模型导致的碎片化）
 */
export function groupIntoTurns(messages: SDKMessage[], sessionModelId?: string): MessageGroup[] {
  const groups: MessageGroup[] = []
  let currentTurn: AssistantTurn | null = null
  // 当前用户轮次内最近的 assistant-turn（跨 compact_boundary 保留）。
  // 自动压缩会把同一轮切成「压缩前 / 压缩后」两段：压缩后没有新输出时，整轮 result
  // 落在 boundary 之后、currentTurn 已为 null。耗时属于整轮（含压缩前 + 压缩），必须
  // 回挂到这最后一个 assistant-turn 上，而不是丢弃；压缩后仍有新输出时 result 正常
  // 归入最新 turn，自然就是「挂在最后」。
  const runState: { lastAssistantTurn: AssistantTurn | null } = { lastAssistantTurn: null }
  // 收到后台任务完成通知（task_notification）后，若没有用户输入就直接出现新的 assistant 输出，
  // 说明这是自动唤醒的新一轮，应另起独立消息块，而不是续接上一轮。
  // 注意：不能用 result 做信号——正常对话每轮也以 result 结束，会误伤普通回复。
  let pendingWakeBoundary = false
  let allowCompactResult = false

  const flushTurn = (): void => {
    if (currentTurn && currentTurn.assistantMessages.length > 0) {
      groups.push(currentTurn)
      runState.lastAssistantTurn = currentTurn
    }
    currentTurn = null
  }

  for (const msg of messages) {
    if (msg.type === 'user') {
      const userMsg = msg as SDKUserMessage
      if (isGoalIterationMessage(userMsg)) {
        // Goal 迭代控制消息 → 独立分隔条，作为 turn 边界但不进入 turn 消息
        flushTurn()
        groups.push({ type: 'user', message: userMsg })
        runState.lastAssistantTurn = null
        pendingWakeBoundary = false
      } else if (isUserInputMessage(userMsg)) {
        // 真正的用户输入 → 结束当前 turn，开始新段落。
        // 新 run 不得继承上一轮的 turn，否则新 run 的 result 会回挂到旧回复上。
        flushTurn()
        groups.push({ type: 'user', message: userMsg })
        runState.lastAssistantTurn = null
        pendingWakeBoundary = false
      } else {
        // tool_result 消息 → 归入当前 turn
        if (currentTurn) {
          currentTurn.turnMessages.push(msg)
        }
      }
    } else if (msg.type === 'assistant') {
      const aMsg = msg as SDKAssistantMessage
      // 跳过重放消息
      if (aMsg.isReplay) continue

      if (!currentTurn) {
        // 开始新 turn
        const meta = extractMeta(msg)
        currentTurn = {
          type: 'assistant-turn',
          assistantMessages: [aMsg],
          turnMessages: [msg],
          model: aMsg._channelModelId || aMsg.message?.model || sessionModelId,
          createdAt: meta.createdAt,
          // 紧跟在后台任务唤醒之后的新 turn：阻断与上一轮的合并
          startsAfterWake: pendingWakeBoundary || undefined,
        }
        pendingWakeBoundary = false
      } else {
        // 继续当前 turn
        currentTurn.assistantMessages.push(aMsg)
        currentTurn.turnMessages.push(msg)
      }
    } else if (msg.type === 'system') {
      const sysMsg = msg as SDKSystemMessage
      // 仅需要独立渲染的 system 消息才中断 turn（compact_boundary / compacting / permission_denied / interruption_record / skill_routing_notice / compact_skipped）
      // 其他 system 消息（如 init、task_started、task_progress）归入当前 turn，不中断分组
      if (sysMsg.subtype === 'task_trigger' || sysMsg.subtype === 'compact_boundary' || sysMsg.subtype === 'compacting' || sysMsg.subtype === 'permission_denied' || sysMsg.subtype === 'interruption_record' || sysMsg.subtype === 'skill_routing_notice' || sysMsg.subtype === 'compact_skipped') {
        flushTurn()
        allowCompactResult = isAutomaticCompact(sysMsg)
        groups.push({ type: 'system', message: sysMsg })
      } else if (sysMsg.subtype === 'task_notification') {
        // 后台任务完成通知：仅在没有进行中的 turn 时标记唤醒边界（真正的唤醒场景）。
        // 若当前有 turn 正在进行，归入当前 turn 不截断。
        if (currentTurn) {
          currentTurn.turnMessages.push(msg)
        } else {
          pendingWakeBoundary = true
          // 后台唤醒是新一轮边界：不让随后的 result 回挂到唤醒前的旧 turn。
          runState.lastAssistantTurn = null
        }
      } else if (currentTurn) {
        currentTurn.turnMessages.push(msg)
      }
    } else {
      // result, tool_progress 等 → 归入当前 turn
      // prompt_suggestion 不属于对话转录，不入 turn，避免被当作文本附加到助手消息末尾
      const messageType = (msg as { type: string }).type
      if (messageType === 'prompt_suggestion') {
        continue
      }
      if (currentTurn) {
        currentTurn.turnMessages.push(msg)
      } else if (messageType === 'result') {
        // 自动压缩后本轮没有继续产出：整轮 result 落在 compact_boundary 之后，
        // 当前没有 turn 可接收。回挂到该轮最后一个 assistant-turn，让耗时（已含
        // 压缩前 + 压缩）仍显示在最后一条回复上，而不是被静默丢弃。
        const fallbackTurn = runState.lastAssistantTurn
        if (fallbackTurn) {
          // 耗时保留原回挂规则；独立系统消息后的账本不应回填到旧回复。
          if (!allowCompactResult && 'proferFileChanges' in msg) {
            fallbackTurn.fileChangeMessages ??= fallbackTurn.turnMessages.slice()
          }
          fallbackTurn.turnMessages.push(msg)
        }
      }
    }
  }

  flushTurn()
  const merged = mergeAdjacentTurns(groups)
  projectCompactedFileChanges(merged)
  return merged
}

function isAutomaticCompact(message: SDKSystemMessage): boolean {
  const boundary = message as SDKSystemMessage & { compact_metadata?: { trigger?: string } }
  return boundary.subtype === 'compact_boundary' && boundary.compact_metadata?.trigger !== 'manual'
}

/** 不合并正文、工具活动或计时，只把连续自动压缩段的文件展示权交给最后一段。 */
function projectCompactedFileChanges(groups: MessageGroup[]): void {
  let previous: AssistantTurn | undefined
  let compacted = false
  for (const group of groups) {
    if (group.type === 'system') {
      if (group.message.subtype === 'compacting') continue
      if (isAutomaticCompact(group.message)) {
        compacted = true
        continue
      }
    }
    if (group.type !== 'assistant-turn') {
      previous = undefined
    } else {
      const previousId = previous?.assistantMessages[0]?.session_id
      const nextId = group.assistantMessages[0]?.session_id
      if (previous && compacted && !group.startsAfterWake
        && (!previousId || !nextId || previousId === nextId)
        && !previous.turnMessages.some(message => message.type === 'result')) {
        const combined = previous.fileChangeMessages ?? previous.turnMessages.slice()
        combined.push(...(group.fileChangeMessages ?? group.turnMessages))
        previous.fileChangeMessages = null
        group.fileChangeMessages = combined
      }
      previous = group
    }
    compacted = false
  }
}

/**
 * 后处理：合并同一用户轮次内的相邻 assistant-turn。
 *
 * 拆块来源有两类：
 * 1. 子代理（如 haiku）执行多个工具调用时，中间的 user(tool_result) 消息把 turn 拆成碎片；
 * 2. 流式期间插进来的断组 system 消息（compacting / interruption_record 等渲染为 null，
 *    用户看不到分隔），或模型 id 在同一轮里变了（`global:` / `cn:` 前缀差异）。
 *
 * 两类都不应该让用户看到第二个模型头像：一条用户消息只对应一个助手块。因此这里只按
 * 「是否还是同一轮」合并，不再要求 model 相同；头像取首条 assistant 消息的模型。
 * 仍然阻断合并的只有：真正的用户输入、可见的分隔条（压缩边界 / 审批拒绝 / 压缩跳过）、
 * 以及后台任务唤醒后开始的新一轮。
 */
function mergeAdjacentTurns(groups: MessageGroup[]): MessageGroup[] {
  if (groups.length <= 1) return groups

  const result: MessageGroup[] = []

  for (const group of groups) {
    if (group.type !== 'assistant-turn') {
      result.push(group)
      continue
    }

    // 后台任务唤醒后开始的 turn：独立成块，不向前合并。
    if (group.startsAfterWake) {
      result.push(group)
      continue
    }

    // 向前查找可合并的 assistant-turn（跳过非 user-input 的中间 group）
    let mergeTargetIdx = -1
    for (let i = result.length - 1; i >= 0; i--) {
      const prev = result[i]!
      if (prev.type === 'user') break // 真正的用户输入阻断合并
      if (prev.type === 'system' && ['task_trigger', 'compact_boundary', 'permission_denied', 'compact_skipped'].includes((prev.message as SDKSystemMessage).subtype ?? '')) break
      if (prev.type === 'assistant-turn') {
        mergeTargetIdx = i
        break
      }
      // system 或其他 group：继续向前查找
    }

    if (mergeTargetIdx >= 0) {
      const target = result[mergeTargetIdx] as AssistantTurn
      target.assistantMessages.push(...group.assistantMessages)
      target.turnMessages.push(...group.turnMessages)
    } else {
      result.push(group)
    }
  }

  return result
}

function buildTaskProgressData(
  topLevelBlocks: SDKContentBlock[],
  turnMessages: SDKMessage[],
): {
  taskActivities: ToolActivity[]
} {
  const taskBlocks: SDKToolUseBlock[] = []

  for (const block of topLevelBlocks) {
    if (block.type === 'tool_use' && isTaskProgressTool((block as SDKToolUseBlock).name)) {
      taskBlocks.push(block as SDKToolUseBlock)
    }
  }

  // 只提取 task 工具对应的 tool_result：turn 内其余工具结果不会被本函数消费，
  // 提前跳过可避免对它们做无谓的文本提取与大对象序列化。
  const toolResultMap = new Map<string, string>()
  if (taskBlocks.length > 0) {
    const wantedToolUseIds = new Set(taskBlocks.map((tb) => tb.id))
    for (const msg of turnMessages) {
      if (msg.type !== 'user') continue
      const userMsg = msg as SDKUserMessage
      const blocks = userMsg.message?.content
      if (!Array.isArray(blocks)) continue
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue
        const rb = b as SDKToolResultBlock
        if (!wantedToolUseIds.has(rb.tool_use_id)) continue
        const text = extractToolResultForTask(userMsg, rb)
        if (text) toolResultMap.set(rb.tool_use_id, text)
      }
    }
  }

  const taskActivities: ToolActivity[] = taskBlocks.map((tb) => ({
    toolUseId: tb.id,
    toolName: tb.name,
    input: tb.input as Record<string, unknown>,
    result: toolResultMap.get(tb.id),
    done: true,
  }))

  return { taskActivities }
}

/**
 * 扫描全部消息，构建跨 turn 的「历史 TaskCreate id → subject」映射。
 *
 * 早期把这部分逻辑放在 buildTaskProgressData 里，每个 AssistantTurnRenderer 渲染都要
 * 跑一次 → O(T × M)；流式期间 allMessages 引用每帧变化，useMemo 缓存失效，长会话
 * 雪崩。提升到 AgentMessages 顶层后只算一次，O(M)。
 */
export function buildHistoricalTaskSubjects(allMessages: SDKMessage[]): Map<string, string> {
  const historicalTaskSubjects = new Map<string, string>()

  // 第一轮：收集带 subject/description 的 TaskCreate（原实现在收尾阶段才 continue，
  // 这里提前筛选，等价但避免为不会被消费的 TaskCreate 解析结果）。
  const subjectFallbackByToolUseId = new Map<string, string>()
  for (const msg of allMessages) {
    if (msg.type !== 'assistant') continue
    const blocks = (msg as SDKAssistantMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      if (b.type !== 'tool_use' || (b as SDKToolUseBlock).name !== 'TaskCreate') continue
      const tb = b as SDKToolUseBlock
      const input = tb.input as Record<string, unknown>
      const subject = typeof input.subject === 'string'
        ? input.subject
        : typeof input.description === 'string'
          ? input.description
          : undefined
      if (subject) subjectFallbackByToolUseId.set(tb.id, subject)
    }
  }
  if (subjectFallbackByToolUseId.size === 0) return historicalTaskSubjects

  // 第二轮：只解析上述 TaskCreate 对应的 tool_result，其余工具结果一律跳过
  // （原实现对全部 tool_result 提取并序列化，其中绝大多数从未被消费）。
  const parsedByToolUseId = new Map<string, { id: string; subject?: string }>()
  for (const msg of allMessages) {
    if (msg.type !== 'user') continue
    const userMsg = msg as SDKUserMessage
    const blocks = userMsg.message?.content
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue
      const rb = b as SDKToolResultBlock
      if (!subjectFallbackByToolUseId.has(rb.tool_use_id)) continue
      const raw = userMsg as unknown as Record<string, unknown>
      const structured = raw.toolUseResult ?? raw.tool_use_result
      const parsed = isRecord(structured)
        ? parseTaskCreateResultFromStructuredValue(structured)
        : parseTaskCreateResult(extractToolResultText(rb.content))
      if (parsed) parsedByToolUseId.set(rb.tool_use_id, parsed)
    }
  }

  for (const [toolUseId, fallbackSubject] of subjectFallbackByToolUseId) {
    const parsedResult = parsedByToolUseId.get(toolUseId)
    if (parsedResult?.id) {
      historicalTaskSubjects.set(parsedResult.id, parsedResult.subject ?? fallbackSubject)
    }
  }

  return historicalTaskSubjects
}

// ===== 被外部化内容的「加载全文」入口 =====

function formatBlobBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 一轮里被外部化的消息。
 *
 * 落盘时超限消息里的大载荷被搬到 blob，行内只留前 2000 字片段
 * （见 `main/lib/blob-store.ts`）。这里给用户一个明确的入口，保证两件事：
 * 1. 「内容只剩片段」**不静默**——用户必须知道它被截过；
 * 2. 大内容**只在用户主动点击时**才读回渲染进程，不重新引发内存问题。
 *
 * 取回后写进 `resolvedBlobMessagesAtom`，由 `allSDKMessages` 覆盖回消息流，
 * 于是所有下游（工具结果查找、工具卡片的「显示全部」）自动看到完整内容。
 */
function ExternalizedContentNotice({ sessionId, messages }: { sessionId?: string; messages: SDKMessage[] }): React.ReactElement | null {
  const history = useAgentHistoryContext()
  const noticeAttempt = React.useRef<object | null>(null)
  React.useEffect(() => () => { noticeAttempt.current = null }, [history?.controller])
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(0)

  const targets = React.useMemo(
    () => messages
      .map((message) => ({ message, refs: readSessionBlobRefs(message) }))
      .filter((entry) => entry.refs.length > 0),
    [messages],
  )

  const handleLoadAll = React.useCallback(async (): Promise<void> => {
    if (!sessionId || !history || history.policy === 'unavailable') return
    const attempt = {}; noticeAttempt.current = attempt
    const valid = history.controller.captureCurrent()
    const revision = history.entry?.kind === 'core' ? history.entry.window?.revision : undefined
    const current = () => noticeAttempt.current === attempt && valid()
      && (history.controller.getSnapshot().entry?.kind !== 'core' ||
        (history.controller.getSnapshot().entry as Extract<typeof history.entry, { kind: 'core' }> | undefined)?.window?.revision === revision)
    setLoading(true); setFailed(0)
    let failures = 0
    for (const { message } of targets) {
      if (!current()) return
      try { await history.controller.hydrate(message) } catch { if (current()) failures++ }
    }
    if (current()) { setFailed(failures); setLoading(false) }
  }, [sessionId, targets, history])
  const missingIdentity = targets.some(({ message }) => typeof (message as { uuid?: unknown }).uuid !== 'string')
  const ambiguous = history?.entry?.kind === 'core' && targets.some(({ message }) => {
    const id = (message as { uuid?: unknown }).uuid
    return history.entry?.kind === 'core' && history.entry.window?.messages.filter(row => (row as { uuid?: unknown }).uuid === id).length !== 1
  })
  const unavailable = !history || history.policy === 'unavailable' || missingIdentity || ambiguous

  if (targets.length === 0) return null

  const segmentCount = targets.reduce((sum, entry) => sum + entry.refs.length, 0)
  const totalBytes = targets.reduce(
    (sum, entry) => sum + entry.refs.reduce((inner, ref) => inner + (ref.bytes || 0), 0),
    0,
  )

  return (
    <div className="flex items-center gap-2 rounded-lg border border-dashed border-border/60 px-3 py-2 text-[12px] text-muted-foreground/70">
      <PackageOpen className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {segmentCount} 段内容已外置（{formatBlobBytes(totalBytes)}），当前显示预览
      </span>
      <button
        type="button"
        onClick={handleLoadAll}
        disabled={loading || unavailable}
        title={unavailable ? '缺少当前窗口归属或唯一稳定消息标识，无法加载全文' : undefined}
        className="shrink-0 rounded px-2 py-0.5 text-[11px] transition-colors hover:bg-muted/60 disabled:opacity-50"
      >
        {loading ? '加载中…' : '加载全文'}
      </button>
      {unavailable && <span className="text-muted-foreground">当前窗口无法唯一定位原文</span>}
      {failed > 0 && (
        <span className="shrink-0 text-destructive">{failed} 段原文不可用</span>
      )}
    </div>
  )
}

// ===== AssistantTurnRenderer — 渲染一个完整的 assistant turn =====

export interface AssistantTurnRendererProps {
  turn: AssistantTurn
  /** 当前 Agent session；嵌入右侧探索分支时不能依赖全局父 session。 */
  sessionId?: string
  /** 所有消息（全局，供工具结果查找跨 turn 的结果） */
  allMessages: SDKMessage[]
  /** 跨 turn 历史 TaskCreate id → subject 映射（由父组件 useMemo 算一次后传入） */
  historicalTaskSubjects: Map<string, string>
  basePath?: string
  /** 附加目录候选，用于解析相对文件路径。 */
  basePaths?: string[]
  /** 草稿区判定基准（storageDir）；与 `basePath`（UI 根）不是同一个语义，见 TurnFileChangesSummary */
  draftRoot?: string
  /** 分叉回调（传入最后一条 assistant 消息的 uuid） */
  onFork?: (upToMessageUuid: string) => void
  /** 探索分支回调（Pi `/tree`；hover 分叉按钮时可用） */
  onExplore?: (upToMessageUuid: string) => void
  /** 回退回调（传入 assistant message uuid） */
  onRewind?: (assistantMessageUuid: string) => void
  /** 错误重试回调（仅当 turn 含错误消息时使用） */
  onRetry?: () => void
  /** 在新会话中重试回调（仅当 turn 含错误消息时使用） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  /** 是否正在流式输出中（隐藏操作栏） */
  isStreaming?: boolean
  /** 是否被用户中断 */
  stoppedByUser?: boolean
  /** 用户在前端选择的模型 ID（优先用于显示名称） */
  sessionModelId?: string
  /** 是否展示模型 thinking 块；由上层按内核 + 渠道判定（只回摘要的 GPT/Codex 系不展示）。 */
  showThinking?: boolean
  /** 该 turn 是否为当前会话最新一轮 assistant 回复（「确认已读」按钮的可见性判据之一）。 */
  isLatestAssistantTurn?: boolean
  /** 本轮运行的绝对开始时间戳（epoch ms）；仅流式 turn 需要，用于过程计时与状态条保持连续。 */
  startedAt?: number
}

export function AssistantTurnRenderer({ sessionId: sessionIdProp, turn, allMessages, historicalTaskSubjects, basePath, basePaths, draftRoot, onFork, onExplore, onRewind, onRetry, onRetryInNewSession, onCompact, isStreaming, stoppedByUser, sessionModelId, showThinking = true, isLatestAssistantTurn = false, startedAt }: AssistantTurnRendererProps): React.ReactElement | null {
  // 折叠区状态属于当前 turn，而不是瞬时的窗口/工具块组件；工具完成导致内容重算时保留用户选择。
  const [expandedProcessSegments, setExpandedProcessSegments] = React.useState(false)
  const [expandedReplySegments, setExpandedReplySegments] = React.useState(false)
  const channels = useAtomValue(channelsAtom)
  // 「确认已读」按钮：开关开启 ∧ 最新一轮 ∧ 该会话有未读。
  // 读未读集合（而非会话字段）与侧边栏菜单同源；开启态下它就是 completedButUnconfirmed 的派生。
  const manualReadConfirmEnabled = useAtomValue(manualReadConfirmEnabledAtom)
  const unviewedSessionIds = useAtomValue(unviewedCompletedSessionIdsAtom)
  const showConfirmReadButton = shouldShowConfirmReadButton({
    manualReadConfirmEnabled,
    isLatestAssistantTurn,
    sessionUnread: !!sessionIdProp && unviewedSessionIds.has(sessionIdProp),
  })
  const processGroupsKeepExpanded = useAtomValue(agentProcessGroupsKeepExpandedAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const sessionId = sessionIdProp ?? currentSessionId
  const setAgentInterruptionMap = useSetAtom(agentInterruptionMapAtom)
  const { enrichedBlocks, topLevelItems, topLevelBlocks, childBlocksMap, hasError, errorContent } = React.useMemo(
    () => deriveAssistantTurnBlocks(turn.assistantMessages, { isStreaming, getMessageIdentity: getAssistantMessageIdentity }),
    [turn.assistantMessages, isStreaming],
  )

  // 从 turnMessages 中提取 result 消息的耗时和用量
  const { durationMs, usage } = extractTurnUsage(turn.turnMessages, sessionModelId)

  // 只在用户点击停止时显示中断徽章。
  // aborted_streaming / aborted_tools 是流式追加消息时的软中断，语义是继续补充信息。
  const showStoppedBadge = !!stoppedByUser

  // 点击操作栏「已被用户中断」徽章：置位中断说明状态（输入框出现琥珀色 chip，与自动出现效果一致），并同步写 meta
  const handleInterruptBadgeClick = React.useCallback(() => {
    if (!sessionId) return
    const state = { reason: 'stopped_by_user' as const, label: '已被用户中断', at: Date.now() }
    setAgentInterruptionMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, state)
      return map
    })
    // 同步写 meta，保证与自动出现一致、重启可恢复
    window.electronAPI.updateAgentInterruptionState({ sessionId, state }).catch(console.error)
  }, [sessionId, setAgentInterruptionMap])

  // 检测是否有主要内容（text 块），用于决定 tool/thinking 是否 dimmed
  const hasTextContent = topLevelBlocks.some(
    (b) => b.type === 'text' && 'text' in b && !!(b as { text: string }).text?.trim()
  )

  // 本轮唯一可见产出就是思考（既没正文也没工具调用）时把思考块默认展开。
  // 纯工具轮次也有思考块，但那不是空回合，不应强行摊开。
  const expandThinkingByDefault = React.useMemo(
    () => shouldExpandThinkingByDefault(topLevelBlocks, turn.turnMessages),
    [topLevelBlocks, turn.turnMessages],
  )

  // Task 聚合数据（useMemo 防止每次渲染重算）
  const { taskActivities } = React.useMemo(() => {
    return buildTaskProgressData(topLevelBlocks, turn.turnMessages)
  }, [topLevelBlocks, turn.turnMessages])
  const imageOutputsByToolUseId = React.useMemo(() => collectTurnImageOutputs(turn.turnMessages), [turn.turnMessages])
  // send_local_image 只供模型查看，不提升到正文；过程展开时用紧凑缩略图展示。
  const contextImagesByToolUseId = React.useMemo(() => collectTurnContextImageOutputs(turn.turnMessages), [turn.turnMessages])
  // 流式期判断尾部正文能否提前外置：前置工具都已出结果时，这段 text 基本可确认是收尾回复。
  const completedToolResultIds = React.useMemo(() => buildCompletedToolResultIds(turn.turnMessages), [turn.turnMessages])
  const visualizationRecords = useAtomValue(visualizationsAtom)
  const turnVisualizations = React.useMemo(() => visualizationsForTurn(visualizationRecords.get(sessionId ?? '') ?? [], turn.turnMessages, allMessages), [visualizationRecords, sessionId, turn.turnMessages, allMessages])
  const renderItems = React.useMemo(() => {
    const items: AssistantTurnRenderItem<StableContentBlock>[] = buildAssistantTurnRenderItems(topLevelItems, {
      isStreaming, completedToolResultIds, imageOutputsByToolUseId, showThinking,
      promoteThinkingAsReply: expandThinkingByDefault,
    })
    return [...items, ...turnVisualizations.map((record) => ({ type: 'visualization' as const, record, identity: `visualization:${record.id}` }))]
  }, [topLevelItems, isStreaming, completedToolResultIds, imageOutputsByToolUseId, showThinking, expandThinkingByDefault, turnVisualizations])
  // 渲染窗口：过程与回复各自取尾部窗口，避免过程把回复挤出可视范围。
  // 展开/收起状态属于 turn；裁剪与分组保留已派生的稳定块身份。
  //
  // 过程区的折叠边界不随渲染即时前移：折叠会把已经渲染出来的过程段从 DOM 里移走，
  // 流式中每来一段就回收一段，用户看到的就是过程列表持续重排/闪动（而这些段早已挂载过，
  // 裁掉省不到创建成本）。边界只在过程内容未挂载时推进，收益落在重新展开与加载历史轮。
  const processSegmentCount = React.useMemo(() => {
    let count = 0
    for (const item of renderItems) {
      if (item.type === 'process-group') count += item.items.length
    }
    return count
  }, [renderItems])
  const processFoldGate = useProcessFoldGate(processSegmentCount, DEFAULT_RENDER_WINDOW.processSegments)
  // 折叠摘要按「本组完整过程段」计数；状态步数也必须基于完整轮过程块，避免渲染窗口裁剪后少算。
  // 窗口只裁 DOM，不应让摘要少算被窗口折叠的思考/工具/过程正文；窗口后的组是完整组的后缀，用末段原始 index 反查完整列表。
  const fullProcessBlocksByLastIndex = React.useMemo(() => {
    const map = new Map<string, SDKContentBlock[]>()
    const allProcessBlocks: SDKContentBlock[] = []
    for (const item of renderItems) {
      if (item.type !== 'process-group' || item.items.length === 0) continue
      const blocks = item.items.map(entry => entry.block)
      allProcessBlocks.push(...blocks)
      const last = item.items[item.items.length - 1]!
      map.set(String(last.index), blocks)
    }
    return { byLastIndex: map, all: allProcessBlocks }
  }, [renderItems])
  const { items: windowedItems, foldedProcessItems, foldedReplyRenderItems } = React.useMemo(
    () => applyRenderWindow(renderItems, DEFAULT_RENDER_WINDOW, { processFoldCount: processFoldGate.foldCount }),
    [renderItems, processFoldGate.foldCount],
  )
  // 折叠段只在第一个可见过程组里渲染一次（展开时由 FoldedSegmentsRegion 补全更早的段）。
  const firstVisibleProcessGroupIndex = React.useMemo(
    () => windowedItems.findIndex((item) => item.type === 'process-group'),
    [windowedItems],
  )
  const firstReplyIndex = React.useMemo(
    () => windowedItems.findIndex((item) => item.type !== 'process-group'),
    [windowedItems],
  )
  // 运行中文字外置后一轮可能有多个过程组；只让最后一个（当前推进点）显示「正在执行任务」状态条。
  const lastProcessGroupIndex = React.useMemo(() => {
    for (let index = windowedItems.length - 1; index >= 0; index--) {
      if (windowedItems[index]?.type === 'process-group') return index
    }
    return -1
  }, [windowedItems])
  // 与本轮工具调用同源的映射，让正文内联的裸文件名可靠定位真实文件。
  const turnFileMap = React.useMemo(
    () => buildTurnFileNameMap(turn.turnMessages),
    [turn.turnMessages],
  )

  // 如果只有错误消息
  if (enrichedBlocks.length === 0 && hasError && errorContent) {
    return (
      <ErrorMessage
        message={errorContent}
        onRetry={onRetry}
        onRetryInNewSession={onRetryInNewSession}
        onCompact={onCompact}
      />
    )
  }

  // 如果没有任何内容
  if (enrichedBlocks.length === 0 && turnVisualizations.length === 0 && !hasError) return null
  // 块都在但全部不可渲染（典型：只剩空白思考、或被过滤掉的 goal 更新工具）时，
  // 不再挂一个「头像 + 时间 + 空内容」的空壳消息。流式中不早退，避免首帧闪烁。
  if (!isStreaming && renderItems.length === 0 && turnVisualizations.length === 0 && taskActivities.length === 0 && !hasError) return null

  // 流式时只有「正在增长的最后一块」才算真正在产出：尾块之前的思考块已经写完，
  // 不应再显示「思考中…」。以顶层块身份判定，过程组内的子块同样命中。
  const streamingTailIdentity = isStreaming && topLevelItems.length > 0
    ? topLevelItems[topLevelItems.length - 1]!.identity
    : undefined

  const renderTopLevelBlock = (item: StableContentBlock): React.ReactNode => {
    const { block, index: i, identity } = item
    const isAgentTool = block.type === 'tool_use'
      && ((block as { name: string }).name === 'Agent' || (block as { name: string }).name === 'Task')
    const childBlocks = isAgentTool
      ? childBlocksMap.get((block as { id: string }).id)
      : undefined

    return (
      <div key={identity} className="empty:hidden" data-scroll-anchor={identity}>
        <ContentBlock
          block={block}
          allMessages={allMessages}
          basePath={basePath}
          basePaths={basePaths}
          animate={!!isStreaming}
          index={i}
          dimmed={hasTextContent && block.type !== 'text'}
          childBlocks={childBlocks}
          isStreaming={isStreaming}
          isTailBlock={identity === streamingTailIdentity}
          showThinking={showThinking}
          forceExpandThinking={expandThinkingByDefault}
          imageAttachments={block.type === 'tool_use'
            ? imageOutputsByToolUseId.get((block as SDKToolUseBlock).id)
            : undefined}
          contextImages={block.type === 'tool_use'
            ? contextImagesByToolUseId.get((block as SDKToolUseBlock).id)
            : undefined}
        />
      </div>
    )
  }

  const renderProcessGroupBlock = (item: StableContentBlock): React.ReactNode => {
    return renderTopLevelBlock(item)
  }

  return (
    <Message from="assistant">
      <MessageHeader
        model={turn.model ? resolveModelDisplayName(turn.model, channels) : undefined}
        time={turn.createdAt ? formatMessageTime(turn.createdAt) : undefined}
        logo={<AssistantLogo model={turn.model} />}
      />
      <MessageContent>
        <TurnFileMapProvider map={turnFileMap}>
          <div className={cn('space-y-2')}>
            <ExternalizedContentNotice sessionId={sessionId ?? undefined} messages={turn.turnMessages} />
            {/* 任务清单常驻在过程折叠之外：即使过程收成一行摘要，用户也能看到任务在跑、
                每一步的状态和顺序。完成后保留为方案记录，不随过程折叠。 */}
            {taskActivities.length > 0 && (
              <TaskProgressCard
                key={`${getGroupId(turn)}:task-progress`}
                activities={taskActivities}
                animate={!!isStreaming}
                streamEnded={!isStreaming}
                stoppedByUser={stoppedByUser}
                historicalTaskSubjects={historicalTaskSubjects}
              />
            )}
            {windowedItems.map((item, itemIndex) => {
              if (item.type !== 'process-group') {
                const identity = item.type === 'block' ? item.item.identity : item.identity
                return <React.Fragment key={identity}>
                  {itemIndex === firstReplyIndex && foldedReplyRenderItems.length > 0 && <FoldedSegmentsRegion
                    count={foldedReplyRenderItems.length} expanded={expandedReplySegments} onExpandedChange={setExpandedReplySegments}
                    renderRevealed={() => foldedReplyRenderItems.map((folded) => folded.type === 'block'
                      ? renderTopLevelBlock(folded.item)
                      : folded.type === 'image-output'
                        ? <div key={folded.identity} data-scroll-anchor={folded.identity}><AgentTurnImageOutput images={folded.images} /></div>
                        : <div key={folded.identity} data-scroll-anchor={folded.identity}><VisualizationResultInline record={folded.record} sessionId={sessionId} /></div>)}
                  />}
                  {item.type === 'block'
                    ? renderTopLevelBlock(item.item)
                    : item.type === 'image-output'
                      ? <div data-scroll-anchor={item.identity}><AgentTurnImageOutput images={item.images} /></div>
                      : !isStreaming && <div data-scroll-anchor={item.identity}><VisualizationResultInline record={item.record} sessionId={sessionId} /></div>}
                </React.Fragment>
              }

              const groupBlocks = item.items.map((groupItem) => groupItem.block)
              const groupLast = item.items[item.items.length - 1]
              const summaryBlocks = groupLast ? fullProcessBlocksByLastIndex.byLastIndex.get(String(groupLast.index)) : undefined
              return (
                <ProcessBlockGroup
                  key={`${getGroupId(turn)}:process:${itemIndex}`}
                  blocks={groupBlocks}
                  summaryBlocks={summaryBlocks}
                  progressBlocks={itemIndex === lastProcessGroupIndex ? fullProcessBlocksByLastIndex.all : undefined}
                  scrollAnchorId={`${getGroupId(turn)}:process:${itemIndex}`}
                  isStreaming={isStreaming}
                  keepExpandedAfterComplete={processGroupsKeepExpanded}
                  isMessageTail={itemIndex === windowedItems.length - 1}
                  startedAt={startedAt}
                  showLiveStatus={itemIndex === lastProcessGroupIndex}
                  onContentVisibilityChange={processFoldGate.reportContentVisibility}
                >
                  {/* 折叠占位符只渲染一次（第一个可见过程组），随过程组隐藏，展开状态仍由 turn 保留。 */}
                  {itemIndex === firstVisibleProcessGroupIndex && foldedProcessItems.length > 0 && (
                    <FoldedSegmentsRegion
                      count={foldedProcessItems.length}
                      expanded={expandedProcessSegments}
                      onExpandedChange={setExpandedProcessSegments}
                      renderRevealed={() => foldedProcessItems.map((folded) => renderProcessGroupBlock(folded))}
                    />
                  )}
                  {item.items.map((groupItem) => renderProcessGroupBlock(groupItem))}
                </ProcessBlockGroup>
              )
            })}
          </div>
          {/* 如果有错误但也有内容块，在末尾显示错误 */}
          {hasError && errorContent && topLevelBlocks.length > 0 && (
            <div className="mt-3 text-sm text-destructive">
              {isThinkingSignatureError(errorContent.error?.message)
                ? `${THINKING_SIGNATURE_ERROR_TITLE}：${THINKING_SIGNATURE_ERROR_MESSAGE}`
                : (errorContent.error?.message ?? '未知错误')}
            </div>
          )}
        </TurnFileMapProvider>
      </MessageContent>
      {/* 文件改动汇总：流式结束后展示本轮所有 Edit/Write/MultiEdit/NotebookEdit 文件 */}
      {!isStreaming && turn.fileChangeMessages !== null && (
        <TurnFileChangesSummary sessionId={sessionId ?? undefined} turnMessages={turn.fileChangeMessages ?? turn.turnMessages} basePath={basePath} draftRoot={draftRoot} />
      )}
      {/* 操作栏：流式输出完成后显示操作按钮 */}
      {!isStreaming && (() => {
        const textContent = topLevelBlocks
          .filter((b) => b.type === 'text' && 'text' in b)
          .map((b) => (b as { text: string }).text)
          .join('\n\n')
        // 仅取主线 assistant 消息的 uuid 作为 fork/rewind 截断点。
        // SDK forkSession 内部会过滤掉 sidechain（parent_tool_use_id 非空的子代理消息），
        // 若把子代理 uuid 传过去会触发 "Message <uuid> not found in session" 错误。
        const mainlineAssistants = turn.assistantMessages.filter((m) => !m.parent_tool_use_id)
        const lastUuid = mainlineAssistants.length > 0
          ? mainlineAssistants[mainlineAssistants.length - 1]?.uuid
          : undefined
        const hasActions = !!(textContent || (onFork && lastUuid) || (onRewind && lastUuid))
        const hasDuration = durationMs != null
        // 「确认已读」按钮可能在「本轮无正文但有未读」时出现；该情况也要保留整条操作栏，
        // 否则最新一轮没有正文的会话会连按钮一起消失。
        if (!hasDuration && !hasActions && !showConfirmReadButton && !showStoppedBadge) return null
        return (
          <MessageActions className="agent-turn-actions mt-0.5 min-h-[28px] justify-start">
            {hasDuration && <DurationBadge durationMs={durationMs!} usage={usage} />}
            {sessionId && typeof lastUuid === 'string' && <PluginMessageActions reference={{ kind: 'agent', sessionId, messageId: lastUuid }} />}
            {textContent && <CopyButton content={textContent} />}
            {onFork && lastUuid && (
              <div className="group/fork flex items-center">
                <MessageAction tooltip="从此处分叉（独立新会话，可换模型接续）" onClick={() => onFork(lastUuid)}>
                  <Split className="size-3.5" />
                </MessageAction>
                {/* 探索分支入口：悬停分叉按钮时从右侧滑出，默认宽 0 不占用操作栏。 */}
                {onExplore && (
                  <div
                    className={cn(
                      'flex items-center overflow-hidden',
                      'w-0 opacity-0 transition-all duration-150',
                      'group-hover/fork:w-7 group-hover/fork:opacity-100',
                      // 键盘用户聚焦时同样展开，避免入口不可见
                      'focus-within:w-7 focus-within:opacity-100',
                    )}
                  >
                    <MessageAction tooltip="从此处探索（保留主线，结论可带回）" onClick={() => onExplore(lastUuid)}>
                      <GitFork className="size-3.5" />
                    </MessageAction>
                  </div>
                )}
              </div>
            )}
            {onRewind && lastUuid && (
              <MessageAction tooltip="回退到此处" onClick={() => onRewind(lastUuid)}>
                <Undo2 className="size-3.5" />
              </MessageAction>
            )}
            {/* 「确认已读」核心按钮：位于「回退到此处」右侧，仅开关开启且有未读时出现。 */}
            {showConfirmReadButton && sessionIdProp && <ConfirmReadButton sessionId={sessionIdProp} />}
            {showStoppedBadge && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={handleInterruptBadgeClick}
                    className="shrink-0 rounded-full border border-warning/35 bg-warning/10 px-2 py-0.5 text-xs text-warning-text transition-colors cursor-pointer hover:bg-warning/20 hover:border-warning/50"
                  >
                    已被用户中断
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>中断原因</p>
                </TooltipContent>
              </Tooltip>
            )}
          </MessageActions>
        )
      })()}
    </Message>
  )
}

// ===== SDKMessageRenderer 主组件（用于实时消息逐条渲染） =====

export function SDKMessageRenderer({
  message,
  allMessages,
  basePath,
  basePaths,
  showHeader = true,
  sessionModelId,
}: SDKMessageRendererProps): React.ReactElement | null {
  const channels = useAtomValue(channelsAtom)
  const msgType = message.type

  // assistant 消息：遍历内容块渲染
  if (msgType === 'assistant') {
    const aMsg = message as SDKAssistantMessage

    // 跳过重放消息
    if (aMsg.isReplay) return null

    // 错误消息
    if (aMsg.error) {
      return <ErrorMessage message={aMsg} />
    }

    const rawBlocks = aMsg.message?.content
    if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) return null
    const { topLevelItems: blocks } = deriveAssistantTurnBlocks([aMsg], {
      isStreaming: true,
      getMessageIdentity: getAssistantMessageIdentity,
    })
    if (blocks.length === 0) return null

    const model = aMsg._channelModelId || aMsg.message?.model || sessionModelId
    const meta = extractMeta(message)

    // 检测是否有主要内容（text 块）
    const hasTextContent = blocks.some(
      ({ block }) => block.type === 'text' && 'text' in block && !!(block as { text: string }).text
    )

    return (
      <Message from="assistant">
        {showHeader && (
          <MessageHeader
            model={model ? resolveModelDisplayName(model, channels) : undefined}
            time={meta.createdAt ? formatMessageTime(meta.createdAt) : undefined}
            logo={<AssistantLogo model={model} />}
          />
        )}
        <MessageContent>
          <div className={cn('space-y-2')}>
            {blocks.map(({ block, index, identity }) => (
              <div key={identity} className="empty:hidden" data-scroll-anchor={identity}>
                <ContentBlock
                  block={block}
                  allMessages={allMessages}
                  basePath={basePath}
                  basePaths={basePaths}
                  index={index}
                  dimmed={hasTextContent && block.type !== 'text'}
                />
              </div>
            ))}
          </div>
        </MessageContent>
      </Message>
    )
  }

  // user 消息
  if (msgType === 'user') {
    const uMsg = message as SDKUserMessage
    if (isGoalIterationMessage(uMsg)) {
      const iteration = (uMsg as unknown as Record<string, unknown>)._goalIteration
      return <GoalIterationDivider iteration={typeof iteration === 'number' ? iteration : undefined} />
    }
    if (isTaskSourceInput(uMsg)) return <TaskTriggerNotice message={uMsg} taskInput={uMsg} basePath={basePath} basePaths={basePaths} />
    if (isUserInputMessage(uMsg)) {
      return <UserInputMessage message={uMsg} basePath={basePath} basePaths={basePaths} />
    }
    return null
  }

  // system 消息
  if (msgType === 'system') {
    const sysMsg = message as SDKSystemMessage
    const subtype = sysMsg.subtype

    if (subtype === 'task_trigger') return projectTaskInputTimeline([...allMessages, sysMsg]).includes(sysMsg) ? <TaskTriggerNotice message={sysMsg} /> : null
    if (subtype === 'compact_boundary') {
      return <CompactBoundaryDivider />
    }
    if (subtype === 'permission_denied') {
      return <PermissionDeniedNotice message={sysMsg} />
    }
    if (subtype === 'interruption_record') {
      return null
    }
    if (subtype === 'skill_routing_notice') {
      return isLegacySkillAppliedNotice(sysMsg) ? null : <AgentNotice message={sysMsg} fallback="Skill 未加载" />
    }
    if (subtype === 'compact_skipped') {
      return <AgentNotice message={sysMsg} fallback="上下文压缩已跳过" />
    }

    // compacting 事件已由 isCompacting flag 驱动的尾部指示器接管（见 AgentMessages），此处不再渲染持久条目

    return null
  }

  return null
}

// ===== 附件解析 =====

/** 解析的附件引用 */
export interface AttachedFileRef {
  filename: string
  path: string
}

/** 解析的引用来源（文件或 Agent 历史/草稿等上下文） */
export type QuotedFileRef = ParsedQuotedSelectionRef

/**
 * 解析用户消息中的附件和引用块，返回可显示的附件/引用 chip 与正文。
 *
 * 引用块会传给 Agent 作为上下文，不应将原始 XML 泄漏到对话 UI；文件引用和
 * Agent 历史、草稿、中断原因等上下文引用均由 quoted-selection 的统一解析器处理。
 */
export function parseAttachedFiles(content: string): { files: AttachedFileRef[]; quotes: QuotedFileRef[]; text: string } {
  // 防止超长输入导致正则回溯性能问题
  const MAX_PARSE_LENGTH = 100_000
  const safeContent = content.length > MAX_PARSE_LENGTH ? content.slice(0, MAX_PARSE_LENGTH) : content
  const { quotes, text: textWithoutQuotes } = parseQuotedSelectionRefs(safeContent)

  const regex = /<attached_files>\n?([\s\S]*?)\n?<\/attached_files>\n*/
  const match = textWithoutQuotes.match(regex)
  if (!match) return { files: [], quotes, text: textWithoutQuotes }

  const files: AttachedFileRef[] = []
  const lines = match[1]!.split('\n')
  for (const line of lines) {
    const lineMatch = line.match(/^-\s+(.+?):\s+(.+)$/)
    if (lineMatch) {
      files.push({ filename: lineMatch[1]!.trim(), path: lineMatch[2]!.trim() })
    }
  }

  return {
    files,
    quotes,
    text: textWithoutQuotes.replace(regex, '').trim(),
  }
}

/** 判断文件是否为图片类型 */
export function isImageFile(filename: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(filename)
}

/** 图片附件缩略图，点击可预览大图 */
function AttachedImageThumb({ file }: { file: AttachedFileRef }): React.ReactElement {
  const [imageSrc, setImageSrc] = React.useState<string | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [lightboxOpen, setLightboxOpen] = React.useState(false)

  React.useEffect(() => {
    const ext = file.filename.split('.').pop()?.toLowerCase() ?? 'png'
    const mimeMap: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
    }
    const mediaType = mimeMap[ext] ?? 'image/png'

    setLoadFailed(false)
    window.electronAPI
      .readAttachment(file.path)
      .then((base64) => setImageSrc(`data:${mediaType};base64,${base64}`))
      .catch((err) => {
        console.error('[AttachedImageThumb] 读取附件失败:', err)
        setLoadFailed(true)
      })
  }, [file.path, file.filename])

  const handleSave = React.useCallback((): void => {
    window.electronAPI.saveImageAs(file.path, file.filename)
  }, [file.path, file.filename])

  /** 复制图片到剪贴板（主进程 clipboard.writeImage） */
  const copyImage = useCopyChatImageAction()
  const handleCopy = React.useCallback((): void => {
    void copyImage({ localPath: file.path })
  }, [copyImage, file.path])

  // 附件可能已被删除（模型清理临时文件时误删、会话目录被手动清理）。
  // 这里必须给出明确状态：无限 skeleton 会让用户以为 Profer 连自己的截图都渲染不了。
  if (loadFailed) {
    return (
      <div
        className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-dashed border-surface-border/70 bg-muted/20 px-3 py-2 text-[12px] text-muted-foreground"
        title={`附件文件已丢失：${file.path}`}
      >
        <FileImage className="size-4 shrink-0 opacity-70" />
        <span className="truncate">{file.filename}</span>
        <span className="shrink-0 text-muted-foreground/70">文件已丢失</span>
      </div>
    )
  }

  if (!imageSrc) {
    return <div className="w-[200px] h-[140px] rounded-lg bg-muted/30 animate-pulse shrink-0" />
  }

  return (
    <ChatImageContextMenu localPath={file.path} onSave={handleSave}>
      <div className="relative group inline-block">
        <img
          src={imageSrc}
          alt={file.filename}
          className="max-w-[300px] max-h-[200px] rounded-lg object-contain cursor-pointer"
          onClick={() => setLightboxOpen(true)}
        />
        <button
          type="button"
          onClick={handleSave}
          className="absolute bottom-2 right-2 p-1.5 rounded-md bg-black/50 text-white opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black/70"
          title="保存图片"
        >
          <Download className="size-4" />
        </button>
        <ImageLightbox
          src={imageSrc}
          alt={file.filename}
          open={lightboxOpen}
          onOpenChange={setLightboxOpen}
          onSave={handleSave}
          onCopy={handleCopy}
        />
      </div>
    </ChatImageContextMenu>
  )
}

/** 文件附件芯片 */
function AttachedFileChip({ file }: { file: AttachedFileRef }): React.ReactElement {
  const isImg = isImageFile(file.filename)
  const Icon = isImg ? FileImage : FileText

  return (
    <div className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-[12px] text-muted-foreground">
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate max-w-[200px]">{file.filename}</span>
    </div>
  )
}

/** 引用文件 Chip（显示在用户消息中，表示该消息引用了某个文件的选中内容） */
function QuoteChip({ quote }: { quote: QuotedFileRef }): React.ReactElement {
  return (
    <div className="inline-flex items-center gap-1.5 rounded-md bg-primary/8 border border-primary/20 px-2.5 py-1 text-[12px] text-muted-foreground">
      <Quote className="size-3.5 shrink-0 rotate-180 -translate-y-[3px] text-primary/60" />
      <span className="truncate max-w-[200px]">{quote.filename}</span>
    </div>
  )
}

// ===== 用户输入消息渲染 =====


const SCHEDULED_RUN_MARKER = '<!--PROFER_SCHEDULED_RUN-->'
/** 旧版（改名前的 proma）定时标记：历史消息里持久化的是它，必须继续剥离。 */
const LEGACY_SCHEDULED_RUN_MARKER = '<!--PROMA_SCHEDULED_RUN-->'

function stripScheduledRunMarker(text: string): string {
  return text.replaceAll(SCHEDULED_RUN_MARKER, '').replaceAll(LEGACY_SCHEDULED_RUN_MARKER, '').trim()
}

/**
 * 「修改重发」提交时回传的内容。
 *
 * `userMessageUuid` 用于上层解析回退锚点（锚点跟着被修改的这条消息走，而不是固定认最后一条）；
 * `text` 是编辑后的正文；`preservedPrefix` 是正文之前的附件/引用/草稿标记，重发时原样拼回，
 * 避免改一条带附件的历史消息时丢掉上下文。
 */
export interface EditResendRequest {
  userMessageUuid: string
  text: string
  preservedPrefix: string
}

/**
 * 用户消息的原地编辑表单（「修改重发」的编辑态）。
 *
 * 直接**复用用户消息自己的气泡与排版**：容器用 `UserMessageContent` 同一套 `rounded-xl bg-message-user px-3.5 py-2.5`，
 * 文本域用正文同一套字号/行高（`--md-preview-font-size` + `leading-[1.6]`），且文本域自身无内边距，
 * 所以进入编辑态时字的大小、行距和起点位置都不变——不是另起一个框。
 *
 * 文本域最小 3 行，内容变长自动长高；Enter 发送 / Esc 取消。
 */
function UserInlineEditForm({
  initialText,
  onSubmit,
  onCancel,
}: {
  initialText: string
  onSubmit: (text: string) => void
  onCancel: () => void
}): React.ReactElement {
  const [value, setValue] = React.useState(initialText)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  const canSubmit = value.trim().length > 0

  // 最小 3 行，内容长了就跟着长（不用内部滚动条，也不让用户拖高度）
  React.useLayoutEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${element.scrollHeight}px`
  }, [value])

  const handleSubmit = React.useCallback((): void => {
    if (!canSubmit) return
    onSubmit(value)
  }, [canSubmit, onSubmit, value])

  return (
    <div className="w-full rounded-xl bg-message-user px-3.5 py-2.5">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            handleSubmit()
          }
        }}
        className="w-full min-h-[72px] resize-none overflow-hidden bg-transparent p-0 text-[length:var(--md-preview-font-size,15px)] leading-[1.6] text-foreground outline-none placeholder:text-foreground/35"
        placeholder="编辑消息..."
        autoFocus
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          取消
        </Button>
        <Button
          variant="default"
          size="sm"
          onClick={handleSubmit}
          disabled={!canSubmit}
          title="会回退到这条消息并重发，其后的对话会被截断"
        >
          发送
        </Button>
      </div>
    </div>
  )
}

/**
 * 从用户消息的原始文本里切出「正文之前」的部分（附件/引用/草稿标记），
 * 修改重发时原样拼回，避免改一条带附件的历史消息时丢掉上下文。
 *
 * `text` 来自 `parseAttachedFiles`（已剥离标记的正文），所以用它的最后出现位置作为切点。
 */
export function splitUserMessagePrefix(rawText: string, text: string): string {
  if (!text) return ''
  const textStart = rawText.lastIndexOf(text)
  return textStart >= 0 ? rawText.slice(0, textStart).trimEnd() : ''
}

function UserInputMessage({ message, basePath, basePaths, onEdit, isEditing = false, onSubmitEdit, onCancelEdit }: {
  message: SDKUserMessage
  basePath?: string
  basePaths?: string[]
  /** 点击「修改重发」：上层把这条消息置为原地编辑态（入参是消息 uuid）。 */
  onEdit?: (userMessageUuid: string) => void
  /** 这条消息是否处于原地编辑态（编辑框就渲染在消息里，与 Chat 一致）。 */
  isEditing?: boolean
  /** 提交原地编辑：回传编辑后的正文与需要保留的附件前缀。 */
  onSubmitEdit?: (request: EditResendRequest) => void
  onCancelEdit?: () => void
}): React.ReactElement {
  const userProfile = useAtomValue(userProfileAtom)
  const rawText = extractUserText(message) ?? ''
  const { files: attachedFiles, quotes, text } = parseAttachedFiles(stripScheduledRunMarker(rawText))
  const imageFiles = attachedFiles.filter((f) => isImageFile(f.filename))
  const nonImageFiles = attachedFiles.filter((f) => !isImageFile(f.filename))
  const provenanceAuthor = projectMessageProvenance(message._provenance)?.author
    ?? ((message as SDKMessage & { _optimisticUserMessage?: boolean })._optimisticUserMessage ? { type: 'user' as const } : undefined)
  const authorLabel = !provenanceAuthor
    ? '未知作者'
    : provenanceAuthor.type === 'user'
      ? userProfile.userName
      : getProvenanceAuthorLabel(message as unknown as SDKMessage)
  const meta = extractMeta(message as unknown as SDKMessage)
  // 刚发出的用户消息首次上屏时 Q 弹一下（按 uuid 去重：乐观消息落盘后同一条不再重播）
  const [popIn] = React.useState(() => resolveUserMessagePopIn({
    id: typeof message.uuid === 'string' ? message.uuid : undefined,
    role: 'user',
    createdAt: meta.createdAt,
  }))

  return (
    <Message
      from="user"
      className={popIn === 'none' ? undefined : 'animate-user-message-pop-in'}
      data-pop-in={popIn}
    >
      <div className="flex items-start gap-2.5 mb-2.5 group-[.user-message-right]:flex-row-reverse">
        {provenanceAuthor?.type === 'user' ? (
          <UserAvatar avatar={userProfile.avatar} size={35} />
        ) : (
          <div className="flex size-9 shrink-0 items-center justify-center rounded-[22%] bg-muted text-muted-foreground">
            <Bot size={18} />
          </div>
        )}
        <div className="flex flex-col justify-between h-[35px] group-[.user-message-right]:items-end">
          <span className="text-sm font-medium text-foreground/60 leading-none">{authorLabel}</span>
          {meta.createdAt !== undefined && <span className="message-time text-[10px] text-foreground/[0.38]">{formatMessageTime(meta.createdAt)}</span>}
        </div>
      </div>
      <MessageContent>
        {/* 引用文件 Chip */}
        {quotes.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {quotes.map((q, i) => (
              <QuoteChip key={`${q.path}:${i}`} quote={q} />
            ))}
          </div>
        )}
        {/* 图片缩略图 */}
        {imageFiles.length > 0 && (
          <div className="flex flex-wrap gap-2.5 mb-2">
            {imageFiles.map((file) => (
              <AttachedImageThumb key={file.path} file={file} />
            ))}
          </div>
        )}
        {/* 非图片文件芯片 */}
        {nonImageFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {nonImageFiles.map((file) => (
              <AttachedFileChip key={file.path} file={file} />
            ))}
          </div>
        )}
        {text && (isEditing ? (
          <UserInlineEditForm
            initialText={text}
            onSubmit={(nextText) => onSubmitEdit?.({
              userMessageUuid: message.uuid as string,
              text: nextText,
              preservedPrefix: splitUserMessagePrefix(rawText, text),
            })}
            onCancel={() => onCancelEdit?.()}
          />
        ) : (
          <UserMessageContent basePath={basePath} basePaths={basePaths}>{text}</UserMessageContent>
        ))}
      </MessageContent>
      {text && !isEditing && (
        <MessageActions revealOnHover className="mt-0.5">
          <CopyButton content={text} copyAsPlainText />
          {/* 修改重发：每一条用户消息都可进入原地编辑（对齐 Chat）；编辑框就在消息里，不进 composer */}
          {onEdit && typeof message.uuid === 'string' && message.uuid.length > 0 && (
            <MessageAction tooltip="修改重发" onClick={() => onEdit(message.uuid as string)}>
              <Pencil className="size-4" />
            </MessageAction>
          )}
        </MessageActions>
      )}
    </Message>
  )
}

// ===== 错误消息渲染 =====

interface ErrorMessageProps {
  message: SDKAssistantMessage
  /** 重试回调（在当前会话内重试） */
  onRetry?: () => void
  /** 在新会话中重试回调（创建新会话并引用当前会话继续） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
}

function ErrorMessage({ message, onRetry, onRetryInNewSession, onCompact }: ErrorMessageProps): React.ReactElement {
  const meta = extractMeta(message as unknown as SDKMessage)
  const errorText = message.error?.message ?? '未知错误'

  const msgAny = message as unknown as Record<string, unknown>
  const errorTitle = typeof msgAny._errorTitle === 'string' ? msgAny._errorTitle : undefined
  const errorCode = typeof msgAny._errorCode === 'string' ? msgAny._errorCode : undefined
  const errorDetails = Array.isArray(msgAny._errorDetails)
    ? (msgAny._errorDetails as string[])
    : undefined
  const errorActions = Array.isArray(msgAny._errorActions)
    ? (msgAny._errorActions as RecoveryAction[])
    : undefined
  const isPromptTooLong = errorCode === 'prompt_too_long'

  const setEnvDialogOpen = useSetAtom(environmentCheckDialogOpenAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const [detailsOpen, setDetailsOpen] = React.useState(false)

  // #1268 断流保消息：错误卡片只显示 error.message，不渲染附着的助手正文
  // （正文已由编排层分离为独立消息，此处仅为兜底安全网）
  const contentText = errorText
  const isThinkingSignature = errorCode === THINKING_SIGNATURE_ERROR_CODE ||
    isThinkingSignatureError(contentText, errorText)
  const displayTitle = errorTitle ?? (isThinkingSignature ? THINKING_SIGNATURE_ERROR_TITLE : undefined)
  const displayContentText = isThinkingSignature ? THINKING_SIGNATURE_ERROR_MESSAGE : contentText
  const displayedErrorActions = (errorActions ?? []).filter((action) => {
    if (action.action === 'retry' && !onRetry) return false
    if (action.action === 'compact' && !onCompact) return false
    if (action.action === 'retry_in_new_session' && !onRetryInNewSession) return false
    return true
  })

  const handleRecoveryAction = (action: RecoveryAction) => {
    switch (action.action) {
      case 'open_environment_check':
        setEnvDialogOpen(true)
        break
      case 'open_channel_settings':
        setSettingsTab('channels')
        setSettingsOpen(true)
        break
      case 'open_credits':
        setSettingsTab('credits')
        setSettingsOpen(true)
        break
      case 'select_model':
        // 打开当前视图的模型选择器（未消费标记的请求对象，避免组件未挂载时丢失）
        requestModelSelectorOpen()
        break
      case 'settings':
        setSettingsOpen(true)
        break
      case 'open_external':
        if (action.payload) {
          window.electronAPI.openExternal(action.payload)
        }
        break
      case 'retry':
        onRetry?.()
        break
      case 'compact':
        onCompact?.()
        break
      case 'retry_in_new_session':
        onRetryInNewSession?.()
        break
      default:
        console.warn('[ErrorMessage] 未处理的 recovery action:', action)
    }
  }

  const iconForAction = (action: RecoveryAction['action']) => {
    switch (action) {
      case 'open_environment_check':
        return <Wrench className="size-3.5 mr-1.5" />
      case 'open_channel_settings':
      case 'settings':
        return <Settings className="size-3.5 mr-1.5" />
      case 'open_credits':
        return <Wallet className="size-3.5 mr-1.5" />
      case 'select_model':
        return <Cpu className="size-3.5 mr-1.5" />
      case 'open_external':
        return <ExternalLink className="size-3.5 mr-1.5" />
      case 'retry':
        return <RotateCw className="size-3.5 mr-1.5" />
      case 'compact':
        return <Minimize2 className="size-3.5 mr-1.5" />
      case 'retry_in_new_session':
        return <Plus className="size-3.5 mr-1.5" />
      default:
        return null
    }
  }

  const hasStructuredActions = displayedErrorActions.length > 0
  const hasLegacyActions = !!(onRetry || onRetryInNewSession || (isPromptTooLong && onCompact))
  const hasActions = hasStructuredActions || hasLegacyActions

  return (
    <Message from="assistant">
      <MessageHeader
        model={undefined}
        time={meta.createdAt ? formatMessageTime(meta.createdAt) : undefined}
        logo={
          <div className="size-9 rounded-[22%] bg-destructive/10 flex items-center justify-center">
            <AlertTriangle size={18} className="text-destructive" />
          </div>
        }
      />
      <MessageContent>
        {displayTitle && (
          <div className="text-sm font-medium text-destructive mb-1">{displayTitle}</div>
        )}
        <div className="text-destructive">
          <MessageResponse>{displayContentText}</MessageResponse>
        </div>
        {errorDetails && errorDetails.length > 0 && (
          <div className="mt-2 text-[11px] text-muted-foreground">
            <button
              type="button"
              onClick={() => setDetailsOpen((v) => !v)}
              className="underline-offset-2 hover:underline"
            >
              {detailsOpen ? '收起诊断详情' : '查看诊断详情'}
            </button>
            {detailsOpen && (
              <ul className="mt-1.5 space-y-0.5 list-disc list-inside">
                {errorDetails.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {hasActions && (
          <div className="flex items-center flex-wrap gap-2 mt-3">
            {hasStructuredActions &&
              displayedErrorActions.map((a, i) => (
                <Button
                  key={`${a.action}-${i}`}
                  size="sm"
                  variant={i === 0 ? 'default' : 'outline'}
                  onClick={() => handleRecoveryAction(a)}
                >
                  {iconForAction(a.action)}
                  {a.label}
                </Button>
              ))}
            {!hasStructuredActions && isPromptTooLong && onCompact && (
              <Button size="sm" onClick={onCompact}>
                <Minimize2 className="size-3.5 mr-1.5" />
                压缩上下文
              </Button>
            )}
            {!hasStructuredActions && isThinkingSignature && onRetryInNewSession && (
              <Button
                size="sm"
                onClick={onRetryInNewSession}
                title="新建对话并引用当前会话继续"
              >
                <Plus className="size-3.5 mr-1.5" />
                在新对话继续
              </Button>
            )}
            {!hasStructuredActions && onRetry && (
              <Button size="sm" variant={isPromptTooLong || isThinkingSignature ? 'outline' : 'default'} onClick={onRetry}>
                <RotateCw className="size-3.5 mr-1.5" />
                重试
              </Button>
            )}
            {!hasStructuredActions && !isThinkingSignature && onRetryInNewSession && (
              <Button
                size="sm"
                variant="outline"
                onClick={onRetryInNewSession}
                title="如遇到未知错误，可点此按钮在新会话中尝试解决"
              >
                <Plus className="size-3.5 mr-1.5" />
                在新会话中重试
              </Button>
            )}
          </div>
        )}
      </MessageContent>
      <MessageActions className="mt-0.5">
        <CopyButton content={displayContentText} />
      </MessageActions>
    </Message>
  )
}

// ===== MessageGroup 渲染器（统一入口，同时支持 turn 和单条消息） =====

export interface MessageGroupRendererProps {
  group: MessageGroup
  allMessages: SDKMessage[]
  /** 跨 turn 历史 TaskCreate id → subject 映射（由父组件 useMemo 算一次后传入） */
  historicalTaskSubjects: Map<string, string>
  basePath?: string
  basePaths?: string[]
  /** 草稿区判定基准（storageDir）；缺省时文件改动 chip 不做草稿过滤 */
  draftRoot?: string
  /** 当前 Agent session；嵌入右侧探索分支时不能依赖全局父 session。 */
  sessionId?: string
  onFork?: (upToMessageUuid: string) => void
  /** 探索分支回调（Pi `/tree`），由回复操作栏 hover 分叉按钮时触发。 */
  onExplore?: (upToMessageUuid: string) => void
  onRewind?: (assistantMessageUuid: string) => void
  /** 错误重试回调（仅当 turn 含错误消息时使用） */
  onRetry?: () => void
  /** 在新会话中重试回调（仅当 turn 含错误消息时使用） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  /** 「修改重发」入口：任意用户消息都可进入原地编辑态（编辑框就在消息里，与 Chat 一致）。 */
  onEditUserMessage?: (userMessageUuid: string) => void
  /** 提交原地编辑（上层回退到该消息并重发编辑后的内容）。 */
  onSubmitEditUserMessage?: (request: EditResendRequest) => void
  /** 取消原地编辑。 */
  onCancelEditUserMessage?: () => void
  /** 当前处于原地编辑态的消息 uuid。 */
  editingUserMessageUuid?: string | null
  /** 是否正在流式输出中（隐藏操作栏） */
  isStreaming?: boolean
  /** 是否被用户中断 */
  stoppedByUser?: boolean
  /** 用户在前端选择的模型 ID（优先用于显示名称） */
  sessionModelId?: string
  showThinking?: boolean
  /** 该 group 是否为会话中最后一个 assistant-turn（「确认已读」按钮的可见性判据之一）。 */
  isLatestAssistantTurn?: boolean
  /** 本轮运行的绝对开始时间戳（epoch ms）；仅对正在流式的 turn 传入，用于过程计时连续。 */
  runStartedAt?: number
}

/**
 * WeakMap 缓存：为没有 uuid 的消息生成稳定的 fallback ID
 * 使用 message 对象（而非 group 对象）作为 key，因为 group 在 useMemo 重算时会
 * 被重建为新对象，而 group.message 引用的底层 SDK message 对象是稳定的。
 */
const messageIdCache = new WeakMap<object, string>()
let fallbackIdCounter = 0

function getAssistantMessageIdentity(message: SDKAssistantMessage): string {
  if (!messageIdCache.has(message)) {
    messageIdCache.set(message, `assistant-${++fallbackIdCounter}`)
  }
  return messageIdCache.get(message)!
}

/**
 * 从 MessageGroup 中提取稳定的 ID，用于 data-message-id 和迷你地图
 */
export function getGroupId(group: MessageGroup): string {
  if (group.type !== 'assistant-turn') {
    const identity = getAgentMessageIdentity(group.message)
    if (identity && !group.message.uuid) return identity
  }
  if (group.type === 'user') {
    if (group.message.uuid) return group.message.uuid
    const stableKey = (group.message as unknown as Record<string, unknown>)._proferStableKey
    if (typeof stableKey === 'string') return stableKey
    // 没有 uuid：使用基于 message 对象引用的缓存 ID（message 引用在重渲染间稳定）
    if (!messageIdCache.has(group.message)) {
      messageIdCache.set(group.message, `user-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(group.message)!
  }
  if (group.type === 'system') {
    if (group.message.subtype === 'task_trigger' && group.message.uuid) return group.message.uuid
    if (!messageIdCache.has(group.message)) {
      messageIdCache.set(group.message, `system-${group.message.subtype ?? 'unknown'}-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(group.message)!
  }
  // assistant-turn：取首条 assistant 消息的 uuid
  const first = group.assistantMessages[0]
  if (first?.uuid) return first.uuid
  const identity = first ? getAgentMessageIdentity(first) : undefined
  if (identity) return identity
  const stableKey = first ? (first as unknown as Record<string, unknown>)._proferStableKey : undefined
  if (typeof stableKey === 'string') return stableKey
  // 没有 uuid：使用基于首条 assistant message 对象引用的缓存 ID
  if (first) {
    if (!messageIdCache.has(first)) {
      messageIdCache.set(first, `turn-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(first)!
  }
  // 极端情况：空 turn
  return `turn-empty-${++fallbackIdCounter}`
}

/**
 * 导航条目的稳定匹配键：`${role}:${subtype}:${createdAt}`。
 *
 * 主进程的全量导航索引与渲染层会各自算一次，用于把两侧的行对上号——因为系统消息
 * （interruption_record 等）在磁盘上没有 uuid，渲染层的 getGroupId 只能回退到
 * 会话顺序相关的计数器 id，主进程复现不了。匹配键只依赖消息自身字段，两侧必然一致。
 */
export function getGroupNavKey(group: MessageGroup): string {
  const role = group.type === 'user' ? 'user' : group.type === 'system' ? 'status' : 'assistant'
  const anchor = (group.type === 'assistant-turn'
    ? group.assistantMessages[0]
    : group.message) as unknown as Record<string, unknown> | undefined
  const subtype = typeof anchor?.subtype === 'string' ? anchor.subtype : ''
  const createdAt = typeof anchor?._createdAt === 'number' ? String(anchor._createdAt) : ''
  return `${role}:${subtype}:${createdAt}`
}

/** 预览文本最大长度（user 与 assistant-turn 共用） */
const GROUP_PREVIEW_LIMIT = 200

/**
 * 从 MessageGroup 中提取纯文本预览，供迷你地图使用
 */
export function getGroupPreview(group: MessageGroup): string {
  if (group.type === 'user') {
    if (isGoalIterationMessage(group.message)) {
      const iteration = (group.message as unknown as Record<string, unknown>)._goalIteration
      return typeof iteration === 'number' ? `Goal 自动迭代 · 第 ${iteration} 轮` : 'Goal 自动迭代'
    }
    return stripUserContextBlocks(parseAttachedFiles(stripScheduledRunMarker(extractUserText(group.message) ?? '')).text).slice(0, GROUP_PREVIEW_LIMIT)
  }
  if (group.type === 'system') {
    if (group.message.subtype === 'task_trigger') return (group.message.message ?? '任务来源').slice(0, GROUP_PREVIEW_LIMIT)
    if (group.message.subtype === 'compact_boundary') return '上下文已压缩'
    if (group.message.subtype === 'compacting') return '正在压缩上下文...'
    if (group.message.subtype === 'permission_denied') return '自动审批已拒绝操作'
    if (group.message.subtype === 'interruption_record') return group.message.message ?? '任务中断'
    if (group.message.subtype === 'skill_routing_notice') return isLegacySkillAppliedNotice(group.message) ? '' : group.message.message ?? 'Skill 未加载'
    if (group.message.subtype === 'compact_skipped') return group.message.message ?? '上下文压缩已跳过'
    return ''
  }
  // assistant-turn：按顺序累加 text 块，达到预览上限即返回。
  // 与原 `texts.join(' ').slice(0, 200)` 结果一致，区别在于不再为 200 字符拼接整轮全文。
  let preview = ''
  let hasText = false
  for (const aMsg of group.assistantMessages) {
    const rawBlocks = aMsg.message?.content
    if (!Array.isArray(rawBlocks)) continue
    for (const block of normalizeThinkTagsInContentBlocks(rawBlocks)) {
      if (block.type === 'text' && 'text' in block) {
        const text = (block as { text: string }).text
        preview = hasText ? `${preview} ${text}` : text
        hasText = true
        if (preview.length >= GROUP_PREVIEW_LIMIT) return preview.slice(0, GROUP_PREVIEW_LIMIT)
      }
    }
  }
  return preview.slice(0, GROUP_PREVIEW_LIMIT)
}

function MessageGroupRendererView({ sessionId, group, allMessages, historicalTaskSubjects, basePath, basePaths, draftRoot, onFork, onExplore, onRewind, onRetry, onRetryInNewSession, onCompact, onEditUserMessage, onSubmitEditUserMessage, onCancelEditUserMessage, editingUserMessageUuid, isStreaming, stoppedByUser, sessionModelId, showThinking, isLatestAssistantTurn, runStartedAt }: MessageGroupRendererProps): React.ReactElement | null {
  const groupId = getGroupId(group)
  // 主进程导航索引与本地 DOM 的共同匹配键（无 uuid 的系统消息靠它对上号）。
  const navKey = getGroupNavKey(group)

  if (group.type === 'user') {
    if (isGoalIterationMessage(group.message)) {
      const iteration = (group.message as unknown as Record<string, unknown>)._goalIteration
      return (
        <div data-message-id={groupId} data-message-nav-key={navKey} data-message-role="goal-iteration">
          <GoalIterationDivider iteration={typeof iteration === 'number' ? iteration : undefined} />
        </div>
      )
    }
    const returnReferences = (group.message as SDKUserMessage)._taskReturnReferences
    if (isTaskSourceInput(group.message) || (Array.isArray(returnReferences) && returnReferences.length > 0)) {
      return <div data-message-id={groupId} data-message-nav-key={navKey} data-message-role="status"><TaskTriggerNotice message={group.message} taskInput={group.message} basePath={basePath} basePaths={basePaths} /></div>
    }
    return (
      <div data-message-id={groupId} data-message-nav-key={navKey} data-message-role="user">
        <UserInputMessage
          message={group.message}
          basePath={basePath}
          basePaths={basePaths}
          onEdit={onEditUserMessage}
          isEditing={editingUserMessageUuid != null && group.message.uuid === editingUserMessageUuid}
          onSubmitEdit={onSubmitEditUserMessage}
          onCancelEdit={onCancelEditUserMessage}
        />
      </div>
    )
  }

  if (group.type === 'system') {
    const subtype = group.message.subtype
    if (subtype === 'task_trigger') return projectTaskInputTimeline([...allMessages, group.message]).includes(group.message) ? <div data-message-id={groupId} data-message-nav-key={navKey}><TaskTriggerNotice message={group.message} /></div> : null
    if (subtype === 'compact_boundary') return <div data-message-id={groupId} data-message-nav-key={navKey}><CompactBoundaryDivider /></div>
    // `compacting` remains in the message stream to drive live state, but its sole
    // visible indicator is rendered at the list tail by AgentMessages from isCompacting.
    if (subtype === 'compacting') return null
    if (subtype === 'permission_denied') return <div data-message-id={groupId} data-message-nav-key={navKey}><PermissionDeniedNotice message={group.message} /></div>
    // 中断记录保留在消息数据中供恢复/续接使用，但不在会话正文显示。
    if (subtype === 'interruption_record') return null
    if (subtype === 'skill_routing_notice') return isLegacySkillAppliedNotice(group.message) ? null : <div data-message-id={groupId} data-message-nav-key={navKey}><AgentNotice message={group.message} fallback="Skill 未加载" /></div>
    if (subtype === 'background_task_notice') {
      const content = Array.isArray(group.message.content)
        ? group.message.content.map(block => block && typeof block === 'object' && 'text' in block && typeof block.text === 'string' ? block.text : typeof block === 'string' ? block : '').filter(Boolean).join('\n')
        : ''
      return <div data-message-id={groupId} data-message-nav-key={navKey} className="space-y-2"><AgentNotice message={{ ...group.message, message: content }} fallback="后台命令已结束" /><TurnFileChangesSummary sessionId={sessionId ?? undefined} turnMessages={[group.message]} basePath={basePath} draftRoot={draftRoot} /></div>
    }
    if (subtype === 'compact_skipped') return <div data-message-id={groupId} data-message-nav-key={navKey}><AgentNotice message={group.message} fallback="上下文压缩已跳过" /></div>
    return null
  }

  // assistant-turn
  const mainlineAssistants = group.assistantMessages.filter((message) => !message.parent_tool_use_id)
  const forkMessageId = mainlineAssistants.at(-1)?.uuid
  return (
    <div
      data-message-id={groupId}
      data-message-nav-key={navKey}
      data-message-role="assistant"
      {...(forkMessageId ? { 'data-message-fork-id': forkMessageId } : {})}
    >
      <AssistantTurnRenderer
        sessionId={sessionId}
        turn={group}
        allMessages={allMessages}
        historicalTaskSubjects={historicalTaskSubjects}
        basePath={basePath}
        basePaths={basePaths}
        draftRoot={draftRoot}
        onFork={onFork}
        onExplore={onExplore}
        onRewind={onRewind}
        onRetry={onRetry}
        onRetryInNewSession={onRetryInNewSession}
        onCompact={onCompact}
        isStreaming={isStreaming}
        stoppedByUser={stoppedByUser}
        sessionModelId={sessionModelId}
        showThinking={showThinking}
        isLatestAssistantTurn={isLatestAssistantTurn}
        startedAt={runStartedAt}
      />
    </div>
  )
}

/** 判断两个 group 是否引用了相同的消息/工具结果。 */
function sameMessageGroup(previous: MessageGroup, next: MessageGroup): boolean {
  if (previous === next) return true
  if (previous.type !== next.type) return false
  if (previous.type === 'user') {
    return next.type === 'user' && previous.message === next.message
  }
  if (previous.type === 'system') {
    return next.type === 'system' && previous.message === next.message
  }
  if (next.type !== 'assistant-turn') return false
  if (previous.assistantMessages.length !== next.assistantMessages.length) return false
  for (let index = 0; index < previous.assistantMessages.length; index++) {
    if (previous.assistantMessages[index] !== next.assistantMessages[index]) return false
  }
  if (previous.turnMessages.length !== next.turnMessages.length) return false
  for (let index = 0; index < previous.turnMessages.length; index++) {
    if (previous.turnMessages[index] !== next.turnMessages[index]) return false
  }
  const before = previous.fileChangeMessages
  const after = next.fileChangeMessages
  if (before !== after && (!before || !after || before.length !== after.length || before.some((msg, i) => msg !== after[i]))) return false
  return previous.model === next.model
    && previous.createdAt === next.createdAt
    && previous.startsAfterWake === next.startsAfterWake
}

/**
 * 流式消息数组会在每个 chunk 更新，但历史 group 的底层消息引用不变。
 * 只比较当前 group 与其依赖，避免每个 chunk 重新执行整段历史 Markdown/工具渲染。
 */
function sameStringMap(previous: Map<string, string>, next: Map<string, string>): boolean {
  if (previous === next || previous.size !== next.size) return previous === next
  for (const [key, value] of previous) {
    if (next.get(key) !== value) return false
  }
  return true
}

export const MessageGroupRenderer = React.memo(MessageGroupRendererView, (prev, next) => {
  if (!sameMessageGroup(prev.group, next.group)) return false
  // 只有当前流式 turn 需要跟随全局消息尾部（工具结果查找）；历史 turn 的工具结果都在
  // turnMessages 内，sameMessageGroup 已覆盖。若这里比较全局长度，每个 chunk 都会让
  // 全部历史消息重渲染，大历史下直接把主线程占满。
  if ((prev.isStreaming || next.isStreaming) && (prev.isLatestAssistantTurn || next.isLatestAssistantTurn)) {
    if (prev.allMessages.length !== next.allMessages.length) return false
    if (prev.allMessages.at(-1) !== next.allMessages.at(-1)) return false
  }
  if (!sameStringMap(prev.historicalTaskSubjects, next.historicalTaskSubjects)) return false
  if (prev.basePath !== next.basePath || prev.sessionId !== next.sessionId) return false
  if (prev.draftRoot !== next.draftRoot) return false
  if (prev.basePaths !== next.basePaths) return false
  if (prev.isStreaming !== next.isStreaming || prev.stoppedByUser !== next.stoppedByUser) return false
  if (prev.sessionModelId !== next.sessionModelId || prev.showThinking !== next.showThinking) return false
  if (prev.isLatestAssistantTurn !== next.isLatestAssistantTurn) return false
  if (prev.runStartedAt !== next.runStartedAt) return false
  return prev.onFork === next.onFork
    && prev.onExplore === next.onExplore
    && prev.onRewind === next.onRewind
    && prev.onRetry === next.onRetry
    && prev.onRetryInNewSession === next.onRetryInNewSession
    && prev.onCompact === next.onCompact
    && prev.onEditUserMessage === next.onEditUserMessage
    && prev.onSubmitEditUserMessage === next.onSubmitEditUserMessage
    && prev.onCancelEditUserMessage === next.onCancelEditUserMessage
    && prev.editingUserMessageUuid === next.editingUserMessageUuid
})
