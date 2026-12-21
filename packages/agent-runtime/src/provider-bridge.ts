import {
  AgentExecutionRejectedError,
  assertPiExecution,
  type AgentProviderAdapter,
  type AgentQueryInput,
  type AgentRuntime,
  type AgentRuntimeCapabilities,
  type SDKMessage,
} from '@profer/shared'
import type { AgentRuntimeAdapter, AgentRuntimeQuery } from './contract'
import type { AgentRunOutcome } from './events'

export interface AgentRuntimeProviderAdapterOptions {
  mapInput?: (input: AgentRuntimeQuery, base: AgentQueryInput & { prepared?: AgentRuntimeQuery['prepared'] }) => AgentQueryInput
  /**
   * 出口装饰器：provider 产出的每条消息在交给 runtime 之前过一遍。
   * 宿主用它把本轮受控写入挂到 `tool_result` 上（消息气泡里的文件改动 chip）。
   * 不返回新对象时保持原引用，避免下游按形状/引用比较的行为漂移。
   */
  mapMessage?: (message: SDKMessage, input: AgentRuntimeQuery) => SDKMessage
}

function toProviderInput(input: AgentRuntimeQuery): AgentQueryInput & { prepared?: AgentRuntimeQuery['prepared'] } {
  const takeTodoWrapUp = input.initiator === 'todo' ? input.takeTodoWrapUp : undefined
  const providerInput = input.providerInput
  const extra = providerInput && typeof providerInput === 'object' ? providerInput as Readonly<Record<string, unknown>> : undefined
  return {
    ...(extra ?? {}),
    sessionId: input.sessionId,
    // 宿主在准备阶段拼好的本轮 prompt 优先：动态上下文依赖实际加载的 MCP 名单，
    // 构造 query 时拿不到。没有 prepared.prompt 时行为与之前完全一致。
    prompt: input.prepared?.prompt ?? input.prompt,
    // 准备阶段给出的模型 ID 可能带 provider 变体（如 Claude 的 `[1m]` 后缀），
    // 直接覆盖会把变体丢掉；仅在准备阶段没有指定模型时才回落到会话模型。
    ...(input.modelId && typeof extra?.model !== 'string' ? { model: input.modelId } : {}),
    agentRuntime: input.runtime,
    ...(takeTodoWrapUp ? {
      takeTodoWrapUp: async () => input.abortSignal?.aborted ? undefined : takeTodoWrapUp(),
    } : {}),
    ...(input.isolatedRuntimeSession !== undefined ? { isolatedRuntimeSession: input.isolatedRuntimeSession } : {}),
    ...(input.runtimeSessionId ? { runtimeSessionId: input.runtimeSessionId } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    ...(input.prepared ? { prepared: input.prepared } : {}),
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * bridge 直接入口（stream/query）与 mapInput 之后的输入都必须仍是 Pi。
 * 适配器按创建时的 runtime 固定：传入非 Pi、适配器本身不是 Pi、或 mapInput 把 agentRuntime 改写成
 * 旧引擎，一律在调用 provider 之前以 Pi 执行准入错误拒绝。
 */
function assertProviderExecution(adapterRuntime: AgentRuntime, requested: unknown): void {
  const accepted = assertPiExecution(requested)
  if (accepted !== adapterRuntime) {
    throw new AgentExecutionRejectedError('不支持指定的执行引擎，请使用 Pi 或新建 Pi 会话。')
  }
}

/**
 * 将 shared provider async iterable 适配为 runtime adapter。
 * provider 的进程、权限和 SDK 仍由宿主实现；runtime 只统一 stream/stop/dispose 边界。
 */
export function createAgentRuntimeProviderAdapter(
  runtime: AgentRuntime,
  provider: AgentProviderAdapter,
  options: AgentRuntimeProviderAdapterOptions = {},
): AgentRuntimeAdapter {
  const activeAttempts = new Map<string, { drained: Promise<void>; finish(): void }>()
  const adapter: AgentRuntimeAdapter = {
    runtime,
    stream(input: AgentRuntimeQuery): AsyncIterable<SDKMessage> {
      let finish!: () => void
      const drained = new Promise<void>(resolve => { finish = resolve })
      const attempt = { drained, finish }
      activeAttempts.set(input.sessionId, attempt)
      const base = toProviderInput(input)
      let source: AsyncIterable<SDKMessage>
      try {
        // 直接入口（不经过 coordinator）也要先做 Pi 准入；mapInput 后的输入仍是 Pi 才允许调用 provider。
        assertProviderExecution(runtime, input.runtime)
        const mapped = options.mapInput?.(input, base) ?? base
        assertProviderExecution(runtime, mapped.agentRuntime)
        source = provider.query(mapped)
      }
      catch (error) {
        if (activeAttempts.get(input.sessionId) === attempt) activeAttempts.delete(input.sessionId)
        finish()
        throw error
      }
      const mapMessage = options.mapMessage
      return (async function* () {
        try {
          if (!mapMessage) {
            yield* source
            return
          }
          for await (const message of source) yield mapMessage(message, input)
        } finally {
          // 旧 attempt 的延迟清理不能移除同一 session 的新 attempt。
          if (activeAttempts.get(input.sessionId) === attempt) activeAttempts.delete(input.sessionId)
          finish()
        }
      })()
    },
    async query(input, callbacks): Promise<AgentRunOutcome> {
      try {
        assertProviderExecution(runtime, input.runtime)
        const mapped = options.mapInput?.(input, toProviderInput(input)) ?? toProviderInput(input)
        assertProviderExecution(runtime, mapped.agentRuntime)
        const mapMessage = options.mapMessage
        for await (const message of provider.query(mapped)) {
          await callbacks.onMessage?.(mapMessage ? mapMessage(message, input) : message)
        }
        return { status: 'completed' }
      } catch (error) {
        await callbacks.onError?.(error)
        return { status: 'failed', error: errorMessage(error) }
      }
    },
    waitForDrain(sessionId) {
      return activeAttempts.get(sessionId)?.drained ?? Promise.resolve()
    },
    stop(_reason, sessionId) {
      if (sessionId) {
        if (activeAttempts.has(sessionId)) provider.abort(sessionId)
        return
      }
      for (const activeSessionId of activeAttempts.keys()) provider.abort(activeSessionId)
    },
    dispose() {
      provider.dispose()
    },
    getCapabilities(): AgentRuntimeCapabilities {
      const capabilities = provider.getCapabilities?.() ?? {
        supportsTaskOutput: Boolean(provider.getTaskOutput),
        supportsTaskStop: Boolean(provider.stopTask),
        supportsRewind: runtime === 'claude',
        supportsInterrupt: Boolean(provider.interruptQuery),
        supportsQueuedMessage: Boolean(provider.sendQueuedMessage),
        supportsBackgroundWakeup: runtime === 'claude',
        supportsNativeMcp: runtime === 'claude',
        runtimeSupportsSubagents: true,
      }
      return { runtime, available: true, ...capabilities }
    },
  }
  return adapter
}

export type { AgentProviderAdapter }
