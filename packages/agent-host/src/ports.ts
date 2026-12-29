/**
 * 可编程入口的运行服务契约（A2 · @profer/agent-host）
 *
 * 设计边界（计划书 §3「模块边界」）：
 * - 本包只做「同一实例内的一条 run 服务」：去重、准入、事件缓冲、交互超时、取消与终态投影。
 * - 真实 runtime 操作（准备查询、执行、停止、答复、会话查询）全部通过宿主注入的端口完成。
 * - 不反向依赖 apps/*、Electron 或任何网络服务器；不复制 Coordinator / Pi 执行链。
 * - 唯一依赖方向：本包 → @profer/agent-runtime / @profer/shared（类型与持久化契约）。
 *
 * 使用方式（A3 / apps/core/src/programmatic-host.ts）：
 *
 *   const service = createRunService({
 *     sessions: { get: id => ..., },          // 只读会话元数据（用于校验与快照）
 *     validateStart: input => ...,            // 去重后、建 record 前：历史触发 ID 等宿主校验，抛错即拒绝
 *     prepare: async (input, signal) => ...,  // 准备本轮查询（真实 runtime 装配），失败即 failed
 *     execute: async (input, callbacks) => ..,// input.runId 是本轮真实 runId；回调推送消息与交互请求
 *     stop: async runId => ....,              // 精确到 runId 的停止（等待真实资源退出）
 *     respond: async (runId, requestId, answer) => ...., // 把答复交给真实交互服务
 *     interactivity: 'supported' | 'unsupported',        // 调用方是否声明可交互
 *     interactionTimeoutMs: 60_000,
 *   })
 *   const run = await service.start({ sessionId, prompt, requestId })
 *
 * 事件时机（不虚报）：`start` 成功只推 `run_queued`；真实适配器在取得准入
 * （`admitCoreRun` 成功）后调 `callbacks.onAdmitted()` 才推 `run_started`。
 *
 * 端口实现对「真实 runtime 操作」负责；本服务从不自行启动 Pi、不写磁盘、不解析凭据。
 */

import type { AgentRunOutcome } from '@profer/agent-runtime'

/** run.events 的公共形状（计划书 §3 公共外形）。 */
export interface RunEvent {
  /** 事件类型；交互类型为 permission_request / ask_user_request / exit_plan_mode_request。 */
  type: string
  sessionId: string
  runId: string
  /** 本 run 内单调递增序号；从 1 起。 */
  seq: number
  /**
   * 事件关联 ID：一般事件是调用请求标识（runs.start 的 requestId）；
   * 交互请求 / 答复事件是真实的待答 requestId（即 run.respond 要用的那个）。省略则无。
   */
  requestId?: string
  data?: unknown
}

/** 交互回应（不支持永久授权；answer 形状由交互类型决定）。 */
export type RunAnswer =
  | { decision: 'allow' | 'deny' }
  | { answers: Record<string, string> }
  | { approved: boolean }

/** 每种交互类型只接受一种 answer 形状：错误的形状不会送到真实交互服务。 */
export const REQUIRED_ANSWER_KIND: Readonly<Record<RunInteractionRequest['type'], 'decision' | 'answers' | 'approved'>> = {
  permission_request: 'decision',
  ask_user_request: 'answers',
  exit_plan_mode_request: 'approved',
}

/** 终态（沿用 completed / failed / stopped）。 */
export type RunStatus = 'completed' | 'failed' | 'stopped'

export interface RunResult {
  sessionId: string
  runId: string
  status: RunStatus
  /** 从本轮最终 assistant 正文生成；没有正文时为空字符串。 */
  text: string
  error?: string
}

/** 一次运行的公共句柄（app.runs.start 的返回值）。 */
export interface AgentHostRun {
  readonly runId: string
  readonly sessionId: string
  /** 事件流；每条 {type,sessionId,runId,seq,requestId?,data?}。 */
  readonly events: AsyncIterable<RunEvent>
  /** 答复一条交互请求；未知/错轮/重复返回 false。 */
  respond(requestId: string, answer: RunAnswer): Promise<boolean>
  /** 仅提供给能直接控制本轮 Pi 队列的交互终端；不在 RPC/ACP 中暴露。 */
  inputQueue?: {
    send(text: string, mode: 'steer' | 'followUp'): Promise<void>
    take(): string[]
    counts(): { steering: number; followUp: number }
  }
  /** 请求取消并等待真实停止；幂等。 */
  cancel(): Promise<void>
  /** 终态结果；不消费 events 也能取到。 */
  result(): Promise<RunResult>
}

export type RunInputBlock = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }

export interface StartRunInput {
  sessionId: string
  prompt: string
  /** 仅图文输入提供。prompt 保留文本投影；顺序以 blocks 为准。 */
  blocks?: readonly RunInputBlock[]
  /** 调用请求标识（去重键）。来源由受信宿主生成。 */
  requestId: string
}

/** start 的稳定拒绝原因：同一实例内不重复执行，不暗中排队。 */
export type RunStartRejection =
  | 'duplicate_conflict'
  | 'session_busy'
  | 'admission_denied'
  | 'session_missing'
  | 'service_closed'

/** validateStart 抛错时的稳定拒绝原因。 */
export type RunStartValidationRejection =
  | 'invalid_input'
  | 'request_replayed'

/** 宿主 validateStart 拒绝本轮时抛的错误（带稳定 code，供上游映射）。 */
export class AgentHostStartRejectedError extends Error {
  constructor(readonly code: RunStartValidationRejection, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AgentHostStartRejectedError'
  }
}

export interface RunStartError {
  code: RunStartRejection
  message: string
}

/** 宿主注入的准备阶段输出（真实 runtime 装配结果）。 */
export interface RunPrepared {
  /** 准备阶段可补充的元数据；本服务不解释其内部字段。 */
  [key: string]: unknown
}

/** execute 的输入：在公共入参上附上本轮真实 runId（事件、终态、`admitCoreRun` 都用它）。 */
export interface RunExecuteInput extends StartRunInput {
  runId: string
}

/** 执行阶段回调：由宿主适配到 AgentRuntimeCallbacks / 事件总线。 */
export interface RunExecuteCallbacks {
  /** 推送一条 sdk 消息（写入终态文本的来源）。 */
  onMessage?(message: unknown): void
  /** 推送一次交互请求（permission_request / ask_user_request / exit_plan_mode_request）。 */
  onInteraction?(request: RunInteractionRequest): void
  /** 同一待答请求已在另一个获授权的界面完成。 */
  onInteractionResolved?(requestId: string): void
  /** 执行器可直接报告准备/执行阶段失败。 */
  onError?(error: string): void
  /**
   * 真实适配器在取得运行准入（`admitCoreRun` 成功）后必须调用一次，
   * 本服务才推 `run_started`。未调用则不推（`start` 只推 `run_queued`，不虚报）。
   * 重复调用只生效一次。
   */
  onAdmitted?(): void
}

/** 交互请求的最小投影：只带走本服务需要的字段。 */
export interface RunInteractionRequest {
  type: 'permission_request' | 'ask_user_request' | 'exit_plan_mode_request'
  requestId: string
  /** 供事件 data 透传的原始请求内容（可选）。 */
  data?: unknown
}

/** 宿主注入的端口集合。真实 runtime 操作全部由实现负责。 */
export interface AgentHostPorts {
  /** 只读会话查询；返回 undefined 表示会话不存在（可选，缺省时不校验）。 */
  sessions?: {
    get(sessionId: string): { id: string } | undefined
  }
  /** 只有支持有序图文的执行器才能接收图片，其他调用方保留纯文字行为。 */
  supportsImages?: boolean
  /**
   * 去重之后、建 record 之前调用：宿主校验本轮是否允许启动。
   * 典型用途：检查历史触发 ID（重放）、准入前的业务校验。
   * 抛错则拒绝本轮（`AgentHostStartRejectedError` 会原样透传，其它错误也透传）。
   */
  validateStart?(input: StartRunInput): void
  /** 按持久化轮次找回旧终态，命中时绝不重新执行。 */
  restoreResult?(input: StartRunInput): RunResult | undefined
  /** 准备本轮查询（真实 runtime 装配）。抛错 => 该 run 以 failed 终态结束（准备失败）。 */
  prepare?(input: RunExecuteInput, signal: AbortSignal): Promise<RunPrepared | void>
  /** 真实执行；调用方在此驱动 provider 并把消息/交互请求回推。`input.runId` 是本轮真实 runId。 */
  execute(input: RunExecuteInput, callbacks: RunExecuteCallbacks): Promise<AgentRunOutcome>
  /** 精确到 runId 的停止：等待真实资源退出。 */
  stop(runId: string): Promise<void>
  /** 把答复交给真实交互服务；返回是否被接受。 */
  respond(runId: string, requestId: string, answer: RunAnswer): Promise<boolean> | boolean
  /** 调用方是否声明支持交互（默认 'unsupported' → 无处理方时直接拒绝需审批的工具）。 */
  interactivity?: 'supported' | 'unsupported'
  /** 交互等待上限（毫秒）；超时不自动批准，明确以需交互原因停止本轮。 */
  interactionTimeoutMs?: number
  /** 清理阶段失败的可选报告（清理失败与执行失败分开报告）。 */
  onCleanupFailure?(runId: string, error: unknown): void
}

/** createRunService 返回的服务面：app.runs 的实现。 */
export interface AgentHostRunService {
  start(input: StartRunInput): Promise<AgentHostRun>
  get(runId: string): AgentHostRun | undefined
  /** 停止接受新工作并等待在飞 run 收尾；重复调用共享同一等待结果。 */
  shutdown(): Promise<void>
}
