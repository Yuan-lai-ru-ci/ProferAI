import {
  assertPiExecution,
  type AgentErrorHelpers,
  type AgentProviderAdapter,
  type GetTaskOutputResult,
  type AgentRuntimeCapabilities,
  type AgentQueryInput,
  type AgentRuntime,
  type SDKMessage,
  type SDKUserMessageInput,
  type SendQueuedMessageOptions,
} from '@profer/shared'

/** 尚未注册 runtime 时返回明确错误，不能回退到 Claude 并执行错误的会话。 */
function unavailableRuntimeError(runtime: AgentRuntime): Error {
  return new Error(`${runtime === 'pi' ? 'Pi' : runtime} Agent runtime 当前不可用：执行适配器尚未接入。`)
}

/**
 * 旧调用方可能不带 runtime 上下文：单引擎下只为 Pi 服务。
 * 显式 Claude 或其他原始值必须先由 query 的准入拒绝，这里只是读写帮助的无上下文入口。
 */
const SINGLE_ENGINE_RUNTIME: AgentRuntime = 'pi'

/**
 * 按会话路由 Provider adapter。停止、队列和权限变更都使用 query 时固定的 runtime，
 * 避免运行中设置变化导致 P0 stop-and-wait 中止错误的底层进程。
 */
export class RuntimeRoutingAgentAdapter implements AgentProviderAdapter {
  /**
   * 活跃 query 的 runtime 绑定。token 用于防止同一 runtime 的旧 query finally
   * 在新 query 已开始后误删新绑定。
   */
  private readonly sessionRuntimes = new Map<string, { runtime: AgentRuntime; token: symbol }>()
  /** 已知会话的 runtime。query 结束后仍需靠它读取/停止 Claude 后台任务。 */
  private readonly knownSessionRuntimes = new Map<string, AgentRuntime>()

  constructor(private readonly adapters: Partial<Record<AgentRuntime, AgentProviderAdapter>>) {}

  /**
   * 兼容没有 runtime 上下文的旧调用方：单引擎下使用 Pi，不再回退到 Claude。
   * 编排器在请求路径仍应调用 getErrorHelpers(runtime)。
   */
  get errorHelpers(): AgentErrorHelpers {
    return this.requireAdapter(SINGLE_ENGINE_RUNTIME).errorHelpers
  }

  getErrorHelpers(runtime: AgentRuntime): AgentErrorHelpers {
    return this.requireAdapter(runtime).errorHelpers
  }

  isAnthropicProxyProvider(provider: string): boolean {
    return this.requireAdapter(SINGLE_ENGINE_RUNTIME).isAnthropicProxyProvider?.(provider) ?? true
  }

  async *query(input: AgentQueryInput): AsyncIterable<SDKMessage> {
    // 原始请求值直接进入准入，不先套默认值；显式 Claude 和未知值被拒绝，省略值按 Pi 执行。
    const runtime = assertPiExecution(input.agentRuntime)
    const adapter = this.adapters[runtime]
    if (!adapter) throw unavailableRuntimeError(runtime)

    const token = Symbol(`agent-query:${input.sessionId}`)
    this.sessionRuntimes.set(input.sessionId, { runtime, token })
    this.knownSessionRuntimes.set(input.sessionId, runtime)
    try {
      input.onRuntimeRegistered?.()
      yield* adapter.query({ ...input, agentRuntime: runtime })
    } finally {
      // 不删除已被后续运行替换的绑定；stop-and-wait 仍可精确路由到最新 query。
      if (this.sessionRuntimes.get(input.sessionId)?.token === token) {
        this.sessionRuntimes.delete(input.sessionId)
      }
    }
  }

  abort(sessionId: string): void {
    const binding = this.sessionRuntimes.get(sessionId)
    if (binding) {
      this.adapters[binding.runtime]?.abort(sessionId)
      return
    }
    // 未开始 query 的异常路径只广播到已注册 adapter，保证清理不遗漏。
    for (const adapter of Object.values(this.adapters)) adapter?.abort(sessionId)
  }

  async interruptQuery(sessionId: string): Promise<void> {
    await this.getSessionAdapter(sessionId)?.interruptQuery?.(sessionId)
  }

  getRuntimeCapabilities(runtime: AgentRuntime): AgentRuntimeCapabilities {
    // Claude 只是历史记录标记：即使宿主还留着旧适配器，也永不宣告可用或任何 Claude 专属能力。
    if (runtime !== 'pi') {
      return {
        runtime,
        available: false,
        supportsTaskOutput: false,
        supportsTaskStop: false,
        supportsRewind: false,
        supportsInterrupt: false,
        supportsQueuedMessage: false,
        supportsBackgroundWakeup: false,
        supportsNativeMcp: false,
        runtimeSupportsSubagents: false,
      }
    }
    const adapter = this.adapters.pi
    const inferred = {
      supportsTaskOutput: Boolean(adapter?.getTaskOutput),
      supportsTaskStop: Boolean(adapter?.stopTask),
      supportsRewind: false,
      supportsInterrupt: Boolean(adapter?.interruptQuery),
      supportsQueuedMessage: Boolean(adapter?.sendQueuedMessage),
      supportsBackgroundWakeup: false,
      supportsNativeMcp: false,
      runtimeSupportsSubagents: Boolean(adapter),
    }
    return {
      runtime,
      available: Boolean(adapter),
      ...(adapter?.getCapabilities?.() ?? inferred),
    }
  }

  async getTaskOutput(sessionId: string, taskId: string, options?: { block?: boolean; timeoutMs?: number }): Promise<GetTaskOutputResult> {
    const adapter = this.getTaskAdapter(sessionId)
    if (!adapter?.getTaskOutput) throw new Error('当前 Agent runtime 不支持后台任务输出查询')
    return adapter.getTaskOutput(sessionId, taskId, options)
  }

  async stopTask(sessionId: string, taskId: string, expectedType?: 'agent' | 'shell'): Promise<void> {
    const adapter = this.getTaskAdapter(sessionId)
    if (!adapter?.stopTask) throw new Error('当前 Agent runtime 不支持后台任务停止')
    await adapter.stopTask(sessionId, taskId, expectedType)
  }

  async sendQueuedMessage(
    sessionId: string,
    message: SDKUserMessageInput,
    options?: SendQueuedMessageOptions,
  ): Promise<void> {
    const adapter = this.getSessionAdapter(sessionId)
    if (!adapter?.sendQueuedMessage) throw new Error('当前活跃 Agent runtime 不支持追加消息')
    await adapter.sendQueuedMessage(sessionId, message, options)
  }

  async cancelQueuedMessage(sessionId: string, messageUuid: string): Promise<void> {
    await this.getSessionAdapter(sessionId)?.cancelQueuedMessage?.(sessionId, messageUuid)
  }

  async setPermissionMode(sessionId: string, mode: string): Promise<void> {
    await this.getSessionAdapter(sessionId)?.setPermissionMode?.(sessionId, mode)
  }

  dispose(): void {
    for (const adapter of Object.values(this.adapters)) adapter?.dispose()
    this.sessionRuntimes.clear()
    this.knownSessionRuntimes.clear()
  }

  private getSessionAdapter(sessionId: string): AgentProviderAdapter | undefined {
    const runtime = this.sessionRuntimes.get(sessionId)?.runtime
    return runtime ? this.adapters[runtime] : undefined
  }

  private getTaskAdapter(sessionId: string): AgentProviderAdapter | undefined {
    const runtime = this.sessionRuntimes.get(sessionId)?.runtime ?? this.knownSessionRuntimes.get(sessionId)
    return runtime ? this.adapters[runtime] : undefined
  }

  private requireAdapter(runtime: AgentRuntime): AgentProviderAdapter {
    const adapter = this.adapters[runtime]
    if (!adapter) throw unavailableRuntimeError(runtime)
    return adapter
  }

}
