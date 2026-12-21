import { spyOn } from 'bun:test'
import { PiAgentAdapter, type PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'

/**
 * T2/3/4 测试夹具：在 Pi 真实装配路径上捕获 Core 交给 provider 的最终查询参数。
 *
 * 只替换 `PiAgentAdapter.prototype.query` 一个入口（不替换 SDK、进程或任意其它实现）：
 * Core 的 `runtime.ts`、`configured-session`、`AgentRuntimeCoordinator`、权限与凭证端口、
 * `createAgentRuntimeProviderAdapter('pi', ...)` 仍是真实装配；被替换的只有最终的网络调用。
 * 返回值是确定性的 SDKMessage `result`，不发起任何模型请求。
 */

export interface PiQueryCapture {
  /** 每次 provider 调用收到的最终参数（已过 Core 的 providerQueryPreparation）。 */
  readonly calls: PiAgentQueryOptions[]
  /** 每次 provider 被调用时的回调（可在测试中途替换，如阻塞当前轮）。 */
  onCall?: (input: PiAgentQueryOptions, index: number) => void | Promise<void> | AsyncIterable<SDKMessage>
  /** 结束捕获并还原原型；可重复调用。 */
  restore(): void
}

export interface CapturePiQueriesOptions {
  /**
   * 每次 provider 被调用时的回调（在 yield 前同步执行），用于在同一轮里注入消息或读数。
   * 抛错会让该次 query 以错误结束，用于覆盖「provider 调用失败」路径。
   */
  onCall?: (input: PiAgentQueryOptions, index: number) => void | AsyncIterable<SDKMessage>
  /** 覆盖最终 result 的构造，默认 completed 成功结果。 */
  result?: (input: PiAgentQueryOptions) => SDKMessage
  /**
   * 条件透传：true 时该次调用不截断，交给真实 PiAgentAdapter.query（真实 Pi SDK 与脚本化传输）。
   * 用于同一测试里既验证真实 Pi 回环，又对另一次调用做装配参数捕获。
   */
  passthrough?: (input: PiAgentQueryOptions, index: number) => boolean
}

const successResult = (input: PiAgentQueryOptions): SDKMessage => ({
  type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(),
  usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0,
} as SDKMessage)

/**
 * 在 Pi 真实装配上捕获 Core 的最终查询参数。
 * 必须在 finally 中调用 `restore()`；`calls` 按调用顺序累积，可跨多个 runtime 实例复用。
 */
export function capturePiQueries(options: CapturePiQueriesOptions = {}): PiQueryCapture {
  const calls: PiAgentQueryOptions[] = []
  const capture: PiQueryCapture = {
    calls,
    onCall: options.onCall,
    restore: () => query.mockRestore(),
  }
  const original = PiAgentAdapter.prototype.query
  const query = spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(async function* (this: PiAgentAdapter, input: PiAgentQueryOptions) {
    calls.push(input)
    const index = calls.length - 1
    if (options.passthrough?.(input, index)) { yield* original.call(this, input); return }
    const extra = await capture.onCall?.(input, index)
    if (extra && typeof (extra as AsyncIterable<SDKMessage>)[Symbol.asyncIterator] === 'function') yield* extra as AsyncIterable<SDKMessage>
    yield (options.result ?? successResult)(input)
  })
  return capture
}

/** 构造一条 assistant 消息（供读数/上下文窗口测试使用）。 */
export function piAssistantMessage(input: PiAgentQueryOptions, usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }): SDKMessage {
  return {
    type: 'assistant', session_id: input.sessionId, uuid: crypto.randomUUID(),
    message: { role: 'assistant', model: input.model, content: [], usage: {
      input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0, cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    } },
  } as unknown as SDKMessage
}

/**
 * 在真实 Core runtime 上导入一条「存量明确 Claude」历史会话。
 *
 * 单引擎后 `runtime.sessions.create({ runtime: 'claude' })` 已被入口拒绝；历史仍可按原始
 * 协议保真导入（`importCoreTranscript` 是正式入口），用于验证执行入口对旧历史的拒绝、
 * 不改绑、不产生 provider 调用。返回导入后的会话元数据（agentRuntime 应为 'claude'）。
 */
export async function importClaudeHistory(runtime: { domainOperation: (operation: string, args: unknown[]) => Promise<unknown> }, workspaceId: string, options: { title?: string; importId?: string; messages?: SDKMessage[] } = {}): Promise<AgentSessionMeta> {
  const { createHash } = await import('node:crypto')
  const payload = {
    format: 'profer.core.transcript.v1' as const,
    title: options.title ?? '存量 Claude 历史',
    runtime: 'claude' as const,
    messages: options.messages ?? [],
  }
  const checksum = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
  // importCoreTranscript 的正式返回是完整持久化的会话元数据（含 createdAt/updatedAt 与保真的 agentRuntime）。
  return await runtime.domainOperation('importCoreTranscript', [{ ...payload, checksum }, workspaceId, options.importId ?? `claude-history-${crypto.randomUUID()}`]) as AgentSessionMeta
}
