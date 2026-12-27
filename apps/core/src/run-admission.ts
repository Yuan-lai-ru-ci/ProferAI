import { turnMessageText } from '@profer/agent-host'
import { messageTurnId } from '@profer/agent-runtime'
import type { AgentSessionMeta } from '@profer/shared'
import type { CoreMessageOptions } from './message-input'
import type { AgentRuntimeCallbacks, AgentRuntimeQuery, AgentRuntimeRunHandle } from '@profer/agent-runtime'
import type { CoreAgentRuntime } from './runtime'

/**
 * Core 运行准入的共同步骤（B4）。
 *
 * `coordinator.run()` 在内部同步取得执行权（claim）后才返回句柄；只有句柄归属本次请求自己的
 * token，才说明这一轮真的启动了。这段「取执行权 → 等准备/开始/终态信号」的逻辑原先在
 * Core 的 HTTP 入口（server.ts）和 WS 入口（gateway.ts）各写一份，现在抽到一处；
 * 协议鉴权、配对身份处理、工作区绑定、Goal、历史来源、状态码与命令确认仍留在入口层。
 *
 * 语义约定：
 * 1. **拒绝 ≠ 终态**。准入被拒（同一会话已有活跃运行、历史来源只读等）时没有任何 run：
 *    不落盘、不发事件、不产生 failed 伪终态、不释放别人的执行权。这类结果由 `admitted` reject
 *    表达，入口按原协议回 409 / `ok:false`。
 * 2. `admitted` 只在「本轮真的被受理」时 resolve：provider 已开始（`onRunStarted`），
 *    或 run 已给出非失败终态（completed / stopped）。准备失败与执行失败都会 reject。
 *    resolve 之后的终态只由 `handle.promise` 表达，不再影响 `admitted`。
 * 3. 本函数内部不 await，返回的就是句柄本身；内部 promise 都已挂上拒绝处理，
 *    调用方不等待也不会出现 unhandled rejection。
 */

/** 准入被拒绝（不是终态）：可按 `instanceof` 识别，message 保留 coordinator 的原文。 */
export class CoreRunAdmissionRejectedError extends Error {
  constructor(readonly sessionId: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CoreRunAdmissionRejectedError'
  }
}

/**
 * 取执行权并等待本轮是否被受理。
 *
 * @param runtime   Core 运行时（只用 `assertAcceptingRuns` 与 `coordinator`）
 * @param query     入口已解析好的查询（initiator / context / ownershipToken / runId 由入口定）
 * @param callbacks 宿主回调；本函数补齐准入所需观察者，其余（onEvent/onError/onMessage…）透传
 * @returns `handle` 是 coordinator 句柄；`admitted` 受理时 resolve，被拒或准备/执行失败时 reject
 */
export function admitCoreRun(
  runtime: CoreAgentRuntime,
  query: AgentRuntimeQuery,
  callbacks: AgentRuntimeCallbacks = { onEvent() {} },
): { handle: AgentRuntimeRunHandle; admitted: Promise<void> } {
  // 关闭中不再接受新运行，与入口层原有的 `assertAcceptingRuns()` 同口径（同步抛出，不产生 run）。
  runtime.assertAcceptingRuns()

  let settle!: (failure?: string) => void
  let settled = false
  // 只会 resolve 的信号：无人等待时也不会产生 unhandled rejection。
  const signal = new Promise<string | undefined>((resolve) => {
    settle = (failure) => {
      if (settled) return
      settled = true
      resolve(failure)
    }
  })

  const handle = runtime.coordinator.run(query, {
    ...callbacks,
    onEvent: callbacks.onEvent ?? (() => {}),
    onError: callbacks.onError ?? (() => {}),
    onRunStarted(input) { settle(); return callbacks.onRunStarted?.(input) },
    onPreparationFailure(failure) { settle(failure.message); return callbacks.onPreparationFailure?.(failure) },
    onComplete(outcome) {
      settle(outcome.status === 'failed' ? outcome.error : undefined)
      // 终态观察者的异常不能撤销已确定的 outcome（沿用 coordinator 的既有约定）。
      return Promise.resolve(callbacks.onComplete?.(outcome)).catch(() => undefined)
    },
  })

  // 句柄落定（被拒或终态）也算一次「未受理」：拒绝时没有 run，终态里的 failed 才是真失败。
  void handle.promise.then(
    outcome => settle(outcome.status === 'failed' ? outcome.error : undefined),
    error => settle(error instanceof Error ? error.message : String(error)),
  )

  // 未归属本轮的请求走同一条链路：句柄先落定为具名拒绝错误，再映射到 `admitted` 的 reject。
  const admitted = signal.then((failure) => {
    if (failure !== undefined) throw new CoreRunAdmissionRejectedError(query.sessionId, failure)
  })
  admitted.catch(() => undefined)

  return { handle, admitted }
}

interface MessageReceipt { accepted: true; sessionId: string; runId?: string; deduplicated?: boolean }
export class MessageConflict extends Error {}

// 仅合并进入 coordinator 前的并发请求。运行身份、完成状态及跨进程恢复仍以已有账本为准。
const admitting = new WeakMap<CoreAgentRuntime, Map<string, { prompt: string; receipt: Promise<MessageReceipt> }>>()
export async function submitCoreMessage(runtime: CoreAgentRuntime, session: AgentSessionMeta, prompt: string,
  input: CoreMessageOptions, initiator: AgentRuntimeQuery['initiator']): Promise<MessageReceipt> {
  runtime.assertAcceptingRuns()
  const sessionId = session.id
  const key = input.uuid ? messageTurnId(sessionId, input.uuid) : undefined
  const triggerId = key && (!input.context || input.context.trigger.id === key) ? key : undefined
  const inFlight = admitting.get(runtime) ?? new Map<string, { prompt: string; receipt: Promise<MessageReceipt> }>()
  const conflict = () => new MessageConflict('同一消息标识已用于不同的输入，请检查原会话')
  if (triggerId) {
    const pending = inFlight.get(triggerId)
    if (pending) {
      if (pending.prompt !== prompt) throw conflict()
      return { ...await pending.receipt, deduplicated: true }
    }
    const previous = runtime.listRuns().find(run => run.triggerId === triggerId)
    if (previous) {
      if (previous.sessionRef !== sessionId) throw conflict()
      const original = runtime.sessions.readMessages(sessionId).find(row => row.type === 'user' && row.uuid === input.uuid)
      if (original && turnMessageText(original, 'user') !== (input.rawUserMessage ?? prompt)) throw conflict()
      return { accepted: true, sessionId, runId: previous.id, deduplicated: true }
    }
  }
  async function submit(): Promise<MessageReceipt> {
    if (initiator === 'user' || initiator === 'external') await runtime.goals.prepareUserTurn(sessionId)
    runtime.assertAcceptingRuns()
    const current = runtime.sessions.getMeta(sessionId)
    if (!current || runtime.deletions.isWriteBlocked(sessionId)) throw new MessageConflict('会话不存在或正在删除')
    const ownershipToken = Symbol('core-message')
    const runId = triggerId ? crypto.randomUUID() : undefined
    const { handle, admitted } = admitCoreRun(runtime, { ...runtime.createQuery(current, prompt, input), initiator, ownershipToken, runId })
    if (runtime.coordinator.ownership.getOwner(sessionId)?.token !== ownershipToken) {
      const failure = await handle.promise.then(() => undefined, (error: unknown) => error)
      throw new MessageConflict(failure instanceof Error ? failure.message : '运行未能启动')
    }
    await admitted
    return { accepted: true, sessionId, ...(runId ? { runId } : {}) }
  }
  if (!triggerId) return submit()
  const receipt = submit()
  admitting.set(runtime, inFlight)
  inFlight.set(triggerId, { prompt, receipt })
  try { return await receipt } finally { inFlight.delete(triggerId) }
}
