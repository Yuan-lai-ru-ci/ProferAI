/**
 * Agent 内置协作会话工具
 *
 * 通过 SDK MCP Server 暴露 Profer Agent 子会话委派能力。
 * Skill 负责判断何时协作；这里负责受控创建真实 Agent 会话、运行、等待和停止。
 */

import { randomUUID } from 'node:crypto'
import type {
  AgentMessage,
  AgentSessionMeta,
  AgentStreamPayload,
  AskUserRequest,
  DelegationBlockedEvent,
  PermissionRequest,
  PresetReference,
  ProferPermissionMode,
  SDKMessage,
} from '@profer/shared'
import { DEFAULT_AGENT_RUNTIME, filterDisabledTools } from '@profer/shared'
import {
  DelegationBlockedRegistry,
  decideDelegationBlockedWake,
  waitForDelegationProgress,
  type DelegationProgressWaitResult,
} from '@profer/agent-runtime'
import {
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import {
  runRegisteredHeadlessAgent,
  stopRegisteredAgent,
} from './agent-headless-runner-registry'
import {
  isAgentSessionActive,
  runAgentHeadless,
} from './agent-service'
import {
  resolveDelegationModel, assertDelegationModelSnapshot,
  MAX_RUNNING_DELEGATIONS_PER_PARENT,
  buildRecoveredDelegationState,
  buildDelegationTaskWithSharedContext,
  buildDelegationPrompt,
  buildDelegationDispatchFacts,
  resolveDelegationArrangement,
  resolveDelegationPermissionMode,
  resolveDelegationTerminalStatus,
  isResumableDelegationStatus,
  type DelegationPlacement,
  type DelegationRelation,
  type AgentDelegationRole,
  type AgentDelegationStatus,
} from './agent-collaboration-utils'
import { assertEnabledModelForChannel, listEnabledAgentModelsForChannel } from './agent-model-selection'
import { globalExecutionPreferences } from './execution-preferences'
import { getAgentWorkspace } from './agent-workspace-manager'
import { resolveDelegationPreset, resolveNewDelegationPreset } from './agent-delegation-preset'
import {
  buildTypeBoxDelegationPresetReferenceSchema,
  buildZodDelegationPresetReferenceSchema,
} from './agent-delegation-preset-schema'
import { buildAgentBehaviorAgentSteer, resolveAgentBehaviorRole } from './agent-behavior-recipe'

interface CollaborationToolContext {
  sessionId: string
  /** 宿主提供的真实源 run，不从工具参数或正文读取。 */
  sourceRunId?: string
  channelId: string
  modelId?: string
  workspaceId?: string
  agentRuntime?: import('@profer/shared').AgentRuntime
  permissionMode?: ProferPermissionMode
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'goal'
}

interface CollaborationToolResult extends Record<string, unknown> {
  content: Array<{ type: 'text'; text: string }>
}

interface DelegationRecord {
  delegationId: string
  taskKey?: string
  triggerId?: string
  sourceRunId?: string
  parentSessionId: string
  relation: DelegationRelation
  placement: DelegationPlacement
  childSessionId: string
  workspaceId?: string
  channelId: string
  modelId?: string
  title: string
  role: AgentDelegationRole
  goal: string
  permissionMode: ProferPermissionMode
  presetReference?: PresetReference
  status: AgentDelegationStatus
  startedAt: number
  completedAt?: number
  error?: string
  resultSummary?: string
  cancelRequested?: 'parent_cancel' | 'delegation_cancel'
  completion: Promise<void>
  resolveCompletion: () => void
}

type ZodModule = typeof import('zod')

const MAX_WAIT_SECONDS = 2 * 60 * 60

// 两个运行时使用同一创建/续跑契约；不通过父子共用原生会话来复用 Worker。
const DELEGATE_AGENT_DESCRIPTION = '派工到隔离的真实 Worker。可传 taskKey 在同来源会话和工作区内定位原 Worker：命中只返回已有记录，不执行本次 task，追加须用 continue_delegation；forceNew 显式新建并替换该键后续定位，不停止旧 Worker。未传键则新建，不按文字猜测合并。placement 支持 current（父时间线投影）、child（附属子会话）、independent（保留来源但不随父停止）；relation 明确 subtask/independent。新建且有多个可用预设时必须按职责指定 presetReference。按用户指令和任务选择组织方式，不增加固定批准步骤。'
const DELEGATE_AGENTS_DESCRIPTION = '批量派工到隔离的真实 Worker。每项可传 taskKey，命中只返回原 Worker，不执行该项 task；追加用 continue_delegation。forceNew 显式新建并替换该键后续定位，不停止旧 Worker。无键直接新建，不按文字猜测合并。每个 item 新建且有多个可用预设时必须按职责指定 presetReference。单个父会话运行中子会话最多 50 个。'
const CONTINUE_DELEGATION_DESCRIPTION = '同任务的补充、修正、重试或下一步应优先用此工具续跑原 Worker。保持原 delegationId 与 childSessionId，向已完成、失败、取消或中断的会话追加指令；运行中先等待结束，必要时先停止并确认结束。会尝试恢复原生会话；原生记录缺失时可能降级恢复，不保证完整原生上下文或服务端缓存命中。'
const DEFAULT_WAIT_SECONDS = 30 * 60
const RESULT_SUMMARY_CHAR_LIMIT = 12_000
const DELEGATION_GOAL_CHAR_LIMIT = 1_000
const MAX_RETAINED_FINISHED_DELEGATIONS = 200

const delegations = new Map<string, DelegationRecord>()

/**
 * 自动续跑按父会话串行：最后多个子会话可能几乎同时结束，锁确保只启动一轮父 Agent。
 * 已消费的委派 ID 不再触发同一批续跑；后续新委派仍可形成新批次。
 */
const parentAutoContinuationLocks = new Set<string>()
const autoContinuedDelegationIds = new Set<string>()
const acknowledgedDelegationResultIds = new Set<string>()
const AUTO_CONTINUATION_SUMMARY_LIMIT = 24_000

// ===== 阻塞事件追踪 =====

/**
 * 阻塞事件状态与唤醒判定都在 `@profer/agent-runtime`，这里只做宿主接线：
 * 登记事件、唤醒父会话、把用户/父会话的回答映射回子会话。
 */
const blockedEvents = new DelegationBlockedRegistry()

/**
 * 唤醒父会话按父会话串行：同一批阻塞只拉起一轮，避免多个子会话同时提问把父会话拉起多次。
 * 锁窗口内新到的阻塞在释放后复查一次。
 */
const parentBlockedWakeLocks = new Set<string>()

let _eventBusRegistered = false
let _eventBusRef: import('./agent-event-bus').AgentEventBus | null = null

export function registerCollaborationEventBus(eventBus: import('./agent-event-bus').AgentEventBus): void {
  if (_eventBusRegistered) return
  _eventBusRegistered = true
  _eventBusRef = eventBus

  eventBus.on((sessionId: string, payload: AgentStreamPayload) => {
    if (payload.kind === 'profer_event' && payload.event.type === 'run_idle') {
      // 父会话本身没有 child 记录，必须先处理 idle，不能被下方 child 过滤吞掉。
      if (isDelegationParent(sessionId)) {
        scheduleParentAutoContinuation(sessionId)
        // 阻塞可能发生在父会话运行期间（当时不打断）；父会话空闲后补一次决策机会。
        wakeParentForBlockedDelegations(sessionId)
      }
      return
    }
    const record = Array.from(delegations.values()).find((d) => d.childSessionId === sessionId)
    if (!record || record.status !== 'running') return
    if (payload.kind !== 'profer_event') return

    const event = payload.event
    if (event.type === 'ask_user_request') {
      const req = event.request as AskUserRequest
      const blocked = blockedEvents.register({
        delegationId: record.delegationId,
        childSessionId: sessionId,
        kind: 'ask_user',
        requestId: req.requestId,
        questions: req.questions.map((q) => ({
          question: q.question,
          header: q.header,
          options: q.options.map((o) => ({ label: o.label, description: o.description })),
        })),
      })

      eventBus.emit(record.parentSessionId, {
        kind: 'profer_event',
        event: { type: 'delegation_blocked', delegationId: record.delegationId, blockedEvent: blocked },
      })
      wakeParentForBlockedDelegations(record.parentSessionId)
    }

    if (event.type === 'permission_request') {
      const req = event.request as PermissionRequest
      const blocked = blockedEvents.register({
        delegationId: record.delegationId,
        childSessionId: sessionId,
        kind: 'permission',
        requestId: req.requestId,
        toolName: req.toolName,
      })

      eventBus.emit(record.parentSessionId, {
        kind: 'profer_event',
        event: { type: 'delegation_blocked', delegationId: record.delegationId, blockedEvent: blocked },
      })
      wakeParentForBlockedDelegations(record.parentSessionId)
    }

    if (event.type === 'ask_user_resolved' || event.type === 'permission_resolved') {
      const requestId = 'requestId' in event ? (event as { requestId: string }).requestId : undefined
      // 用户直接回答（或父会话代答后广播）都会走到这里；已解决的事件不会被覆盖解决者。
      if (requestId) blockedEvents.resolveByRequestId(requestId, 'answered_by_user')
    }
  })

  console.log('[协作工具] EventBus 阻塞事件监听已注册')
}

/** 该会话是否是某个委派的父会话（存在委派记录或存在 sourceDelegationId 的子会话） */
function isDelegationParent(parentSessionId: string): boolean {
  for (const record of delegations.values()) {
    if (record.parentSessionId === parentSessionId) return true
  }
  return listAgentSessions(true).some((s) => s.parentSessionId === parentSessionId)
}

function getPendingBlockedEvents(delegationId: string): DelegationBlockedEvent[] {
  return blockedEvents.pendingFor([delegationId])
}

function getBlockedEventById(blockedEventId: string): DelegationBlockedEvent | undefined {
  return blockedEvents.get(blockedEventId)
}

function pruneFinishedDelegations(): void {
  const finished = Array.from(delegations.values()).filter((item) => item.status !== 'running')
  const excess = finished.length - MAX_RETAINED_FINISHED_DELEGATIONS
  if (excess <= 0) return
  finished
    .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
    .slice(0, excess)
    .forEach((item) => {
      delegations.delete(item.delegationId)
      autoContinuedDelegationIds.delete(item.delegationId)
      acknowledgedDelegationResultIds.delete(item.delegationId)
    })
}

function jsonResult(payload: unknown): CollaborationToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  }
}

function completedDelegationSteer(sessionId: string, results: readonly Record<string, unknown>[]): string | undefined {
  if (!results.some(item => item.status === 'completed')) return undefined
  return buildAgentBehaviorAgentSteer(resolveAgentBehaviorRole(getAgentSessionMeta(sessionId) ?? {})) || undefined
}

function normalizeTitle(input: string | undefined, fallback: string): string {
  const trimmed = input?.trim()
  if (trimmed) return trimmed.slice(0, 80)
  return fallback.slice(0, 80)
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n\n[内容过长，已截断 ${text.length - limit} 字符]`
}

function assertNonBlank(value: string | undefined, field: string): string {
  const trimmed = value?.trim()
  if (!trimmed) {
    throw new Error(`${field} 不能为空`)
  }
  return trimmed
}

interface DelegateAgentArgs {
  title?: string
  role?: AgentDelegationRole
  task: string
  /** 显式归属键，不从任务正文推断。 */
  taskKey?: string
  forceNew?: boolean
  expectedOutput?: string
  channelId?: string
  modelId?: string
  presetReference?: PresetReference
  placement?: DelegationPlacement
  relation?: DelegationRelation
}

interface StartDelegationResult {
  record: DelegationRecord
  reused?: boolean
  effectivePermissionMode: ProferPermissionMode
  effectiveModelId?: string
  effectivePresetReference?: PresetReference
}

function getRunningDelegationCount(parentSessionId: string): number {
  return Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId && item.status === 'running')
    .length
}

/**
 * 返回当前进程中父会话是否仍有 live 协作子会话。
 *
 * 只读内存委派记录，不能以落盘 metadata 的旧 `running` 状态推断活跃任务；
 * 重启恢复时旧记录会被收敛为 interrupted。
 */
export function hasRunningDelegations(parentSessionId: string): boolean {
  return Array.from(delegations.values()).some((record) => record.parentSessionId === parentSessionId
    && record.relation === 'subtask' && record.status === 'running')
}

function createDelegationCompletion(): Pick<DelegationRecord, 'completion' | 'resolveCompletion'> {
  let resolveCompletion: () => void = () => {}
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  return { completion, resolveCompletion }
}

function assertCanCreateDelegation(
  ctx: CollaborationToolContext,
  requestedCount = 1,
): AgentSessionMeta | undefined {
  const parent = getAgentSessionMeta(ctx.sessionId)
  const delegationDepth = parent?.delegationDepth ?? 0

  const delegatedExecution = delegationDepth > 0 || !!parent?.sourceDelegationId
  if (delegatedExecution || (!parent && ctx.triggeredBy === 'delegation')) {
    throw new Error('协作子会话不能继续创建新的子会话')
  }

  const runningCount = getRunningDelegationCount(ctx.sessionId)
  if (runningCount + requestedCount > MAX_RUNNING_DELEGATIONS_PER_PARENT) {
    throw new Error(`当前父会话已有 ${runningCount} 个运行中的协作子会话，最多允许 ${MAX_RUNNING_DELEGATIONS_PER_PARENT} 个`)
  }

  if (!ctx.channelId) {
    throw new Error('创建协作子会话需要可用的 channelId')
  }
  if (!ctx.workspaceId) {
    throw new Error('创建协作子会话需要绑定工作区')
  }

  return parent
}

function extractTextFromSdkMessage(message: SDKMessage): string[] {
  const record = message as Record<string, unknown>
  if (record.type !== 'assistant') return []

  const outerMessage = record.message
  if (!outerMessage || typeof outerMessage !== 'object') return []

  const content = (outerMessage as Record<string, unknown>).content
  if (!Array.isArray(content)) return []

  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const blockRecord = block as Record<string, unknown>
    if (blockRecord.type === 'text' && typeof blockRecord.text === 'string') {
      parts.push(blockRecord.text)
    }
  }
  return parts
}

function summarizeChildResult(childSessionId: string, messages?: AgentMessage[], currentRun = false): string {
  const lastAssistant = [...(messages ?? [])]
    .reverse()
    .find((message) => message.role === 'assistant' && message.content.trim().length > 0)
  if (lastAssistant) return truncateText(lastAssistant.content.trim(), RESULT_SUMMARY_CHAR_LIMIT)
  if (currentRun) return '本轮已结束，但没有可摘要的最终 assistant 文本。'
  const stored = getAgentSessionMeta(childSessionId)?.delegationResult
  if (stored) return stored.summary

  const sdkMessages = getAgentSessionSDKMessages(childSessionId)
  const sdkTexts: string[] = []
  for (const message of sdkMessages) {
    sdkTexts.push(...extractTextFromSdkMessage(message))
  }
  const text = sdkTexts.join('\n\n').trim()
  if (text) return truncateText(text, RESULT_SUMMARY_CHAR_LIMIT)

  return '子会话已结束，但未找到可摘要的 assistant 文本。请打开子会话查看完整记录。'
}

function markDelegationFinished(
  record: DelegationRecord,
  status: AgentDelegationStatus,
  fields: { error?: string; resultSummary?: string; executionRunId?: string } = {},
  options: { notifyParent?: boolean } = {},
): void {
  if (record.status !== 'running') return
  record.status = status
  record.completedAt = Date.now()
  record.error = fields.error
  record.resultSummary = fields.resultSummary
  const child = updateAgentSessionMeta(record.childSessionId, {
    delegationStatus: status,
    ...(fields.resultSummary ? { delegationResult: {
      summary: fields.resultSummary, updatedAt: record.completedAt,
      ...(fields.executionRunId ? { executionRunId: fields.executionRunId } : {}),
    } } : {}),
  })
  // 完成状态必须推回父会话所属的渲染进程。不能只依赖随后可能陈旧的全量列表刷新，
  // 否则子会话可能暂时丢失委派字段，被侧栏当作普通会话展示。
  _eventBusRef?.emit(record.parentSessionId, {
    kind: 'profer_event',
    event: {
      type: 'delegation_session_updated',
      session: child,
    },
  })
  // 子会话已结束，它名下的阻塞问题不再有回答对象。
  blockedEvents.clearDelegation(record.delegationId)
  record.resolveCompletion()
  // 父级联取消只负责让等待方立即返回：用户刚停止父会话，父会话正在收敛，
  // 任何自动续跑都会把运行重新拉起来。只有真正需要父会话决策的终态才唤起它。
  if (options.notifyParent !== false && !record.cancelRequested) scheduleParentAutoContinuation(record.parentSessionId)
}

/** 断点中断：需要父会话决策（续跑/改指令/放弃），不能当作结果回传。 */
function isCheckpointInterrupted(record: DelegationRecord): boolean {
  return record.status === 'interrupted'
}

function formatDelegationDetail(record: DelegationRecord): string {
  if (record.status === 'failed') return `错误：${record.error || '未知错误'}`
  if (record.status === 'cancelled') return '父会话被停止，级联取消；这不是可续跑的断点。'
  if (record.status === 'interrupted') return record.resultSummary || '中断前没有可摘要的 assistant 文本。'
  return record.resultSummary || '子会话未返回可摘要的 assistant 文本。'
}

function buildDelegationSummaryBlock(record: DelegationRecord): string {
  return `### ${record.title}\n- 委派 ID：${record.delegationId}\n- 子会话：${record.childSessionId}\n- 状态：${record.status}\n${truncateText(formatDelegationDetail(record), RESULT_SUMMARY_CHAR_LIMIT)}`
}

/**
 * 中断决策提示词：子会话在断点停住，父会话必须显式选择续跑、改指令或放弃。
 * 不能复用「结果回传」文案：那会让模型把中断当成完成，直接宣布任务结束。
 */
function buildParentInterruptionPrompt(records: DelegationRecord[]): string {
  const interrupted = records.filter(isCheckpointInterrupted)
  const finished = records.filter((record) => !isCheckpointInterrupted(record))
  return truncateText(
    [
      '以下协作子会话在断点处中断，尚未完成。不要把它当作已完成的任务，也不要假设它的结论可用。',
      '',
      interrupted.map(buildDelegationSummaryBlock).join('\n\n'),
      finished.length > 0 ? `\n其余子会话已结束：\n${finished.map(buildDelegationSummaryBlock).join('\n\n')}` : '',
      '',
      '请决定如何处理，并在回复中说明选择：',
      '1. 断点续跑：调用 continue_delegation，传 delegationId 和一条简短指令，回到原 Worker；原生记录缺失时可能降级恢复。',
      '2. 给出下一轮指示：在 continue_delegation 的 message 里写明新的要求、验收标准或边界。',
      '3. 放弃该子会话：说明原因并调整原任务计划，不要静默跳过。',
    ].join('\n'),
    AUTO_CONTINUATION_SUMMARY_LIMIT,
  )
}

function buildParentAutoContinuationPrompt(records: DelegationRecord[]): string {
  if (records.some(isCheckpointInterrupted)) return buildParentInterruptionPrompt(records)
  const summaries = records.map(buildDelegationSummaryBlock).join('\n\n')
  const steer = completedDelegationSteer(records[0]!.parentSessionId, records.map(record => ({ status: record.status })))
  return truncateText(
    `${steer ? `${steer}\n\n` : ''}所有协作子会话均已结束。请基于下列结果继续完成用户的原始任务；核验子会话的结论，不要把未验证内容当作事实。\n\n${summaries}`,
    AUTO_CONTINUATION_SUMMARY_LIMIT,
  )
}

/** 在同一父会话的全部 live 委派结束后，启动一轮携带结果的父会话。 */
function scheduleParentAutoContinuation(parentSessionId: string): void {
  if (parentAutoContinuationLocks.has(parentSessionId)) return
  const parentRecords = Array.from(delegations.values())
    .filter((record) => record.parentSessionId === parentSessionId && record.relation === 'subtask')
  if (parentRecords.some((record) => record.status === 'running')) return

  const completed = parentRecords.filter((record) => record.status !== 'cancelled'
    && !autoContinuedDelegationIds.has(record.delegationId)
    && !acknowledgedDelegationResultIds.has(record.delegationId))
  if (completed.length === 0) return

  const parent = getAgentSessionMeta(parentSessionId)
  // 历史会话可能缺少渠道；无渠道无法安全启动父会话，必须跳过而非将 undefined 传入运行器。
  if (!parent || !parent.channelId || parent.stoppedByUser || isAgentSessionActive(parentSessionId)) {
    console.info('[协作] 跳过父会话自动续跑', {
      parentSessionId,
      reason: !parent
        ? 'parent_missing'
        : !parent.channelId
          ? 'parent_channel_missing'
          : parent.stoppedByUser
            ? 'stopped_by_user'
            : 'parent_active',
    })
    return
  }

  parentAutoContinuationLocks.add(parentSessionId)
  completed.forEach((record) => autoContinuedDelegationIds.add(record.delegationId))
  // 自动续跑需要走 agent-service 的 headless 包装，而不是只调用底层 runner：
  // 前者会为父会话注册当前 renderer、发 external_run_started、转发流事件并发送
  // STREAM_COMPLETE。否则内容虽已落盘，但当前打开的父会话只能在切换回来后才重读到。
  runAgentHeadless(
    {
      sessionId: parentSessionId,
      messageAuthor: { type: 'system' },
      taskOrigin: { actor: { type: 'system' }, source: { type: 'task', id: completed[0]!.delegationId } },
      taskAuthorization: { kind: 'inherited', sourceRef: { type: 'session', id: parentSessionId } },
      triggerId: randomUUID(),
      userMessage: buildParentAutoContinuationPrompt(completed),
      taskReturnReferences: completed.map((record) => ({
        sessionId: record.childSessionId,
        title: record.title,
        status: record.status === 'running' ? 'interrupted' : record.status,
        summary: record.status === 'failed' ? record.error || '子会话执行失败。' : record.resultSummary || '子会话未返回可摘要的 assistant 文本。',
      })),
      channelId: parent.channelId,
      modelId: parent.modelId,
      workspaceId: parent.workspaceId,
      permissionModeOverride: parent.permissionMode,
      agentRuntime: parent.agentRuntime,
      // 框架结果回传不能开放“用户本轮明确要求”的预设写入入口。
      // 是否可继续派工由真实会话关系决定，不能只按触发标签阻断父会话。
      triggeredBy: 'delegation',
      startedAt: Date.now(),
    },
    {
      source: 'delegation',
      onError: (error) => {
        console.error(`[协作] 父会话自动续跑失败: parentSessionId=${parentSessionId}`, error)
      },
      onComplete: () => {
        parentAutoContinuationLocks.delete(parentSessionId)
        // 锁窗口期间若又有子会话恰好完成（markDelegationFinished 因锁被跳过），
        // 释放锁后必须复查一次，否则该子会话结果永远不会被父会话接收。
        scheduleParentAutoContinuation(parentSessionId)
      },
      onTitleUpdated: () => {},
    },
  ).catch((error: unknown) => {
    console.error(`[协作] 启动父会话自动续跑失败: parentSessionId=${parentSessionId}`, error)
    parentAutoContinuationLocks.delete(parentSessionId)
    // 与 onComplete 同理：启动失败也复查，避免漏收锁窗口内完成的子会话。
    scheduleParentAutoContinuation(parentSessionId)
  })
}

/**
 * 子会话被阻塞时唤醒父会话，给它一次决策机会。
 *
 * 判定（是否唤醒、是否已唤醒过、提示词内容）全部在 `@profer/agent-runtime`，
 * 这里只负责把父会话跑起来。父会话既没代答也没显式转交时，问题已经留在用户界面，
 * 按「已转交用户」收口，避免同一事件反复唤醒。
 */
function wakeParentForBlockedDelegations(parentSessionId: string): void {
  if (parentBlockedWakeLocks.has(parentSessionId)) return
  // 只唤醒 subtask：independent 是保留来源的独立工作会话，不随父停止，也不应把父会话拉回来。
  // 它被阻塞时父会话若正在 wait_for_delegations 仍会拿到 blocked，可自行决定是否代答。
  const records = Array.from(delegations.values())
    .filter((record) => record.parentSessionId === parentSessionId
      && record.relation === 'subtask'
      && record.status === 'running')
  if (records.length === 0) return

  const parent = getAgentSessionMeta(parentSessionId)
  const parentChannelId = parent?.channelId
  const pending = blockedEvents.pendingFor(records.map((record) => record.delegationId))
  const decision = decideDelegationBlockedWake(pending, {
    parentActive: isAgentSessionActive(parentSessionId),
    parentStoppedByUser: parent?.stoppedByUser,
    parentHasChannel: !!parentChannelId,
    childTitles: Object.fromEntries(records.map((record) => [record.delegationId, record.title])),
  })
  if (decision.action === 'skip') {
    if (decision.reason !== 'no_pending' && decision.reason !== 'already_handled') {
      console.info('[协作] 跳过父会话阻塞唤醒', { parentSessionId, reason: decision.reason })
    }
    return
  }
  // 决策已保证父会话存在且有渠道；这里只做类型收窄。
  if (!parent || !parentChannelId) return

  parentBlockedWakeLocks.add(parentSessionId)
  decision.eventIds.forEach((eventId) => blockedEvents.markWoken(eventId))
  const settleUnanswered = (): void => {
    for (const eventId of decision.eventIds) {
      const event = blockedEvents.get(eventId)
      if (event && !event.resolvedAt) blockedEvents.markEscalated(eventId)
    }
  }
  const release = (): void => {
    parentBlockedWakeLocks.delete(parentSessionId)
    // 锁窗口期间新到的阻塞不能丢：释放后复查一次（已处理的事件会被去重跳过）。
    queueMicrotask(() => wakeParentForBlockedDelegations(parentSessionId))
  }

  runAgentHeadless(
    {
      sessionId: parentSessionId,
      messageAuthor: { type: 'system' },
      taskOrigin: { actor: { type: 'system' }, source: { type: 'task', id: records[0]!.delegationId } },
      taskAuthorization: { kind: 'inherited', sourceRef: { type: 'session', id: parentSessionId } },
      triggerId: randomUUID(),
      userMessage: decision.prompt,
      channelId: parentChannelId,
      modelId: parent.modelId,
      workspaceId: parent.workspaceId,
      permissionModeOverride: parent.permissionMode,
      agentRuntime: parent.agentRuntime,
      // 与结果回传一致：框架唤醒不是用户发起的轮次，不能开放预设写入等用户授权入口。
      triggeredBy: 'delegation',
      startedAt: Date.now(),
    },
    {
      source: 'delegation',
      onError: (error) => {
        console.error(`[协作] 父会话阻塞唤醒失败: parentSessionId=${parentSessionId}`, error)
        settleUnanswered()
        release()
      },
      onComplete: () => {
        settleUnanswered()
        release()
      },
      onTitleUpdated: () => {},
    },
  ).catch((error: unknown) => {
    console.error(`[协作] 启动父会话阻塞唤醒失败: parentSessionId=${parentSessionId}`, error)
    settleUnanswered()
    release()
  })
}

function getDelegationContinuationFields(status: AgentDelegationStatus) {
  return {
    resumable: isResumableDelegationStatus(status),
    resumableFromCheckpoint: status === 'interrupted',
    continuationHint: status === 'running'
      ? '原 Worker 正在运行；请等待结束，必要时先停止并确认结束，不要为同任务追加指令另建 Worker。'
      : '同任务追加、修正或重试请用 continue_delegation 回到原 Worker；原生记录缺失时可能降级恢复，不保证缓存命中。',
  }
}

function getDelegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    taskKey: record.taskKey,
    taskId: record.delegationId,
    triggerId: record.triggerId,
    sourceRunId: record.sourceRunId,
    sourceSessionId: record.parentSessionId,
    parentSessionId: record.relation === 'subtask' ? record.parentSessionId : undefined,
    relation: record.relation,
    placement: record.placement,
    projection: record.placement === 'current' ? {
      sessionId: record.parentSessionId,
      executionSessionId: record.childSessionId,
      taskId: record.delegationId,
    } : undefined,
    childSessionId: record.childSessionId,
    channelId: record.channelId,
    modelId: record.modelId,
    title: record.title,
    role: record.role,
    goal: record.goal,
    permissionMode: record.permissionMode,
    presetReference: record.presetReference,
    status: record.status,
    ...(record.cancelRequested ? { cancelRequested: record.cancelRequested } : {}),
    ...getDelegationContinuationFields(record.status),
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    error: record.error,
    resultSummary: record.resultSummary,
    pendingBlockedEvents: getPendingBlockedEvents(record.delegationId),
  }
}

function listKnownDelegations(parentSessionId: string): Array<Record<string, unknown>> {
  const live = Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId)
    .map(getDelegationSummary)

  const liveIds = new Set(live.map((item) => item.delegationId))
  const persisted = listAgentSessions(true)
    .filter((session) => (session.sourceSessionId ?? session.parentSessionId) === parentSessionId && session.sourceDelegationId && !liveIds.has(session.sourceDelegationId))
    .map((session) => {
      const { status } = buildRecoveredDelegationState({ parentSessionId, delegationId: session.sourceDelegationId!, session })
      return {
        delegationId: session.sourceDelegationId,
        taskKey: session.delegationTaskKey,
        taskId: session.sourceDelegationId,
        sourceRunId: session.sourceRunId,
        sourceSessionId: parentSessionId,
        parentSessionId: session.parentSessionId,
        relation: session.delegationRelation ?? 'subtask',
        placement: session.delegationPlacement ?? 'child',
        projection: session.delegationPlacement === 'current' ? {
          sessionId: parentSessionId,
          executionSessionId: session.id,
          taskId: session.sourceDelegationId,
        } : undefined,
        childSessionId: session.id,
        channelId: session.channelId,
        modelId: session.modelId,
        title: session.title,
        role: session.delegationRole,
        goal: session.delegationGoal,
        permissionMode: session.permissionMode,
        presetReference: session.presetReference,
        status,
        ...getDelegationContinuationFields(status),
        startedAt: session.createdAt,
        completedAt: status !== 'running' ? session.updatedAt : undefined,
      }
    })

  return [...live, ...persisted]
}

function getDelegationResult(parentSessionId: string, delegationId: string): Record<string, unknown> {
  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== parentSessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    const result = getDelegationSummary(live)
    if (result.status !== 'running') acknowledgedDelegationResultIds.add(delegationId)
    return result
  }

  const session = getPersistedDelegationSession(parentSessionId, delegationId)
  if (!session) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }

  const { status } = buildRecoveredDelegationState({ parentSessionId, delegationId, session })
  const resultSummary = status !== 'running'
    ? summarizeChildResult(session.id)
    : undefined

  const result = {
    delegationId,
    taskKey: session.delegationTaskKey,
    taskId: delegationId,
    sourceRunId: session.sourceRunId,
    sourceSessionId: session.sourceSessionId ?? session.parentSessionId,
    parentSessionId: session.parentSessionId,
    relation: session.delegationRelation ?? 'subtask',
    placement: session.delegationPlacement ?? 'child',
    projection: session.delegationPlacement === 'current' ? {
      sessionId: parentSessionId,
      executionSessionId: session.id,
      taskId: delegationId,
    } : undefined,
    childSessionId: session.id,
    channelId: session.channelId,
    modelId: session.modelId,
    title: session.title,
    role: session.delegationRole,
    goal: session.delegationGoal,
    permissionMode: session.permissionMode,
    status,
    ...getDelegationContinuationFields(status),
    startedAt: session.createdAt,
    completedAt: status !== 'running' ? session.updatedAt : undefined,
    resultSummary,
  }
  if (result.status && result.status !== 'running') acknowledgedDelegationResultIds.add(delegationId)
  return result
}

function findPersistedDelegationSessions(delegationId: string): AgentSessionMeta[] {
  return listAgentSessions(true)
    .filter((item) => item.sourceDelegationId === delegationId)
}

function getPersistedDelegationSession(parentSessionId: string, delegationId: string): AgentSessionMeta | undefined {
  const sessions = findPersistedDelegationSessions(delegationId)
  // 来源关系是读取范围依据，不能把无 parent 的独立任务开放给任意会话。
  return sessions.find((item) => (item.sourceSessionId ?? item.parentSessionId) === parentSessionId)
}

function recoverDelegationRecordFromSession(
  parentSessionId: string,
  delegationId: string,
  session: AgentSessionMeta,
  fallbackPermissionMode: ProferPermissionMode | undefined,
  fallbackChannelId: string,
  fallbackModelId: string | undefined,
): DelegationRecord {
  const state = buildRecoveredDelegationState({
    parentSessionId: session.sourceSessionId ?? session.parentSessionId ?? parentSessionId,
    delegationId,
    session,
    fallbackPermissionMode,
  })
  const completionHandle = createDelegationCompletion()
  const record: DelegationRecord = {
    ...state,
    taskKey: session.delegationTaskKey,
    sourceRunId: session.sourceRunId,
    channelId: session.channelId ?? fallbackChannelId,
    modelId: session.modelId ?? fallbackModelId,
    ...completionHandle,
  }
  if (record.status !== 'running') {
    record.resolveCompletion()
    delegations.set(delegationId, record)
  }
  return record
}

function getDelegationRecordForContinuation(
  ctx: CollaborationToolContext,
  delegationId: string,
): DelegationRecord | undefined {
  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== ctx.sessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    return live
  }

  const session = getPersistedDelegationSession(ctx.sessionId, delegationId)
  if (!session) return undefined
  return recoverDelegationRecordFromSession(ctx.sessionId, delegationId, session, ctx.permissionMode, ctx.channelId, ctx.modelId)
}

function prepareDelegationContinuation(
  ctx: CollaborationToolContext,
  record: DelegationRecord,
): AgentSessionMeta {
  const child = getAgentSessionMeta(record.childSessionId)
  if (!child) throw new Error(`委派执行会话不存在: ${record.childSessionId}`)
  // 旧 Worker 没有快照，继续按原有会话的最新绑定恢复。
  assertDelegationModelSnapshot(child)
  const continuationChannelId = child.channelId ?? record.channelId
  const continuationModelId = assertEnabledModelForChannel({
    channelId: continuationChannelId,
    modelId: child.modelId ?? record.modelId,
    runtime: child.agentRuntime ?? ctx.agentRuntime ?? DEFAULT_AGENT_RUNTIME,
    purpose: '续跑原 Worker',
    delegation: { triggeredBy: ctx.triggeredBy, continuing: true },
  })
  record.channelId = continuationChannelId
  record.modelId = continuationModelId
  record.workspaceId = child.workspaceId ?? record.workspaceId
  record.presetReference = child.presetReference ?? record.presetReference
  const parent = getAgentSessionMeta(ctx.sessionId)
  const workspaceId = child.workspaceId ?? record.workspaceId ?? ctx.workspaceId
  const workspaceSlug = workspaceId ? getAgentWorkspace(workspaceId)?.slug : undefined
  const target = resolveDelegationPreset({ parent: child, workspaceSlug })
  const source = resolveDelegationPreset({ parent, workspaceSlug })
  record.permissionMode = resolveDelegationPermissionMode(
    resolveDelegationPermissionMode(ctx.permissionMode ?? parent?.permissionMode, source?.preset.permissionMode),
    target?.preset.permissionMode,
  )
  const updated = updateAgentSessionMeta(record.childSessionId, {
    delegationStatus: 'running',
    permissionMode: record.permissionMode,
  })
  record.status = 'running'
  record.error = undefined
  record.resultSummary = undefined
  record.cancelRequested = undefined
  record.completedAt = undefined
  Object.assign(record, createDelegationCompletion())
  record.startedAt = Date.now()
  record.triggerId = randomUUID()
  // 续跑是同一 delegationId 的新一轮：上一轮的去重标记必须清掉，
  // 否则这一轮结束后父会话收不到结果（被 autoContinued/acknowledged 当成已处理）。
  autoContinuedDelegationIds.delete(record.delegationId)
  acknowledgedDelegationResultIds.delete(record.delegationId)
  record.sourceRunId = ctx.sourceRunId
  return updated
}

interface WaitResolution {
  liveRecords: DelegationRecord[]
  settled: Array<Record<string, unknown>>
}

function resolveWaitTargets(ids: string[], parentSessionId: string): WaitResolution {
  const liveRecords: DelegationRecord[] = []
  const settled: Array<Record<string, unknown>> = []
  for (const id of ids) {
    const record = delegations.get(id)
    if (record) {
      if (record.parentSessionId !== parentSessionId) {
        throw new Error(`委派不属于当前父会话: ${id}`)
      }
      liveRecords.push(record)
      continue
    }
    settled.push(getDelegationResult(parentSessionId, id))
  }
  return { liveRecords, settled }
}

function getFinishedDelegationCount(records: DelegationRecord[]): number {
  return records.filter((record) => record.status !== 'running').length
}

/**
 * 等待子会话进展：完成 / 阻塞 / 超时。
 *
 * 阻塞必须提前返回：子会话等父会话回答、父会话等子会话完成，不提前返回就是互锁。
 */
async function waitForLiveRecords(
  records: DelegationRecord[],
  timeoutSeconds: number,
  liveTarget: number,
  signal?: AbortSignal,
): Promise<DelegationProgressWaitResult> {
  const isCompleted = (): boolean => getFinishedDelegationCount(records) >= liveTarget
  if (isCompleted()) return { status: 'completed' }

  let resolveCompleted: () => void = () => {}
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve
  })
  const check = (): void => {
    if (isCompleted()) resolveCompleted()
  }
  for (const record of records) {
    if (record.status === 'running') record.completion.then(check)
  }

  return waitForDelegationProgress({
    registry: blockedEvents,
    delegationIds: records.map((record) => record.delegationId),
    completed,
    isCompleted,
    timeoutMs: timeoutSeconds * 1000,
    initialBlocked: blockedEvents.pendingFor(records.map((record) => record.delegationId)),
    signal,
  })
}

function getCurrentParentPermissionMode(
  parent: AgentSessionMeta | undefined,
  fallback: ProferPermissionMode | undefined,
): ProferPermissionMode | undefined {
  const latestParent = parent ? getAgentSessionMeta(parent.id) : undefined
  return latestParent?.permissionMode ?? parent?.permissionMode ?? fallback
}

type ModelQuery = Pick<DelegateAgentArgs, 'channelId' | 'presetReference'>

function taskChildModel(ctx: CollaborationToolContext, parent?: AgentSessionMeta) {
  if (ctx.triggeredBy !== 'automation') return parent?.childModelPolicy
  // 指定会话的单次策略取自触发记录，绝不覆盖用户会话配置。
  const { listAutomationTriggers } = require('./automation-manager') as typeof import('./automation-manager')
  return listAutomationTriggers('running').find(t => t.targetSessionId === ctx.sessionId)?.execution?.childModelPolicy
}

function getAvailableAgentModels(ctx: CollaborationToolContext, input: ModelQuery = {}): Record<string, unknown> {
  const parent = getAgentSessionMeta(ctx.sessionId)
  const workspaceId = parent?.workspaceId ?? ctx.workspaceId
  const workspace = workspaceId ? getAgentWorkspace(workspaceId) : undefined
  const preset = input.presetReference ? resolveNewDelegationPreset(input.presetReference, workspace?.slug).preset : undefined
  const route = resolveDelegationModel({ parent: ctx, preset, policy: taskChildModel(ctx, parent),
    workspace: workspace?.executionPreferences?.childModel, global: globalExecutionPreferences,
    explicit: { channelId: input.channelId }, catalog: true })
  const currentModelId = route.modelId
  const summary = listEnabledAgentModelsForChannel(
    route.channelId,
    '读取协作子会话可用模型',
    ctx.agentRuntime ?? DEFAULT_AGENT_RUNTIME,
  )
  return {
    channelId: summary.channelId,
    source: route.source,
    channelName: summary.channelName,
    provider: summary.provider,
    currentModelId,
    currentModelAvailable: currentModelId
      ? summary.models.some((model) => model.id === currentModelId)
      : false,
    models: summary.models.map((model) => ({
      ...model,
      current: model.id === currentModelId,
    })),
    modelCount: summary.models.length,
    note: summary.models.length > 0
      ? '指定模型时请使用同一目录的 channelId 与 modelId。'
      : '当前渠道没有启用的 Agent 模型，请先在渠道设置中启用模型。',
  }
}

function stopDelegation(parentSessionId: string, delegationId: string): Record<string, unknown> {
  const record = delegations.get(delegationId)
  if (!record) {
    return {
      delegation: getDelegationResult(parentSessionId, delegationId),
      stopped: false,
      note: '该委派不在当前运行内存中（可能因应用重启已中断），无法主动停止。',
    }
  }
  if (record.parentSessionId !== parentSessionId) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }
  if (record.status !== 'running') {
    return {
      delegation: getDelegationSummary(record),
      stopped: false,
    }
  }

  // 由父协作工具取消子会话并非 child UI 的直接 user stop。
  // 父会话自己发起的取消不触发父会话续跑：它在工具调用里，下一步由模型自己决定。
  record.cancelRequested = 'delegation_cancel'
  try { stopRegisteredAgent(record.childSessionId, 'delegation_cancel') }
  catch (error) { record.cancelRequested = undefined; throw error }
  return {
    delegation: getDelegationSummary(record),
    stopped: true,
  }
}

/**
 * 停止指定父会话的所有运行中子会话（级联取消）
 *
 * 当用户在 UI 停止父 Agent 时，其委派的协作子会话也应一并停止。
 * 此函数由 AgentOrchestrator.stop() 调用，确保级联取消。
 *
 * @returns 实际停止的子会话数量
 */
export function stopDelegationsForParent(parentSessionId: string): number {
  let stopped = 0
  for (const record of delegations.values()) {
    if (record.parentSessionId === parentSessionId && record.relation === 'subtask' && record.status === 'running') {
      try {
        if (record.cancelRequested) continue
        record.cancelRequested = 'parent_cancel'
        stopRegisteredAgent(record.childSessionId, 'parent_cancel')

        stopped++
      } catch (err) {
        record.cancelRequested = undefined
        console.error(`[协作] 级联停止子会话失败: delegationId=${record.delegationId}`, err)
      }
    }
  }
  if (stopped > 0) {
    console.log(`[协作] 已级联停止 ${stopped} 个协作子会话 (父会话: ${parentSessionId})`)
  }
  return stopped
}

function findDelegationByTaskKey(
  ctx: CollaborationToolContext,
  workspaceId: string | undefined,
  taskKey: string,
): DelegationRecord | undefined {
  // forceNew 正常情况下会清掉旧键；兼容异常中断留下的多份绑定时取最新创建记录。
  const candidates = listAgentSessions(true).filter((session) =>
    (session.sourceSessionId ?? session.parentSessionId) === ctx.sessionId
    && session.workspaceId === workspaceId
    && session.delegationTaskKey === taskKey
    && session.sourceDelegationId)
  const session = candidates.reduce<AgentSessionMeta | undefined>((latest, item) =>
    !latest || item.createdAt >= latest.createdAt ? item : latest, undefined)
  if (!session?.sourceDelegationId) return undefined
  return getDelegationRecordForContinuation(ctx, session.sourceDelegationId)
}

function assertCompatibleTaskWorker(record: DelegationRecord, args: DelegateAgentArgs): void {
  const child = getAgentSessionMeta(record.childSessionId)
  if (!child) throw new Error('原 Worker 已不存在；核实后用 forceNew 显式新建')
  assertDelegationModelSnapshot(child)
  if ((args.channelId !== undefined && (!args.modelId || args.channelId !== child.channelId))
    || (args.placement !== undefined && args.placement !== record.placement)
    || (args.relation !== undefined && args.relation !== record.relation)
    || (args.modelId !== undefined && args.modelId !== (child.modelId ?? record.modelId))) {
    throw new Error('taskKey 已绑定不同位置、关系或模型的 Worker；请续跑原委派，或用 forceNew 显式新建')
  }
  const target = args.presetReference
  const existing = child.presetReference ?? record.presetReference
  if (target && (!existing || target.presetId !== existing.presetId
    || target.presetScope !== existing.presetScope
    || target.workspaceSlug !== existing.workspaceSlug
    || (target.presetVersion !== undefined && target.presetVersion !== existing.presetVersion))) {
    throw new Error('taskKey 已绑定不同预设的 Worker；请续跑原委派，或用 forceNew 显式新建')
  }
}

function startDelegation(
  ctx: CollaborationToolContext,
  parent: AgentSessionMeta | undefined,
  args: DelegateAgentArgs,
): StartDelegationResult {
  const task = assertNonBlank(args.task, 'task')
  const taskKey = args.taskKey === undefined ? undefined : assertNonBlank(args.taskKey, 'taskKey')
  if (taskKey && taskKey.length > 200) throw new Error('taskKey 最多 200 个字符')
  if (args.forceNew !== undefined && typeof args.forceNew !== 'boolean') throw new Error('forceNew 必须是布尔值')
  const workspaceId = parent?.workspaceId ?? ctx.workspaceId
  if (taskKey && !args.forceNew) {
    const existing = findDelegationByTaskKey(ctx, workspaceId, taskKey)
    if (existing) {
      assertCompatibleTaskWorker(existing, args)
      const child = getAgentSessionMeta(existing.childSessionId)!
      existing.channelId = child.channelId ?? existing.channelId
      existing.modelId = child.modelId ?? existing.modelId
      existing.presetReference = child.presetReference ?? existing.presetReference
      if (existing.status !== 'running') acknowledgedDelegationResultIds.add(existing.delegationId)
      return {
        record: existing,
        reused: true,
        effectivePermissionMode: child.permissionMode ?? existing.permissionMode,
        effectiveModelId: child.modelId ?? existing.modelId,
        effectivePresetReference: child.presetReference ?? existing.presetReference,
      }
    }
  }
  // 查重与建会话之间不 await：同进程并发调用和批量重复项不会双建。
  assertCanCreateDelegation(ctx)
  const arrangement = resolveDelegationArrangement(args)
  const delegationId = randomUUID()
  const role = args.role ?? 'custom'
  const title = normalizeTitle(args.title, `协作：${task}`)
  const goal = truncateText(task, DELEGATION_GOAL_CHAR_LIMIT)
  // 优先从持久化父会话继承，旧会话/无父上下文才安全回退 Claude。
  const inheritedRuntime = parent?.agentRuntime ?? ctx.agentRuntime ?? DEFAULT_AGENT_RUNTIME

  const { completion, resolveCompletion } = createDelegationCompletion()

  // 会话持久化后的工作区是唯一权威来源。工具调用上下文可能来自已切换项目的旧流，
  // 不能让它把子会话创建或执行到另一个项目中。
  const workspace = workspaceId ? getAgentWorkspace(workspaceId) : undefined
  const workspaceSlug = workspace?.slug
  if (workspaceId && !workspaceSlug) {
    throw new Error(`父会话工作区不存在: ${workspaceId}`)
  }
  // 所有可能失败的校验都必须发生在晋升草稿父会话之前，避免失败调用产生可见副作用。
  const resolvedPreset = resolveNewDelegationPreset(args.presetReference, workspaceSlug)
  const route = resolveDelegationModel({ parent: ctx, preset: resolvedPreset.preset,
    policy: taskChildModel(ctx, parent), workspace: workspace?.executionPreferences?.childModel, global: globalExecutionPreferences,
    explicit: args })
  const { channelId: effectiveChannelId, modelId: requestedModelId } = route
  const effectiveModelId = assertEnabledModelForChannel({
    channelId: effectiveChannelId,
    modelId: requestedModelId,
    runtime: inheritedRuntime,
    delegation: { triggeredBy: ctx.triggeredBy },
    purpose: args.modelId !== undefined
      ? '创建协作子会话'
      : resolvedPreset.preset.modelId
        ? `预设「${resolvedPreset.preset.name}」绑定模型`
        : '创建协作子会话',
  })
  const sourcePreset = resolveDelegationPreset({ parent, workspaceSlug })
  const sourcePermissionMode = resolveDelegationPermissionMode(
    ctx.permissionMode ?? getCurrentParentPermissionMode(parent, undefined),
    sourcePreset?.preset.permissionMode,
    inheritedRuntime,
  )
  const permissionMode = resolveDelegationPermissionMode(
    sourcePermissionMode,
    resolvedPreset.preset.permissionMode,
    inheritedRuntime,
  )

  // 创建真实子会话是用户对该项目会话的明确操作：严格校验通过后再晋升隐藏父会话，
  // 避免正式子会话挂在不可见父节点下而无法从项目树访问。
  const effectiveParent = parent?.draft
    ? updateAgentSessionMeta(parent.id, { draft: false })
    : parent
  const child = createAgentSession(
    title,
    effectiveChannelId,
    workspaceId,
    effectiveModelId,
    inheritedRuntime,
    false,
    // 先按既有默认创建，再在启动前写入严格解析后的稳定引用，避免裸 ID 作用域歧义。
    undefined,
  )
  const effectivePresetReference = resolvedPreset.reference
  const rootSessionId = effectiveParent?.rootSessionId ?? effectiveParent?.id ?? ctx.sessionId
  const childMeta = updateAgentSessionMeta(child.id, {
    parentSessionId: arrangement.relation === 'subtask' ? ctx.sessionId : undefined,
    sourceSessionId: ctx.sessionId,
    sourceRunId: ctx.sourceRunId,
    delegationRelation: arrangement.relation,
    delegationPlacement: arrangement.placement,
    rootSessionId,
    sourceDelegationId: delegationId,
    delegationTaskKey: taskKey,
    delegationModelSnapshot: effectiveModelId ? { ...route, modelId: effectiveModelId } : undefined,
    // 继承父会话的定时任务来源，保留自动化血缘；前端以 sourceDelegationId 优先
    // 展示委派徽章，不会被误判为定时任务（#993）。
    sourceAutomationId: effectiveParent?.sourceAutomationId,
    presetId: resolvedPreset.preset.id,
    presetReference: effectivePresetReference,
    delegationRole: role,
    delegationStatus: 'running',
    delegationDepth: (parent?.delegationDepth ?? 0) + 1,
    delegationGoal: goal,
    permissionMode,
  })

  if (taskKey && args.forceNew) {
    // 换 Worker 后旧记录仍可按 delegationId 续跑，但不再占有业务任务键。
    for (const previous of listAgentSessions(true)) {
      if (previous.id !== child.id && previous.delegationTaskKey === taskKey
        && (previous.sourceSessionId ?? previous.parentSessionId) === ctx.sessionId
        && previous.workspaceId === workspaceId) {
        updateAgentSessionMeta(previous.id, { delegationTaskKey: undefined, archived: previous.archived }, { touchUpdatedAt: false })
        const live = previous.sourceDelegationId ? delegations.get(previous.sourceDelegationId) : undefined
        if (live) live.taskKey = undefined
      }
    }
  }
  const record: DelegationRecord = {
    delegationId,
    taskKey,
    triggerId: randomUUID(),
    sourceRunId: ctx.sourceRunId,
    parentSessionId: ctx.sessionId,
    ...arrangement,
    childSessionId: child.id,
    workspaceId,
    channelId: effectiveChannelId,
    modelId: effectiveModelId,
    title,
    role,
    goal,
    permissionMode,
    presetReference: effectivePresetReference,
    status: 'running',
    startedAt: Date.now(),
    completion,
    resolveCompletion,
  }
  delegations.set(delegationId, record)
  pruneFinishedDelegations()
  _eventBusRef?.emit(ctx.sessionId, {
    kind: 'profer_event',
    event: { type: 'delegation_session_updated', session: childMeta },
  })

  const prompt = buildDelegationPrompt({
    parentSessionId: ctx.sessionId,
    delegationId,
    role,
    task,
    expectedOutput: args.expectedOutput,
    relation: arrangement.relation,
  })

  runRegisteredHeadlessAgent(
    {
      sessionId: child.id,
      ...buildDelegationDispatchFacts({ sessionId: ctx.sessionId, sourceRunId: ctx.sourceRunId, delegationId, triggerId: record.triggerId! }),
      userMessage: prompt,
      channelId: effectiveChannelId,
      modelId: effectiveModelId,
      workspaceId,
      permissionModeOverride: permissionMode,
      triggeredBy: 'delegation',
      startedAt: record.startedAt,
    },
    {
      source: 'delegation',
      onError: (error) => {
        markDelegationFinished(record, 'failed', { error })
      },
      onComplete: (messages, opts) => {
        // 级联取消会预先写入 cancelled；该状态仅阻断重复 delegation 收尾，
        // 不能阻断 agent-service 对同一 run 的权威 STREAM_COMPLETE 转发。
        // 后台任务等待不是终态：子会话仍持有执行权，提前收尾会让父会话误以为它已结束。
        if (opts?.backgroundTasksPending === true) return
        if (record.status === 'running') {
          const resultSummary = summarizeChildResult(child.id, messages, opts?.messagesScope === 'run')
          markDelegationFinished(record, resolveDelegationTerminalStatus(opts ?? {}), { resultSummary, executionRunId: opts?.runId })
        }
      },
      onTitleUpdated: (updatedTitle) => {
        record.title = updatedTitle
      },
    },
  ).catch((error: unknown) => {
    markDelegationFinished(record, 'failed', {
      error: error instanceof Error ? error.message : '未知错误',
    })
  })

  return {
    record,
    effectivePermissionMode: permissionMode,
    effectiveModelId,
    effectivePresetReference,
  }
}

function buildCollaborationSchemas(z: ZodModule['z']) {
  const nonBlankString = z.string().trim().min(1)
  const role = z.enum(['explore', 'research', 'implement', 'review', 'custom'])
  const delegateFields = {
    title: z.string().optional().describe('子会话标题，简短说明子任务'),
    role: role.optional().describe('子任务角色：explore/research/implement/review/custom'),
    task: nonBlankString.describe('发送给子 Agent 的完整任务说明，必须自包含必要上下文'),
    taskKey: nonBlankString.max(200).optional().describe('可选显式业务任务键；同来源会话和工作区内命中则只返回原 Worker，不执行本次 task；追加用 continue_delegation'),
    forceNew: z.boolean().optional().describe('显式新建并让同 taskKey 后续定位新 Worker；不停止或删除原 Worker'),
    expectedOutput: z.string().optional().describe('希望子 Agent 最终返回的格式或要点'),
    channelId: nonBlankString.optional().describe('指定渠道须同时提供对应的 modelId'),
    modelId: nonBlankString.optional().describe('覆盖目标预设或默认模型'),
    presetReference: buildZodDelegationPresetReferenceSchema(z),
    placement: z.enum(['current', 'child', 'independent']).optional().describe('承接位置：current 为父时间线投影且执行上下文隔离；child 为子会话（省略兼容旧调用）；independent 为独立工作会话'),
    relation: z.enum(['subtask', 'independent']).optional().describe('工作关系：subtask 随父停止；independent 保留来源且不随来源会话停止'),
  }
  const delegateItem = z.object(delegateFields)
  return {
    availableModels: { channelId: delegateFields.channelId, presetReference: delegateFields.presetReference },
    delegate: delegateFields,
    delegateBatch: {
      sharedContext: z.string().optional().describe('批量子任务共用背景，会自动拼接到每个子任务前'),
      items: z.array(delegateItem).min(1).max(MAX_RUNNING_DELEGATIONS_PER_PARENT).describe('要创建的子会话列表，最多 50 个'),
    },
    wait: {
      delegationIds: z.array(z.string()).optional().describe('要等待的委派 ID；不传则等待当前父会话当前运行中的全部委派'),
      mode: z.enum(['all', 'any']).optional().describe('等待模式：all 等全部完成，any 等至少 minCompleted 个完成'),
      minCompleted: z.number().int().min(1).max(MAX_RUNNING_DELEGATIONS_PER_PARENT).optional().describe('mode=any 时至少等待完成的数量，默认 1'),
      timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional().describe('最长等待秒数，默认 1800，最大 7200'),
    },
    list: {
      includeCompleted: z.boolean().optional().describe('是否包含已完成委派，默认 true'),
    },
    results: {
      delegationIds: z.array(z.string()).min(1).max(MAX_RUNNING_DELEGATIONS_PER_PARENT).describe('要读取结果的委派 ID 列表'),
    },
    stop: {
      delegationId: z.string().describe('要停止的委派 ID'),
    },
    stopBatch: {
      delegationIds: z.array(z.string()).min(1).max(MAX_RUNNING_DELEGATIONS_PER_PARENT).describe('要停止的委派 ID 列表'),
    },
    answer: {
      delegationId: nonBlankString.describe('子会话所属的委派 ID'),
      blockedEventId: nonBlankString.describe('要回答的阻塞事件 ID（从 delegation 的 pendingBlockedEvents 中获取）'),
      answers: z.record(z.string(), z.string()).optional().describe('AskUserQuestion 的回答（问题文本 → 答案文本）'),
      permissionBehavior: z.enum(['allow', 'deny']).optional().describe('Permission 请求的回复行为，默认 allow'),
    },
    continueD: {
      delegationId: nonBlankString.describe('要续跑的原委派 ID（已完成/失败/取消/中断；运行中须先等待结束）'),
      message: nonBlankString.describe('追加给子 Agent 的后续指令'),
    },
  }
}

export async function injectAgentCollaborationMcpServer(
  sdk: typeof import('@anthropic-ai/claude-agent-sdk'),
  mcpServers: Record<string, Record<string, unknown>>,
  ctx: CollaborationToolContext,
  disabledTools?: string[],
): Promise<void> {
  // Electron ASAR 环境下动态 ESM import 可能间歇性失败（Issue #1108），
  // 回退到 CommonJS require 兜底，避免 MCP 工具族在会话中途消失。
  let z: ZodModule['z']
  try {
    ({ z } = await import('zod') as ZodModule)
  } catch {
    z = require('zod').z
  }
  const schemas = buildCollaborationSchemas(z)

  const tools = [
      sdk.tool(
        'list_available_agent_models',
        '按目标预设或渠道列出可用模型。指定型号前先查此目录。',
        schemas.availableModels,
        async (args) => {
          return jsonResult(getAvailableAgentModels(ctx, args))
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'delegate_agent',
        DELEGATE_AGENT_DESCRIPTION,
        schemas.delegate,
        async (args) => {
          const parent = assertCanCreateDelegation(ctx, 0)
          const result = startDelegation(ctx, parent, args)

          return jsonResult({
            delegation: getDelegationSummary(result.record),
            effectivePermissionMode: result.effectivePermissionMode,
            effectiveModelId: result.effectiveModelId,
            effectivePresetReference: result.effectivePresetReference,
            reused: result.reused === true,
            note: result.reused
              ? '已定位原 Worker，本次 task 未执行。运行中请等待；追加或重试请调用 continue_delegation。'
              : '子会话已启动。需要结果时调用 wait_for_delegations。',
          })
        },
      ),
      sdk.tool(
        'delegate_agents',
        DELEGATE_AGENTS_DESCRIPTION,
        schemas.delegateBatch,
        async (args) => {
          const parent = assertCanCreateDelegation(ctx, 0)
          const created: StartDelegationResult[] = []
          const failures: Array<{ index: number; title?: string; error: string }> = []
          args.items.forEach((item, index) => {
            try {
              created.push(startDelegation(ctx, parent, {
                ...item,
                task: buildDelegationTaskWithSharedContext({
                  sharedContext: args.sharedContext,
                  task: item.task,
                }),
              }))
            } catch (error) {
              failures.push({
                index,
                title: item.title,
                error: error instanceof Error ? error.message : '未知错误',
              })
            }
          })

          return jsonResult({
            delegations: created.map((item) => ({ ...getDelegationSummary(item.record), reused: item.reused === true })),
            effectivePermissionModes: created.map((item) => ({
              delegationId: item.record.delegationId,
              permissionMode: item.effectivePermissionMode,
            })),
            effectiveModels: created.map((item) => ({
              delegationId: item.record.delegationId,
              modelId: item.effectiveModelId,
            })),
            effectivePresets: created.map((item) => ({
              delegationId: item.record.delegationId,
              presetReference: item.effectivePresetReference,
            })),
            failures,
            createdCount: created.filter((item) => !item.reused).length,
            reusedCount: created.filter((item) => item.reused).length,
            failedCount: failures.length,
            maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
            note: '批量派工已处理；每项 reused=true 表示 task 未执行，追加请用 continue_delegation。新建项可用 wait_for_delegations 等待；失败项见 failures。',
          })
        },
      ),
      sdk.tool(
        'wait_for_delegations',
        '等待一个或多个 Profer 协作子会话完成，并返回结构化结果摘要。支持 all 等全部完成，或 any 等部分完成。子会话被阻塞（提问/权限）时提前返回 status=blocked 与 blockedEvent，先决定代答或交给用户。',
        schemas.wait,
        async (args) => {
          const ids = args.delegationIds?.length
            ? args.delegationIds
            : Array.from(delegations.values())
              .filter((item) => item.parentSessionId === ctx.sessionId && item.status === 'running')
              .map((item) => item.delegationId)
          const { liveRecords, settled } = resolveWaitTargets(ids, ctx.sessionId)
          const totalTargets = liveRecords.length + settled.length
          if (totalTargets === 0) {
            return jsonResult({ delegations: [], note: '没有找到可等待的协作委派' })
          }

          const mode = args.mode ?? 'all'
          const minCompleted = args.minCompleted ?? 1
          const timeoutSeconds = Math.min(args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS)
          const targetCompleted = mode === 'all'
            ? totalTargets
            : Math.max(1, Math.min(minCompleted, totalTargets))
          const liveTarget = Math.max(0, targetCompleted - settled.length)
          const waitResult: DelegationProgressWaitResult = liveRecords.length > 0
            ? await waitForLiveRecords(liveRecords, timeoutSeconds, liveTarget)
            : { status: 'completed' }

          const allDelegations = [...liveRecords.map(getDelegationSummary), ...settled]
          for (const item of allDelegations) {
            if (item.status !== 'running' && typeof item.delegationId === 'string') acknowledgedDelegationResultIds.add(item.delegationId)
          }
          return jsonResult({
            status: waitResult.status,
            blockedEvent: waitResult.status === 'blocked' ? waitResult.event : undefined,
            mode,
            completedCount: allDelegations.filter((item) => item.status !== 'running').length,
            runningCount: allDelegations.filter((item) => item.status === 'running').length,
            delegations: allDelegations,
            behaviorSteer: completedDelegationSteer(ctx.sessionId, allDelegations),
            note: waitResult.status === 'blocked'
              ? '子会话被阻塞：能确定答案就调用 answer_delegation_question 代答；确定不了就交给用户，问题已在用户界面等待回答。'
              : undefined,
          })
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'list_delegations',
        '列出当前父会话创建的 Profer 协作子会话及状态。',
        schemas.list,
        async (args) => {
          const items = listKnownDelegations(ctx.sessionId)
          const delegationsResult = args.includeCompleted === false
            ? items.filter((item) => item.status === 'running')
            : items
          return jsonResult({
            maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
            runningCount: delegationsResult.filter((item) => item.status === 'running').length,
            delegations: delegationsResult,
          })
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'get_delegation_results',
        '按委派 ID 读取一个或多个 Profer 协作子会话的结果摘要。适合先 list 后按需取结果，或父会话恢复后读取已完成子会话。',
        schemas.results,
        async (args) => {
          const results = args.delegationIds.map((delegationId) => getDelegationResult(ctx.sessionId, delegationId))
          for (const item of results) {
            if (item.status !== 'running' && typeof item.delegationId === 'string') acknowledgedDelegationResultIds.add(item.delegationId)
          }
          return jsonResult({ delegations: results, behaviorSteer: completedDelegationSteer(ctx.sessionId, results) })
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'stop_delegation',
        '停止一个正在运行的 Profer 协作子会话。',
        schemas.stop,
        async (args) => {
          return jsonResult(stopDelegation(ctx.sessionId, args.delegationId))
        },
      ),
      sdk.tool(
        'stop_delegations',
        '批量停止多个正在运行的 Profer 协作子会话。',
        schemas.stopBatch,
        async (args) => {
          return jsonResult({
            results: args.delegationIds.map((delegationId) => stopDelegation(ctx.sessionId, delegationId)),
          })
        },
      ),
      sdk.tool(
        'answer_delegation_question',
        '代答协作子会话的阻塞问题（AskUserQuestion）或审批权限请求（Permission）。只有在能从用户指令或已核验上下文直接推出唯一答案时才代答；需要用户偏好、取舍或高风险授权时不要代答，问题会留在用户界面等待用户回答。从 blockedEvent 或 delegation 的 pendingBlockedEvents 获取 blockedEventId。',
        schemas.answer,
        async (args) => {
          const blocked = getBlockedEventById(args.blockedEventId)
          if (!blocked) throw new Error(`阻塞事件不存在: ${args.blockedEventId}`)
          if (blocked.resolvedAt) return jsonResult({ answered: false, note: '该阻塞事件已被解决' })

          const record = delegations.get(blocked.delegationId)
          if (record && record.parentSessionId !== ctx.sessionId) {
            throw new Error(`委派不属于当前父会话: ${blocked.delegationId}`)
          }

          if (blocked.kind === 'ask_user') {
            const { askUserService } = await import('./agent-ask-user-service')
            const answers = args.answers ?? {}
            const sessionId = await askUserService.respondToAskUser(blocked.requestId, answers)
            const answered = !!sessionId
            if (answered) blockedEvents.resolve(blocked.id, 'answered_by_parent')
            if (answered && _eventBusRef) {
              _eventBusRef.emit(blocked.childSessionId, {
                kind: 'profer_event',
                event: { type: 'ask_user_resolved', requestId: blocked.requestId },
              })
            }
            return jsonResult({ answered, type: 'ask_user' })
          }

          if (blocked.kind === 'permission') {
            const { permissionService } = await import('./agent-permission-service')
            const behavior = args.permissionBehavior ?? 'allow'
            const sessionId = permissionService.respondToPermission(blocked.requestId, behavior, false)
            const answered = !!sessionId
            if (answered) blockedEvents.resolve(blocked.id, 'answered_by_parent')
            if (answered && _eventBusRef) {
              _eventBusRef.emit(blocked.childSessionId, {
                kind: 'profer_event',
                event: { type: 'permission_resolved', requestId: blocked.requestId, behavior },
              })
            }
            return jsonResult({ answered, type: 'permission', behavior })
          }

          return jsonResult({ answered: false, note: '无法匹配阻塞事件类型' })
        },
      ),
      sdk.tool(
        'continue_delegation',
        CONTINUE_DELEGATION_DESCRIPTION,
        schemas.continueD,
        async (args) => {
          const record = getDelegationRecordForContinuation(ctx, args.delegationId)
          if (!record) throw new Error(`未找到当前会话下的委派: ${args.delegationId}`)
          if (record.status === 'running') {
            throw new Error(`委派正在运行中，无法追加指令。请先等待完成或停止后再继续: ${args.delegationId}`)
          }

          const child = prepareDelegationContinuation(ctx, record)
          const startedAt = record.startedAt

          runRegisteredHeadlessAgent(
            {
              sessionId: record.childSessionId,
              ...buildDelegationDispatchFacts({ sessionId: ctx.sessionId, sourceRunId: ctx.sourceRunId, delegationId: record.delegationId, triggerId: record.triggerId! }),
              userMessage: args.message,
              channelId: record.channelId,
              modelId: record.modelId,
              workspaceId: child.workspaceId ?? record.workspaceId ?? ctx.workspaceId,
              permissionModeOverride: record.permissionMode,
              triggeredBy: 'delegation',
              startedAt,
            },
            {
              source: 'delegation',
              onError: (error) => {
                markDelegationFinished(record, 'failed', { error })
              },
              onComplete: (messages, opts) => {
                if (opts?.backgroundTasksPending === true) return
                if (record.status === 'running') {
                  const resultSummary = summarizeChildResult(record.childSessionId, messages, opts?.messagesScope === 'run')
                  markDelegationFinished(record, resolveDelegationTerminalStatus(opts ?? {}), { resultSummary, executionRunId: opts?.runId })
                }
              },
              onTitleUpdated: () => {},
            },
          ).catch((error: unknown) => {
            markDelegationFinished(record, 'failed', {
              error: error instanceof Error ? error.message : '未知错误',
            })
          })

          const waitResult = await waitForLiveRecords([record], DEFAULT_WAIT_SECONDS, 1)

          const delegation = getDelegationSummary(record)
          if (delegation.status !== 'running') acknowledgedDelegationResultIds.add(record.delegationId)
          return jsonResult({
            delegation,
            blockedEvent: waitResult.status === 'blocked' ? waitResult.event : undefined,
            note: waitResult.status === 'blocked'
              ? '子会话被阻塞：能确定答案就代答，确定不了就交给用户。'
              : delegation.status === 'running' ? '子会话仍在运行中（等待超时），可稍后用 wait_for_delegations 等待结果。' : undefined,
          })
        },
      ),
  ]

  const server = sdk.createSdkMcpServer({
    name: 'collaboration',
    version: '1.0.0',
    tools: filterDisabledTools(tools, disabledTools),
  })

  mcpServers.collaboration = server as unknown as Record<string, unknown>
  console.log('[Agent 编排] 已注入内置协作会话工具 (collaboration)')
}
export function buildPiCollaborationTools(
  sdk: typeof import('@earendil-works/pi-coding-agent'),
  ctx: CollaborationToolContext,
): unknown[] {
  const { Type } = require('typebox') as typeof import('typebox')

  const roleType = Type.Optional(Type.Union([
    Type.Literal('explore'),
    Type.Literal('research'),
    Type.Literal('implement'),
    Type.Literal('review'),
    Type.Literal('custom'),
  ], { description: '子任务角色' }))

  const delegateItemType = Type.Object({
    title: Type.Optional(Type.String({ description: '子会话标题' })),
    role: roleType,
    task: Type.String({ description: '发送给子 Agent 的完整任务说明' }),
    taskKey: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '显式任务键；同来源会话和工作区内命中只返回原 Worker，不执行本次 task；追加用 continue_delegation' })),
    forceNew: Type.Optional(Type.Boolean({ description: '显式新建并替换 taskKey 的后续定位，不停止或删除原 Worker' })),
    expectedOutput: Type.Optional(Type.String({ description: '希望子 Agent 最终返回的格式或要点' })),
    channelId: Type.Optional(Type.String({ minLength: 1 })),
    modelId: Type.Optional(Type.String({ description: '可选目标模型 ID' })),
    presetReference: buildTypeBoxDelegationPresetReferenceSchema(Type),
    placement: Type.Optional(Type.Union([Type.Literal('current'), Type.Literal('child'), Type.Literal('independent')], { description: '承接位置：current 为父时间线投影且执行上下文隔离；child 为子会话（省略兼容旧调用）；independent 为独立工作会话' })),
    relation: Type.Optional(Type.Union([Type.Literal('subtask'), Type.Literal('independent')], { description: '工作关系：subtask 随父停止；independent 保留来源且不随来源会话停止' })),
  })

  function piJsonResult(payload: unknown): { content: Array<{ type: 'text'; text: string }>; details: unknown } {
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      details: payload,
    }
  }

  return [
    sdk.defineTool({
      name: 'mcp__collaboration__list_available_agent_models',
      label: '列出可用模型',
      description: '按目标预设或渠道列出可用模型。指定型号前先查此目录。',
      parameters: Type.Object({ channelId: Type.Optional(Type.String({ minLength: 1 })), presetReference: buildTypeBoxDelegationPresetReferenceSchema(Type) }),
      async execute(_id: string, params: unknown) {
        return piJsonResult(getAvailableAgentModels(ctx, params as ModelQuery))
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__delegate_agent',
      label: '委派子 Agent',
      description: DELEGATE_AGENT_DESCRIPTION,
      parameters: delegateItemType,
      async execute(_toolCallId: string, params: unknown) {
        const args = params as DelegateAgentArgs
        const parent = assertCanCreateDelegation(ctx, 0)
        const result = startDelegation(ctx, parent, args)
        return piJsonResult({
          delegation: getDelegationSummary(result.record),
          effectivePermissionMode: result.effectivePermissionMode,
          effectiveModelId: result.effectiveModelId,
          effectivePresetReference: result.effectivePresetReference,
          reused: result.reused === true,
          note: result.reused
            ? '已定位原 Worker，本次 task 未执行。运行中请等待；追加或重试请调用 continue_delegation。'
            : '子会话已启动。需要结果时调用 wait_for_delegations。',
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__delegate_agents',
      label: '批量委派子 Agent',
      description: DELEGATE_AGENTS_DESCRIPTION,
      parameters: Type.Object({
        sharedContext: Type.Optional(Type.String({ description: '批量子任务共用背景' })),
        items: Type.Array(delegateItemType, { minItems: 1, maxItems: MAX_RUNNING_DELEGATIONS_PER_PARENT, description: '要派发的任务列表，最多 50 个' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { sharedContext?: string; items: DelegateAgentArgs[] }
        if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > MAX_RUNNING_DELEGATIONS_PER_PARENT) {
          throw new Error('批量任务须为 1 到 50 项')
        }
        const parent = assertCanCreateDelegation(ctx, 0)
        const created: StartDelegationResult[] = []
        const failures: Array<{ index: number; title?: string; error: string }> = []
        args.items.forEach((item, index) => {
          try {
            created.push(startDelegation(ctx, parent, {
              ...item,
              task: buildDelegationTaskWithSharedContext({
                sharedContext: args.sharedContext,
                task: item.task,
              }),
            }))
          } catch (error) {
            failures.push({
              index,
              title: item.title,
              error: error instanceof Error ? error.message : '未知错误',
            })
          }
        })
        return piJsonResult({
          delegations: created.map((item) => ({ ...getDelegationSummary(item.record), reused: item.reused === true })),
          effectivePermissionModes: created.map((item) => ({
            delegationId: item.record.delegationId,
            permissionMode: item.effectivePermissionMode,
          })),
          effectiveModels: created.map((item) => ({
            delegationId: item.record.delegationId,
            modelId: item.effectiveModelId,
          })),
          effectivePresets: created.map((item) => ({
            delegationId: item.record.delegationId,
            presetReference: item.effectivePresetReference,
          })),
          failures,
          createdCount: created.filter((item) => !item.reused).length,
          reusedCount: created.filter((item) => item.reused).length,
          failedCount: failures.length,
          maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__wait_for_delegations',
      label: '等待子会话完成',
      description: '等待一个或多个 Profer 协作子会话完成，并返回结构化结果摘要。子会话被阻塞时提前返回 blocked 状态。',
      parameters: Type.Object({
        delegationIds: Type.Optional(Type.Array(Type.String(), { description: '要等待的委派 ID' })),
        mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
        minCompleted: Type.Optional(Type.Number({ description: 'mode=any 时至少等待完成的数量，默认 1' })),
        timeoutSeconds: Type.Optional(Type.Number({ description: '最长等待秒数，默认 1800' })),
      }),
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
        const args = params as { delegationIds?: string[]; mode?: 'all' | 'any'; minCompleted?: number; timeoutSeconds?: number }
        const ids = args.delegationIds?.length
          ? args.delegationIds
          : Array.from(delegations.values())
            .filter((item) => item.parentSessionId === ctx.sessionId && item.status === 'running')
            .map((item) => item.delegationId)
        const { liveRecords, settled } = resolveWaitTargets(ids, ctx.sessionId)
        const totalTargets = liveRecords.length + settled.length
        if (totalTargets === 0) {
          return piJsonResult({ delegations: [], note: '没有找到可等待的协作委派' })
        }
        const mode = args.mode ?? 'all'
        const minCompleted = args.minCompleted ?? 1
        const timeoutSeconds = Math.min(args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS)
        const targetCompleted = mode === 'all' ? totalTargets : Math.max(1, Math.min(minCompleted, totalTargets))
        const liveTarget = Math.max(0, targetCompleted - settled.length)
        const waitResult: DelegationProgressWaitResult = liveRecords.length > 0
          ? await waitForLiveRecords(liveRecords, timeoutSeconds, liveTarget, signal)
          : { status: 'completed' }
        const allDelegations = [...liveRecords.map(getDelegationSummary), ...settled]
        for (const item of allDelegations) {
          if (item.status !== 'running' && typeof item.delegationId === 'string') acknowledgedDelegationResultIds.add(item.delegationId)
        }
        return piJsonResult({
          status: waitResult.status,
          blockedEvent: waitResult.status === 'blocked' ? waitResult.event : undefined,
          mode,
          completedCount: allDelegations.filter((item) => item.status !== 'running').length,
          runningCount: allDelegations.filter((item) => item.status === 'running').length,
          delegations: allDelegations,
          behaviorSteer: completedDelegationSteer(ctx.sessionId, allDelegations),
          note: waitResult.status === 'blocked'
            ? '子会话被阻塞：能确定答案就调用 answer_delegation_question 代答；确定不了就交给用户，问题已在用户界面等待回答。'
            : undefined,
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__list_delegations',
      label: '列出协作子会话',
      description: '列出当前父会话创建的 Profer 协作子会话及状态。',
      parameters: Type.Object({
        includeCompleted: Type.Optional(Type.Boolean({ description: '是否包含已完成委派，默认 true' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { includeCompleted?: boolean }
        const items = listKnownDelegations(ctx.sessionId)
        const delegationsResult = args.includeCompleted === false
          ? items.filter((item) => item.status === 'running')
          : items
        return piJsonResult({
          maxRunningDelegations: MAX_RUNNING_DELEGATIONS_PER_PARENT,
          runningCount: delegationsResult.filter((item) => item.status === 'running').length,
          delegations: delegationsResult,
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__get_delegation_results',
      label: '读取子会话结果',
      description: '按委派 ID 读取一个或多个 Profer 协作子会话的结果摘要。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要读取结果的委派 ID 列表' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationIds: string[] }
        const results = args.delegationIds.map((delegationId) => getDelegationResult(ctx.sessionId, delegationId))
        for (const item of results) {
          if (item.status !== 'running' && typeof item.delegationId === 'string') acknowledgedDelegationResultIds.add(item.delegationId)
        }
        return piJsonResult({ delegations: results, behaviorSteer: completedDelegationSteer(ctx.sessionId, results) })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__stop_delegation',
      label: '停止子会话',
      description: '停止一个正在运行的 Profer 协作子会话。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要停止的委派 ID' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string }
        return piJsonResult(stopDelegation(ctx.sessionId, args.delegationId))
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__stop_delegations',
      label: '批量停止子会话',
      description: '批量停止多个正在运行的 Profer 协作子会话。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要停止的委派 ID 列表' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationIds: string[] }
        return piJsonResult({
          results: args.delegationIds.map((delegationId) => stopDelegation(ctx.sessionId, delegationId)),
        })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__answer_delegation_question',
      label: '代答子会话问题',
      description: '代答协作子会话的阻塞问题或审批权限请求。能确定答案才代答，否则交给用户。从 blockedEvent 的 id 获取 blockedEventId。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '子会话所属的委派 ID' }),
        blockedEventId: Type.String({ description: '要回答的阻塞事件 ID' }),
        answers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'AskUserQuestion 的回答' })),
        permissionBehavior: Type.Optional(Type.Union([Type.Literal('allow'), Type.Literal('deny')])),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string; blockedEventId: string; answers?: Record<string, string>; permissionBehavior?: 'allow' | 'deny' }
        const blocked = getBlockedEventById(args.blockedEventId)
        if (!blocked) throw new Error(`阻塞事件不存在: ${args.blockedEventId}`)
        if (blocked.resolvedAt) return piJsonResult({ answered: false, note: '该阻塞事件已被解决' })

        const record = delegations.get(blocked.delegationId)
        if (record && record.parentSessionId !== ctx.sessionId) {
          throw new Error(`委派不属于当前父会话: ${blocked.delegationId}`)
        }

        if (blocked.kind === 'ask_user') {
          const { askUserService } = await import('./agent-ask-user-service')
          const answers = args.answers ?? {}
          const sessionId = await askUserService.respondToAskUser(blocked.requestId, answers)
          const answered = !!sessionId
          if (answered) blockedEvents.resolve(blocked.id, 'answered_by_parent')
          if (answered && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'profer_event',
              event: { type: 'ask_user_resolved', requestId: blocked.requestId },
            })
          }
          return piJsonResult({ answered, type: 'ask_user' })
        }

        if (blocked.kind === 'permission') {
          const { permissionService } = await import('./agent-permission-service')
          const behavior = args.permissionBehavior ?? 'allow'
          const sessionId = permissionService.respondToPermission(blocked.requestId, behavior, false)
          const answered = !!sessionId
          if (answered) blockedEvents.resolve(blocked.id, 'answered_by_parent')
          if (answered && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'profer_event',
              event: { type: 'permission_resolved', requestId: blocked.requestId, behavior },
            })
          }
          return piJsonResult({ answered, type: 'permission', behavior })
        }

        return piJsonResult({ answered: false, note: '无法匹配阻塞事件类型' })
      },
    }),
    sdk.defineTool({
      name: 'mcp__collaboration__continue_delegation',
      label: '追加后续指令',
      description: CONTINUE_DELEGATION_DESCRIPTION,
      parameters: Type.Object({
        delegationId: Type.String({ description: '要继续操作的委派 ID' }),
        message: Type.String({ description: '追加给子 Agent 的后续指令' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { delegationId: string; message: string }
        const record = getDelegationRecordForContinuation(ctx, args.delegationId)
        if (!record) throw new Error(`未找到当前会话下的委派: ${args.delegationId}`)
        if (record.status === 'running') {
          throw new Error(`委派正在运行中，无法追加指令: ${args.delegationId}`)
        }

        const child = prepareDelegationContinuation(ctx, record)
        const startedAt = record.startedAt

        runRegisteredHeadlessAgent(
          {
            sessionId: record.childSessionId,
            ...buildDelegationDispatchFacts({ sessionId: ctx.sessionId, sourceRunId: ctx.sourceRunId, delegationId: record.delegationId, triggerId: record.triggerId! }),
            userMessage: args.message,
            channelId: record.channelId,
            modelId: record.modelId,
            workspaceId: child.workspaceId ?? record.workspaceId ?? ctx.workspaceId,
            permissionModeOverride: record.permissionMode,
            triggeredBy: 'delegation',
            startedAt,
          },
          {
            source: 'delegation',
            onError: (error) => {
              markDelegationFinished(record, 'failed', { error })
            },
            onComplete: (messages, opts) => {
              if (opts?.backgroundTasksPending === true) return
              if (record.status === 'running') {
                const resultSummary = summarizeChildResult(record.childSessionId, messages, opts?.messagesScope === 'run')
                markDelegationFinished(record, resolveDelegationTerminalStatus(opts ?? {}), { resultSummary, executionRunId: opts?.runId })
              }
            },
            onTitleUpdated: () => {},
          },
        ).catch((error: unknown) => {
          markDelegationFinished(record, 'failed', {
            error: error instanceof Error ? error.message : '未知错误',
          })
        })

        const waitResult = await waitForLiveRecords([record], DEFAULT_WAIT_SECONDS, 1)

        const delegation = getDelegationSummary(record)
        if (delegation.status !== 'running') acknowledgedDelegationResultIds.add(record.delegationId)
        return piJsonResult({
          delegation,
          blockedEvent: waitResult.status === 'blocked' ? waitResult.event : undefined,
          note: waitResult.status === 'blocked'
            ? '子会话被阻塞：能确定答案就代答，确定不了就交给用户。'
            : delegation.status === 'running' ? '子会话仍在运行中（等待超时），可稍后用 wait_for_delegations 等待结果。' : undefined,
        })
      },
    }),
  ]
}
