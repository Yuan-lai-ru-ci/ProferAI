import type { AgentSessionMeta } from '../types/agent'
import { isAgentRuntime, type AgentRuntime } from '../types/agent-provider'
import { isChannelEnabledForRuntime, type Channel } from '../types/channel'

export type AgentHistoryIdentity = AgentRuntime | 'unknown' | 'conflict'

/** 只读分类，不改原记录。第二参数必须由宿主验证受管原生文件的归属后提供。 */
export function classifyAgentHistory(runtime: unknown, verifiedNativeRuntime?: AgentRuntime): AgentHistoryIdentity {
  if (runtime === undefined) return verifiedNativeRuntime ?? 'unknown'
  if (!isAgentRuntime(runtime)) return 'unknown'
  return verifiedNativeRuntime && verifiedNativeRuntime !== runtime ? 'conflict' : runtime
}

const READ_ONLY_HISTORY = '此历史会话仅可查看或导出。请新建 Pi 会话继续。'

/** 在取得执行权之前拒绝；不是 run 的错误终态。 */
export class AgentExecutionRejectedError extends Error {
  readonly code = 'AGENT_EXECUTION_REJECTED'

  constructor(message: string) {
    super(message)
    this.name = 'AgentExecutionRejectedError'
  }
}

/** 仅新建或无会话请求可省略 history。不要先对外部输入套用默认值。 */
export function assertPiExecution(requested: unknown, history?: AgentHistoryIdentity): 'pi' {
  if (history !== undefined && history !== 'pi') {
    throw new AgentExecutionRejectedError(READ_ONLY_HISTORY)
  }
  if (requested !== undefined && requested !== 'pi') {
    throw new AgentExecutionRejectedError('不支持指定的执行引擎，请使用 Pi 或新建 Pi 会话。')
  }
  return 'pi'
}

/** 请求未取得运行权，service 必须拒绝调用，不能向已有 owner 广播假终态。 */
export class AgentSessionRuntimeMismatchError extends Error {
  readonly code = 'AGENT_SESSION_RUNTIME_MISMATCH'
  constructor(expected: AgentRuntime, received: AgentRuntime) {
    super(`AGENT_SESSION_RUNTIME_MISMATCH: 会话固定使用 ${expected}，请求使用 ${received}；请新建对应内核的会话`)
    this.name = 'AgentSessionRuntimeMismatchError'
  }
}

/** 新会话首次运行前可选内核；旧正式会话缺省锁定，不迁移原生恢复资产。 */
export function canSelectAgentSessionRuntime(session: Partial<AgentSessionMeta> | undefined): boolean {
  if (!session || session.agentRuntimeLocked === true) return false
  if (session.agentRuntimeLocked !== false && session.draft !== true) return false
  return !(
    session.sdkSessionId || session.piSessionFile
    || Object.keys(session.piEntryBindings ?? {}).length
    || Object.keys(session.piFileCheckpoints ?? {}).length
    || session.forkSourceSdkSessionId || session.forkSourceDir || session.resumeAtMessageUuid
    || session.parentSessionId || session.explorationParentSessionId || session.sourceAutomationId
  )
}

/**
 * 同一 session 已有 run 持有执行权；本次请求未取得运行权。
 *
 * 它与 `AgentSessionRuntimeMismatchError` 同属「请求被拒绝」而不是 owner run 的
 * 流式错误或终态：调用方不得向该 session 广播 run_error / run_complete，也不得落盘。
 *
 * 定义在 shared（而非某个宿主）是因为新旧两条执行链都要抛它、宿主入口都要按
 * `instanceof` 识别它；字符串比较不能作为拒绝判据。
 */
export class AgentRunAlreadyActiveError extends Error {
  readonly code = 'AGENT_RUN_ALREADY_ACTIVE'

  constructor(readonly stopping: boolean) {
    super(`AGENT_RUN_ALREADY_ACTIVE: ${stopping ? 'Agent 正在停止，请稍候再试' : '上一条消息仍在处理中，请稍候再试'}`)
    this.name = 'AgentRunAlreadyActiveError'
  }
}

export const AGENT_SESSION_RUNTIME_LOCKED_MESSAGE = '此会话的 Agent 内核已固定；如需使用另一内核，请新建会话。'

/**
 * 旧会话与旧渠道有不同恢复方式。渠道缺失或停用由宿主预检负责。
 *
 * Pi 是唯一执行内核：渠道配置并启用即同时用于 Chat 与 Agent，不存在额外的
 * Agent 资格开关，因此 Pi 会话不再在这里因渠道勾选被拒绝。
 */
export function resolveAgentRuntimeChannelConflict(input: {
  /** 会话固定的内核。 */
  sessionRuntime: AgentRuntime
  /** 已解析到的渠道；`undefined` 表示渠道 id 查不到（已删除的渠道）。 */
  channel: Pick<Channel, 'enabled' | 'name'> | undefined
  /** 是否真的指定了渠道；未指定（如纯标题生成）时不参与判定。 */
  channelId?: string | undefined
}): string | null {
  if (input.sessionRuntime !== 'pi') return READ_ONLY_HISTORY
  return null
}

/** 用户可见的内核名称；不要在这里暴露内部标识。 */
export function runtimeDisplayName(runtime: AgentRuntime): string {
  return runtime === 'pi' ? 'Pi' : 'Claude'
}
