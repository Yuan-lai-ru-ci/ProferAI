/**
 * 「运行服务」实现（A2 · @profer/agent-host）。
 *
 * 职责：去重、并发准入、事件缓冲与终态、交互超时、迟到回应、取消、shutdown。
 * 真实 runtime 操作全部经 {@link AgentHostPorts} 注入；本文件不启动任何执行链。
 */

import type { AgentRunOutcome } from '@profer/agent-runtime'
import { REQUIRED_ANSWER_KIND } from './ports'
import type {
  AgentHostPorts,
  AgentHostRun,
  AgentHostRunService,
  RunAnswer,
  RunEvent,
  RunExecuteCallbacks,
  RunExecuteInput,
  RunInteractionRequest,
  RunResult,
  RunStartError,
  StartRunInput,
  RunStatus,
} from './ports'

const DEFAULT_INTERACTION_TIMEOUT_MS = 60_000
/** 单 run 事件缓冲上限；超出丢旧，终态不丢。 */
const DEFAULT_MAX_BUFFERED_EVENTS = 1_000
/** 实例保留的 run 记录上限；超出按最旧终态淘汰，不无限堆消息。 */
const DEFAULT_MAX_RETAINED_RUNS = 500

/** 一个待答复的交互请求（每个有自己的超时计时器）。 */
interface PendingInteraction {
  type: RunInteractionRequest['type']
  /** 真实待答 requestId（不是调用方的调用 ID）。 */
  requestId: string
  /** 已成功答复：不再接受第二个回复。 */
  answered: boolean
  /** 专属超时计时器；成功答复后才清理。 */
  timer?: ReturnType<typeof setTimeout>
}

/** start 的稳定拒绝错误：调用方按 code 判断，不做字符串比较。 */
export class AgentHostRunStartError extends Error {
  constructor(readonly code: RunStartError['code'], message: string) {
    super(message)
    this.name = 'AgentHostRunStartError'
  }
}

async function fingerprint(blocks: NonNullable<StartRunInput['blocks']>): Promise<string> {
  const content = JSON.stringify(blocks.map(b => b.type === 'text'
    ? ['text', b.text] : ['image', b.mimeType, b.data]))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 内部 run 状态（不对外暴露）。 */
interface RunRecord {
  runId: string
  sessionId: string
  requestId: string
  prompt: string
  blocks?: StartRunInput['blocks']
  blockKey?: Promise<string>
  /** 事件缓冲（seq 已编号，有上限，超出丢旧）。 */
  events: RunEvent[]
  /** 下一个 seq（始终单调递增，不受丢旧影响）。 */
  nextSeq: number
  /** 等待新事件的消费者唤醒列表。 */
  waiters: Array<() => void>
  /** 是否已有终态。 */
  settled: boolean
  /** 终态结果。 */
  result?: RunResult
  /** 终态 resolve（result() 等待）。 */
  resolveResult: (value: RunResult) => void
  /** 终态 promise（result() 等待用）。 */
  resultPromise: Promise<RunResult>
  /** 是否收到取消 / 停止请求。 */
  stopRequested: boolean
  /** 停止 promise（幂等）。 */
  stopPromise?: Promise<void>
  /** 待写入终态的停止原因（交互需交互 / 取消）：与执行器完成竞争时仍保留真实原因。 */
  pendingStopReason?: string
  /** 真实适配器已取得准入（onAdmitted 已调）→ 才推 run_started。 */
  admitted: boolean
  /** 收到的交互请求：pending requestId -> 状态（含各自的超时计时器）。 */
  interactions: Map<string, PendingInteraction>
  /** 本轮最后一条 assistant 正文。 */
  lastAssistantText: string
  /** 本轮 abort 控制器（传给 prepare / execute）。 */
  abort: AbortController
  /** 终态时间（淘汰时用）。 */
  settledAt?: number
}

/** 交互请求的类型判定：只接受计划书声明过的三种交互类型。 */
function isInteractionType(type: unknown): type is RunInteractionRequest['type'] {
  return type === 'permission_request' || type === 'ask_user_request' || type === 'exit_plan_mode_request'
}

/**
 * 从指定角色的消息里抽取正文文本（与 coordinator / core 的投影口径一致：
 * content 数组中 type === 'text' 的 block 拼接）。
 */
export function turnMessageText(message: unknown, role: 'assistant' | 'user'): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const record = message as { type?: unknown; message?: { content?: unknown } }
  if (record.type !== role) return undefined
  const content = record.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string') {
      text += (block as { text: string }).text
    }
  }
  return text
}

/** 由交互类型给出「需交互」的停止原因。 */
function interactionReason(type: RunInteractionRequest['type']): string {
  if (type === 'permission_request') return '需要交互才能批准工具调用'
  if (type === 'ask_user_request') return '需要交互回答用户问题'
  return '需要交互审批计划'
}

export interface CreateRunServiceOptions {
  /** runId 生成器（默认 crypto.randomUUID）。 */
  createRunId?: () => string
  /** 单 run 事件缓冲上限（默认 1000）；超出丢旧，终态不丢。 */
  maxBufferedEvents?: number
  /** 实例保留的 run 记录上限（默认 500）；超出按最旧终态淘汰。 */
  maxRetainedRuns?: number
}

/** answer 形状与交互类型不匹配（错类型 / 缺字段 / 非法值）则不送往真实交互服务。 */
export function isValidAnswer(type: RunInteractionRequest['type'], answer: unknown): boolean {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || Object.keys(answer).length !== 1) return false
  const kind = REQUIRED_ANSWER_KIND[type]
  const record = answer as Record<string, unknown>
  // 每种类型只认一种形状（不支持永久授权）。
  if (kind === 'decision') return record.decision === 'allow' || record.decision === 'deny'
  if (kind === 'approved') return typeof record.approved === 'boolean'
  if (!record.answers || typeof record.answers !== 'object' || Array.isArray(record.answers)) return false
  return Object.values(record.answers as Record<string, unknown>).every(value => typeof value === 'string')
}

/**
 * 创建运行服务（app.runs 的实现）。
 *
 * @param ports 宿主注入的端口；`execute` 是唯一必需项。
 */
export function createRunService(ports: AgentHostPorts, options: CreateRunServiceOptions = {}): AgentHostRunService {
  const createRunId = options.createRunId ?? (() => globalThis.crypto.randomUUID())
  const interactivity = ports.interactivity ?? 'unsupported'
  const interactionTimeoutMs = ports.interactionTimeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS
  const maxBufferedEvents = Math.max(2, options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS)
  const maxRetainedRuns = Math.max(1, options.maxRetainedRuns ?? DEFAULT_MAX_RETAINED_RUNS)

  /** requestId -> run（去重键：同一实例内唯一）。 */
  const runsByRequest = new Map<string, RunRecord>()
  /** runId -> run（对外 get）。 */
  const runsById = new Map<string, RunRecord>()
  /** 正在占用会话的 run（并发准入）。 */
  const activeBySession = new Map<string, RunRecord>()
  /** 在飞 run（shutdown 等收尾）。 */
  const inflight = new Set<RunRecord>()
  /** shutdown 后拒绝新工作。 */
  let closed = false
  let shutdownPromise: Promise<void> | undefined

  function notify(record: RunRecord): void {
    const waiters = record.waiters
    record.waiters = []
    for (const wake of waiters) wake()
  }

  function pushEvent(record: RunRecord, type: string, data?: unknown, requestId?: string): void {
    const event: RunEvent = {
      type,
      sessionId: record.sessionId,
      runId: record.runId,
      seq: record.nextSeq,
    }
    record.nextSeq += 1
    if (requestId !== undefined) event.requestId = requestId
    if (data !== undefined) event.data = data
    record.events.push(event)
    // 有界缓冲：超出丢最旧事件（seq 仍单调；终态与 result 不丢）。
    if (record.events.length > maxBufferedEvents) {
      record.events.splice(0, record.events.length - maxBufferedEvents)
    }
    notify(record)
  }

  /** 创建事件流的 AsyncIterable（每条 RunEvent，直到终态且缓冲耗尽）。 */
  function createEvents(record: RunRecord): AsyncIterable<RunEvent> {
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<RunEvent> {
        // 用已发出的最后一个 seq 定位，缓冲被丢旧/裁剪后仍能从正确位置继续。
        let lastSeq = 0
        while (true) {
          let delivered = false
          for (const event of record.events) {
            if (event.seq > lastSeq) {
              lastSeq = event.seq
              delivered = true
              yield event
            }
          }
          // 缓冲耗尽：终态则结束；否则等待新事件。
          if (record.settled) return
          if (delivered) continue
          await new Promise<void>((resolve) => { record.waiters.push(resolve) })
        }
      },
    }
  }

  /** 结束一条 run（唯一入口）：写终态、唤醒消费者、清理计时器、释放会话。 */
  function settle(record: RunRecord, result: RunResult): void {
    if (record.settled) return
    record.settled = true
    record.result = result
    record.settledAt = Date.now()
    // 终态后未答复的交互作废（迟到回应不能成功），每个待答的计时器都要清。
    for (const pending of record.interactions.values()) {
      pending.answered = true
      if (pending.timer) {
        clearTimeout(pending.timer)
        pending.timer = undefined
      }
    }
    record.resolveResult({ ...result })
    notify(record)
    if (activeBySession.get(record.sessionId) === record) activeBySession.delete(record.sessionId)
    inflight.delete(record)
    trimRetainedRuns()
  }

  /** 实例保留的 run 记录有界：超出上限按最旧终态淘汰（在飞永不淘汰）。 */
  function trimRetainedRuns(): void {
    if (runsById.size <= maxRetainedRuns) return
    const terminal = [...runsById.values()]
      .filter(record => record.settled)
      .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
    let overflow = runsById.size - maxRetainedRuns
    for (const record of terminal) {
      if (overflow <= 0) break
      runsById.delete(record.runId)
      if (runsByRequest.get(record.requestId) === record) runsByRequest.delete(record.requestId)
      overflow -= 1
    }
  }

  /** 交互无人值守 / 超时：以需交互原因停止本轮（不悬挂、不自动批准）。 */
  function failInteraction(record: RunRecord, interaction: PendingInteraction): void {
    const reason = `INTERACTION_REQUIRED: ${interactionReason(interaction.type)}`
    // 记住「需交互」这个真实原因（pendingStopReason）：与执行器完成竞争时仍保留。
    void stopRun(record, reason, { requireInteraction: true })
  }

  /**
   * 发起停止并等待真实停止；幂等，精确到 runId（只停本 run）。
   *
   * @param meta.requireInteraction 交互无人处理导致的停止：终态 error 带稳定原因。
   */
  function stopRun(record: RunRecord, reason: string, meta: { requireInteraction?: boolean } = {}): Promise<void> {
    if (record.settled) return Promise.resolve()
    if (record.stopPromise) return record.stopPromise
    record.stopRequested = true
    record.abort.abort(reason)
    if (meta.requireInteraction) record.pendingStopReason ??= reason
    record.stopPromise = (async () => {
      let stopError: unknown
      try {
        await ports.stop(record.runId)
      } catch (error) {
        stopError = error
        ports.onCleanupFailure?.(record.runId, error)
      }
      // 停止失败（端口抛错）不可伪报已 stopped：
      // 只有 stop 真的 resolve 才算停住了；否则用 failed 如实上报。
      if (record.settled) return
      const result: RunResult = {
        sessionId: record.sessionId,
        runId: record.runId,
        status: stopError ? 'failed' : 'stopped',
        text: record.lastAssistantText,
      }
      if (record.pendingStopReason) result.error = record.pendingStopReason
      if (stopError) result.error = `${result.error ? `${result.error}\n` : ''}停止失败：${String(stopError)}`
      pushEvent(record, stopError ? 'run_stop_failed' : 'run_stopped', { reason })
      settle(record, result)
    })()
    return record.stopPromise
  }

  /** respond：答复一条交互请求（只成功一次；未知 / 错轮 / 错形状 / 重复返回 false）。 */
  async function respondRun(record: RunRecord, requestId: string, answer: RunAnswer): Promise<boolean> {
    if (record.settled || record.stopRequested) return false
    const pending = record.interactions.get(requestId)
    if (!pending || pending.answered) return false
    // 错形状不触碰真实交互服务，也不改计时器状态。
    if (!isValidAnswer(pending.type, answer)) return false
    pending.answered = true
    let accepted: boolean
    try {
      accepted = await ports.respond(record.runId, pending.requestId, answer)
    } catch {
      accepted = false
    }
    if (!accepted) {
      // 端口拒绝 / 抛错：恢复未答复态，计时器保留（不能因此无限等待）。
      pending.answered = false
      return false
    }
    // 成功才清理计时器；终态后不再投影任何事件。
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    // 只投影已答事实和真实待答 requestId，不把用户回答正文投影出去。
    if (!record.settled) pushEvent(record, `${pending.type}_resolved`, { requestId: pending.requestId }, pending.requestId)
    return true
  }

  /** 派发一次交互请求：登记、投影事件、处理无人值守 / 超时（每个待答独立计时）。 */
  function dispatchInteraction(record: RunRecord, request: RunInteractionRequest): void {
    if (record.settled || record.stopRequested || record.interactions.has(request.requestId)) return
    // 用真实的待答 requestId 登记与投影（不是调用方的 requestId）。
    const pending: PendingInteraction = { type: request.type, requestId: request.requestId, answered: false }
    record.interactions.set(pending.requestId, pending)
    pushEvent(record, request.type, request.data, request.requestId)
    if (interactivity === 'unsupported') {
      // 无处理方：立即拒绝（权限）或明确停止（问答 / 计划），不悬挂、不自动批准。
      failInteraction(record, pending)
      return
    }
    pending.timer = setTimeout(() => {
      if (pending.answered || record.settled) return
      failInteraction(record, pending)
    }, interactionTimeoutMs)
  }

  function cloneResult(result: RunResult): RunResult {
    return { ...result }
  }

  /** 构建对外的 AgentHostRun 句柄。 */
  function toHandle(record: RunRecord): AgentHostRun {
    return {
      runId: record.runId,
      sessionId: record.sessionId,
      events: createEvents(record),
      respond: (requestId, answer) => respondRun(record, requestId, answer),
      cancel: () => stopRun(record, 'stopped_by_user'),
      result: async () => cloneResult(await record.resultPromise),
    }
  }

  function createRecord(runId: string, input: StartRunInput): RunRecord {
    let resolveResult!: (value: RunResult) => void
    const resultPromise = new Promise<RunResult>((resolve) => { resolveResult = resolve })
    return {
      runId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      prompt: input.prompt,
      ...(input.blocks && { blocks: structuredClone(input.blocks), blockKey: fingerprint(input.blocks) }),
      events: [],
      nextSeq: 1,
      waiters: [],
      settled: false,
      resolveResult,
      resultPromise,
      stopRequested: false,
      admitted: false,
      interactions: new Map(),
      lastAssistantText: '',
      abort: new AbortController(),
    }
  }

  function buildResult(record: RunRecord, outcome: AgentRunOutcome): RunResult {
    // 已请求取消后到达的 completed 视作 stopped（取消优先，终态只写一次）。
    const status: RunStatus = record.stopRequested && outcome.status === 'completed' ? 'stopped' : outcome.status
    const result: RunResult = {
      sessionId: record.sessionId,
      runId: record.runId,
      status,
      text: record.lastAssistantText,
    }
    if (status === 'failed' && outcome.status === 'failed') result.error = outcome.error
    // 交互需交互 / 取消导致的停止：保留真实原因（即使执行器恰好完成）。
    if (record.pendingStopReason && result.error === undefined) result.error = record.pendingStopReason
    return result
  }

  /** 驱动一条 run 的完整生命周期（准备 → 执行 → 终态）。 */
  async function drive(record: RunRecord): Promise<void> {
    // execute 必须拿到本轮真实 runId（事件、终态、admitCoreRun 都用它）。
    const input: RunExecuteInput = {
      sessionId: record.sessionId,
      prompt: record.prompt,
      ...(record.blocks && { blocks: record.blocks }),
      requestId: record.requestId,
      runId: record.runId,
    }
    // 去重只保留内容指纹，避免已结束的记录累积图片数据。
    delete record.blocks
    let outcome: AgentRunOutcome
    let reportedError: string | undefined
    try {
      // 先同步占用会话，再等待图文指纹；等待期间取消或关闭时不再准备、执行。
      if (record.blockKey) await record.blockKey
      if (ports.prepare && !record.stopRequested) await ports.prepare(input, record.abort.signal)
      if (record.stopRequested) {
        outcome = { status: 'stopped' }
      } else {
        const callbacks: RunExecuteCallbacks = {
          onMessage(message) {
            if (record.settled) return
            const text = turnMessageText(message, 'assistant')
            if (text !== undefined) record.lastAssistantText = text
            pushEvent(record, 'message', message, record.requestId)
          },
          onInteraction(request) {
            if (record.settled || !isInteractionType(request.type)) return
            dispatchInteraction(record, request)
          },
          onInteractionResolved(requestId) {
            const pending = record.interactions.get(requestId)
            if (!pending || pending.answered || record.settled) return
            pending.answered = true
            clearTimeout(pending.timer)
            pushEvent(record, 'interaction_resolved_elsewhere', { requestId }, requestId)
          },
          onError(error) {
            if (record.settled) return
            reportedError ??= error
          },
          onAdmitted() {
            // 适配器取得真实准入后才推 run_started（不虚报）；只生效一次。
            if (record.settled || record.admitted) return
            record.admitted = true
            pushEvent(record, 'run_started', undefined, record.requestId)
          },
        }
        outcome = await ports.execute(input, callbacks)
        if (reportedError !== undefined && outcome.status !== 'failed') {
          outcome = { status: 'failed', error: reportedError }
        }
      }
    } catch (error) {
      // 准备 / 执行抛错：落到 failed 终态并带 error（准备失败与执行失败都如实上报）。
      outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) }
    }
    // 已被 stop / cancel 结算：不再写入第二个终态。
    if (record.settled) return
    // 若正在停止（交互需交互 / 取消）且 stop 尚未落定：交给 stopRun 定终态，不抢先写完成。
    if (record.stopRequested && record.stopPromise) {
      await record.stopPromise
      return
    }
    const result = buildResult(record, outcome)
    pushEvent(record, 'run_finished', { status: result.status }, record.requestId)
    settle(record, result)
  }

  /** 启动一条 run：去重 ⇒ validateStart ⇒ 会话存在 ⇒ 并发 ⇒ 注册 ⇒（后台）执行。 */
  async function start(input: StartRunInput): Promise<AgentHostRun> {
    if (closed) throw new AgentHostRunStartError('service_closed', '运行服务已关闭，不接受新工作')
    // 纯图片允许空文本。
    if (!input.sessionId?.trim() || !input.requestId?.trim()) {
      throw new AgentHostRunStartError('admission_denied', 'sessionId 与 requestId 必填')
    }
    if (input.blocks) {
      if (!ports.supportsImages || !input.blocks.some(b => b.type === 'image' && b.data && b.mimeType)
        || input.blocks.filter(b => b.type === 'text').map(b => b.text).join('') !== input.prompt) {
        throw new AgentHostRunStartError('admission_denied', '宿主不支持图片或图文输入无效')
      }
    } else if (!input.prompt?.trim()) {
      throw new AgentHostRunStartError('admission_denied', 'prompt 不得为空')
    }

    // 去重：同 requestId 已存在 => 内容一致复用，内容不符拒绝。
    const existing = runsByRequest.get(input.requestId)
    if (existing) {
      if (existing.sessionId !== input.sessionId || existing.prompt !== input.prompt
        || Boolean(existing.blockKey) !== Boolean(input.blocks)
        || (input.blocks && await fingerprint(input.blocks) !== await existing.blockKey)) {
        throw new AgentHostRunStartError('duplicate_conflict', `requestId ${input.requestId} 已被不同请求占用`)
      }
      return toHandle(existing)
    }

    const prior = ports.restoreResult?.(input)
    if (prior) {
      // 历史结果未记录图片身份，不可把纯文本终态当作图片请求成功，也不能重新执行。
      if (input.blocks) throw new AgentHostRunStartError('duplicate_conflict', '历史请求无法验证图文输入')
      if (prior.sessionId !== input.sessionId) throw new AgentHostRunStartError('duplicate_conflict', '原会话不匹配')
      const restored = createRecord(prior.runId, input)
      pushEvent(restored, 'run_finished', { status: prior.status }, input.requestId)
      settle(restored, prior)
      return toHandle(restored)
    }

    // 宿主校验（历史触发 ID 等）：去重之后、建 record 之前；抛错原样透传。
    ports.validateStart?.(input)

    // 会话存在性（端口提供时校验）。
    if (ports.sessions && !ports.sessions.get(input.sessionId)) {
      throw new AgentHostRunStartError('session_missing', `会话不存在：${input.sessionId}`)
    }

    // 并发：同一会话已有在飞 run => 明确拒绝第二个，不排队。
    const active = activeBySession.get(input.sessionId)
    if (active && !active.settled) {
      throw new AgentHostRunStartError('session_busy', `会话 ${input.sessionId} 已有运行中的请求`)
    }

    const record = createRecord(createRunId(), input)
    // 注册（去重键 + 会话占位 + 事件接收）在任何 await 之前：
    // 先注册接收再启动，首帧不丢。
    runsByRequest.set(input.requestId, record)
    runsById.set(record.runId, record)
    activeBySession.set(input.sessionId, record)
    inflight.add(record)
    // 不虚报：start 仅推 run_queued（可拿句柄取消）；真实准入后由 onAdmitted 推 run_started。
    pushEvent(record, 'run_queued', undefined, input.requestId)

    // 执行在后台推进；调用方拿句柄即可订阅事件或 result()。
    void drive(record).catch(() => undefined)
    return toHandle(record)
  }

  return {
    start,
    get: (runId) => {
      const record = runsById.get(runId)
      return record ? toHandle(record) : undefined
    },
    shutdown: () => {
      if (shutdownPromise) return shutdownPromise
      closed = true
      shutdownPromise = (async () => {
        const pending = [...inflight]
        await Promise.allSettled(pending.map(record => stopRun(record, 'service_shutdown')))
      })()
      return shutdownPromise
    },
  }
}
