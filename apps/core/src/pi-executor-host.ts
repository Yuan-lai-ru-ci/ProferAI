/**
 * Pi 执行器宿主适配器（P2-a）。
 *
 * 每次 query 拉起一个执行器子进程（同运行时入口 + 环境开关），把已完成的
 * prepared 映射、纯数据查询、工具描述符与回调桥清单发过去；消息/事件回本进程，
 * 工具执行、权限审批、提示词定型与重赏回调通过四类 RPC 回本进程执行。
 *
 * 无法桥接的查询（如工具定义了 prepareArguments、查询含不可序列化数据）会回退到
 * 传入的进程内 PiAgentAdapter，并在日志中说明原因。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type {
  AgentProviderAdapter, AgentRuntimeCapabilities, GetTaskOutputResult, SDKMessage, SDKUserMessageInput, SendQueuedMessageOptions,
} from '@profer/shared'
import {
  applyPiPreparedQuery, resolvePiPreparedToolAssembly, type PiAgentQueryOptions,
} from '@profer/agent-provider-pi'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  CORE_EXECUTOR_ENV_FLAG, CORE_EXECUTOR_PROTOCOL_VERSION, createExecutorHostIo,
  type ExecutorBridgeManifest, type ExecutorHostMessage, type ExecutorNotification,
  type ExecutorRequest, type ExecutorToolDescriptor,
} from '@profer/shared'
import { AsyncFrameQueue, FrameWriteQueue, pumpFrames } from './frame-channel'

type ProviderInput = PiAgentQueryOptions

/** 以请求帧回宿主、等待结果的回调名。 */
const REQUEST_HOOKS = ['onRewindTurn', 'onFileMutation', 'onCodexOAuthCredentialsRefreshed', 'onXaiOAuthCredentialsRefreshed', 'takeTodoWrapUp'] as const
/** 由专用帧或描述符处理、不能按普通事件转发的字段。 */
const SPECIAL_KEYS = new Set<string>([
  'prepared', 'customTools', 'goalReport', 'abortSignal', 'getPermissionMode', 'canUseTool', 'preparePromptForTools',
  'commands', 'backgroundTasks', 'processRegistration',
  ...REQUEST_HOOKS,
])

export interface PiExecutorHostOptions {
  fallback: AgentProviderAdapter
  launch: { command: string; args: string[]; cwd?: string }
  env?: NodeJS.ProcessEnv
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  /** 子进程完成 hello/首个消息前的超时。 */
  initTimeoutMs?: number
  /** 宿主轮询实时权限模式并推送给执行器的间隔。 */
  permissionModePollMs?: number
}

interface ExecutorPlan {
  query: Record<string, unknown>
  tools: ExecutorToolDescriptor[]
  toolsByName: Map<string, ToolDefinition>
  bridges: ExecutorBridgeManifest
}

interface ExecutorSession {
  child: ChildProcess
  stopped: boolean
  stop(): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isJsonSafe(value: unknown): boolean {
  try { JSON.stringify(value); return true }
  catch { return false }
}

async function prepareExecutorPlan(input: ProviderInput): Promise<ExecutorPlan | { unsupported: string }> {
  let applied: ProviderInput
  try {
    const sdk = await import('@earendil-works/pi-coding-agent')
    applied = applyPiPreparedQuery(await resolvePiPreparedToolAssembly(input, sdk))
  } catch (error) {
    return { unsupported: `工具装配失败: ${errorMessage(error)}` }
  }
  const tools = (applied.customTools ?? applied.prepared?.tools ?? []) as ToolDefinition[]
  const descriptors: ExecutorToolDescriptor[] = []
  const toolsByName = new Map<string, ToolDefinition>()
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.execute !== 'function') continue
    if ((tool as { prepareArguments?: unknown }).prepareArguments !== undefined) {
      return { unsupported: `工具 ${tool.name} 定义了 prepareArguments` }
    }
    let parameters: Record<string, unknown>
    try { parameters = JSON.parse(JSON.stringify(tool.parameters ?? { type: 'object' })) as Record<string, unknown> }
    catch { return { unsupported: `工具 ${tool.name} 的参数 schema 无法序列化` } }
    descriptors.push({
      name: tool.name,
      label: typeof tool.label === 'string' ? tool.label : tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
      ...(tool.promptGuidelines ? { promptGuidelines: [...tool.promptGuidelines] } : {}),
      ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
      parameters,
    })
    toolsByName.set(tool.name, tool)
  }

  const source = applied as unknown as Record<string, unknown>
  const query: Record<string, unknown> = {}
  const events: string[] = []
  for (const [key, value] of Object.entries(source)) {
    if (SPECIAL_KEYS.has(key)) continue
    if (typeof value === 'function') { events.push(key); continue }
    if (value === undefined) continue
    if (!isJsonSafe(value)) return { unsupported: `字段 ${key} 无法序列化` }
    query[key] = value
  }
  const requests: string[] = REQUEST_HOOKS.filter(key => typeof source[key] === 'function')
  const goalReport = source.goalReport as { iteration?: unknown } | undefined
  const bridges: ExecutorBridgeManifest = {
    permissionMode: typeof source.permissionMode === 'string' ? source.permissionMode : 'auto',
    canUseTool: typeof source.canUseTool === 'function',
    preparePromptForTools: typeof source.preparePromptForTools === 'function',
    getPermissionMode: typeof source.getPermissionMode === 'function',
    events,
    requests,
    ...(goalReport && typeof goalReport === 'object'
      ? { goalReport: { iteration: typeof goalReport.iteration === 'number' ? goalReport.iteration : 0 } }
      : {}),
  }
  if (!isJsonSafe({ query, tools: descriptors, bridges })) return { unsupported: '初始化帧无法序列化' }
  return { query, tools: descriptors, toolsByName, bridges }
}

export class PiExecutorAdapter implements AgentProviderAdapter {
  private readonly children = new Map<string, ExecutorSession>()
  readonly errorHelpers: AgentProviderAdapter['errorHelpers']

  constructor(private readonly options: PiExecutorHostOptions) {
    this.errorHelpers = options.fallback.errorHelpers
  }

  getCapabilities(): Omit<AgentRuntimeCapabilities, 'runtime' | 'available'> {
    const base = this.options.fallback.getCapabilities?.()
    return {
      supportsTaskOutput: false,
      supportsTaskStop: false,
      supportsRewind: base?.supportsRewind ?? false,
      supportsInterrupt: true,
      // 运行中追加消息依赖子进程内队列；P2-a 以新 query 表达下一轮。
      supportsQueuedMessage: false,
      // 子进程不持有 backgroundTasks/processRegistration（SPECIAL_KEYS 不桥接），
      // 不能从进程内 adapter 继承这个能力：否则界面会提供注定失败的后台唤醒。
      supportsBackgroundWakeup: false,
      supportsNativeMcp: base?.supportsNativeMcp ?? false,
      runtimeSupportsSubagents: base?.runtimeSupportsSubagents ?? true,
    }
  }

  query(input: PiAgentQueryOptions): AsyncIterable<SDKMessage> {
    return this.run(input)
  }

  abort(sessionId: string): void {
    this.children.get(sessionId)?.stop()
  }

  /** 软中断在 P2-a 等价于终止执行器进程（下一轮为新 query）。 */
  interruptQuery(sessionId: string): Promise<void> {
    this.abort(sessionId)
    return Promise.resolve()
  }

  /** 执行器内的后台任务不在宿主进程表；查询/停止明确拒绝而不是静默超时。 */
  getTaskOutput(_sessionId: string, _taskId: string, _options?: { block?: boolean; timeoutMs?: number }): Promise<GetTaskOutputResult> {
    return Promise.reject(new Error('Pi 执行器模式下后台任务查询不可用'))
  }

  stopTask(_sessionId: string, _taskId: string, _expectedType?: 'agent' | 'shell'): Promise<void> {
    return Promise.reject(new Error('Pi 执行器模式下后台任务停止不可用'))
  }

  /** 运行中追加消息需要子进程内队列；P2-a 不支持，调用方应作为下一轮新 query 发送。 */
  sendQueuedMessage(_sessionId: string, _message: SDKUserMessageInput, _options?: SendQueuedMessageOptions): Promise<void> {
    return Promise.reject(new Error('Pi 执行器模式下不支持运行中追加消息'))
  }

  dispose(): void {
    for (const session of this.children.values()) session.stop()
    this.children.clear()
    this.options.fallback.dispose()
  }

  private async *run(input: PiAgentQueryOptions): AsyncIterable<SDKMessage> {
    const plan = await prepareExecutorPlan(input)
    if ('unsupported' in plan) {
      console.warn(`[Core] Pi 执行器不支持本次查询，回退进程内：${plan.unsupported}`)
      yield* this.options.fallback.query(input)
      return
    }
    const executorPlan: ExecutorPlan = plan

    const sessionId = input.sessionId
    this.children.get(sessionId)?.stop()
    const io = createExecutorHostIo()
    const spawnImpl = this.options.spawnImpl ?? ((command, args, options) => spawn(command, [...args], options))
    const child = spawnImpl(this.options.launch.command, this.options.launch.args, {
      ...(this.options.launch.cwd ? { cwd: this.options.launch.cwd } : {}),
      env: { ...process.env, ...this.options.env, [CORE_EXECUTOR_ENV_FLAG]: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    const writer = new FrameWriteQueue(child.stdin!)
    // 子进程退出后 stdin 可能异步 emit EPIPE/ERR_STREAM_DESTROYED；没有监听就是
    // uncaughtException，会打崩整个 Core 宿主。
    child.stdin?.on('error', () => { /* 以 exit/close 收敛 */ })
    const queue = new AsyncFrameQueue<SDKMessage>()
    // 宿主侧取消信号：同时响应调用方 abortSignal 与 stop()（adapter.abort 不经过 abortSignal），
    // 保证 stop 后 in-flight 的宿主工具/权限审批立即收到 abort，而不是继续跑到自然结束。
    const runAbort = new AbortController()
    const hostSignal = runAbort.signal
    let stopping = false
    const session: ExecutorSession = {
      child,
      stopped: false,
      stop: () => {
        if (stopping) return
        stopping = true
        runAbort.abort()
        stopChild(child, writer, io.encode({ jsonrpc: '2.0', method: 'executor.stop', params: {} }), this.children, sessionId, session)
        // 终止即结束本次查询流，避免消费方在 stop 后仍等待队列。
        finish()
      },
    }
    this.children.set(sessionId, session)
    const send = (message: ExecutorHostMessage): void => writer.push(io.encode(message))
    let terminal = false
    let ready = false
    const respond = (id: string, value: unknown): void => {
      if (!isJsonSafe(value)) { send({ jsonrpc: '2.0', id, result: { ok: false, error: '返回值无法序列化' } }); return }
      send({ jsonrpc: '2.0', id, result: { ok: true, value } })
    }
    const respondError = (id: string, error: unknown): void => {
      send({ jsonrpc: '2.0', id, result: { ok: false, error: errorMessage(error) } })
    }
    const finish = (error?: Error): void => {
      if (terminal) return
      terminal = true
      if (error) queue.fail(error)
      else queue.end()
    }

    const detachStdout = pumpFrames(child.stdout!, io.decoder, message => {
      if ('result' in message) return
      handleChildMessage(message)
    }, error => finish(error))

    child.stderr?.on('data', chunk => {
      const text = String(chunk).trim()
      if (text) console.warn(`[Core][PiExecutor] ${text.slice(0, 500)}`)
    })
    // exit can precede delivery of the terminal frame; close follows stdio drainage.
    child.once('close', (code, signal) => {
      if (session.stopped) return
      finish(new Error(`Pi 执行器退出（${signal ?? code ?? 'unknown'}）`))
    })
    const initTimer = setTimeout(() => { if (!ready) finish(new Error('Pi 执行器初始化超时')) }, this.options.initTimeoutMs ?? 20_000)
    ;(initTimer as { unref?: () => void }).unref?.()
    const onAbort = (): void => session.stop()
    if (input.abortSignal) {
      if (input.abortSignal.aborted) onAbort()
      else input.abortSignal.addEventListener('abort', onAbort, { once: true })
    }

    send({
      jsonrpc: '2.0', method: 'executor.init',
      params: { protocolVersion: CORE_EXECUTOR_PROTOCOL_VERSION, query: executorPlan.query, tools: executorPlan.tools, bridges: executorPlan.bridges },
    })

    // 运行中权限模式变更：宿主轮询权威读取器，变化即推送；子进程用它做同步判定，
    // 最终批准仍由宿主 canUseTool 把关。
    let lastPermissionMode = executorPlan.bridges.permissionMode
    const modeTimer = executorPlan.bridges.getPermissionMode && typeof input.getPermissionMode === 'function'
      ? setInterval(() => {
          try {
            const mode = input.getPermissionMode!()
            if (typeof mode === 'string' && mode !== lastPermissionMode && !terminal) {
              lastPermissionMode = mode
              send({ jsonrpc: '2.0', method: 'executor.permission_mode', params: { mode } })
            }
          } catch { /* 模式读取失败不打断运行 */ }
        }, this.options.permissionModePollMs ?? 500)
      : undefined
    ;(modeTimer as { unref?: () => void } | undefined)?.unref?.()

    try {
      for await (const message of queue.iterate()) {
        yield message
      }
    } finally {
      clearTimeout(initTimer)
      if (modeTimer) clearInterval(modeTimer)
      input.abortSignal?.removeEventListener('abort', onAbort)
      detachStdout()
      session.stop()
    }

    function handleChildMessage(message: ExecutorRequest | ExecutorNotification): void {
      if ('result' in message) return
      if (message.method === 'executor.hello') {
        if (message.params.protocolVersion !== CORE_EXECUTOR_PROTOCOL_VERSION) {
          finish(new Error(`Pi 执行器协议版本不兼容: ${message.params.protocolVersion}`))
          return
        }
        ready = true
        clearTimeout(initTimer)
        return
      }
      if (message.method === 'executor.message') { queue.push(message.params.message as SDKMessage); return }
      if (message.method === 'executor.done') { finish(); return }
      if (message.method === 'executor.error') { finish(new Error(message.params.message)); return }
      if (message.method === 'executor.event') { dispatchEvent(message.params.name, message.params.args); return }
      if (message.method === 'executor.tool') { void runTool(message); return }
      if (message.method === 'executor.permission') { void runPermission(message); return }
      if (message.method === 'executor.prompt') { void runPrompt(message); return }
      if (message.method === 'executor.hook') { void runHook(message); return }
    }

    function dispatchEvent(name: string, args: unknown[]): void {
      try {
        if (name === 'goalReport.report') { input.goalReport?.report(args[0] as Parameters<NonNullable<PiAgentQueryOptions['goalReport']>['report']>[0]); return }
        const fn = (input as unknown as Record<string, unknown>)[name]
        if (typeof fn === 'function') (fn as (...values: unknown[]) => unknown)(...args)
      } catch (error) {
        console.warn(`[Core] Pi 执行器事件 ${name} 处理失败：`, errorMessage(error))
      }
    }

    async function runTool(request: Extract<ExecutorRequest, { method: 'executor.tool' }>): Promise<void> {
      const tool = executorPlan.toolsByName.get(request.params.name)
      if (!tool) { respondError(request.id, new Error(`宿主不存在工具: ${request.params.name}`)); return }
      try {
        const result = await tool.execute(
          request.params.toolCallId,
          request.params.input,
          hostSignal,
          (update: unknown) => { if (!terminal) send({ jsonrpc: '2.0', method: 'executor.tool_update', params: { toolCallId: request.params.toolCallId, update } }) },
          {} as Parameters<typeof tool.execute>[4],
        )
        respond(request.id, result)
      } catch (error) {
        respondError(request.id, error)
      }
    }

    async function runPermission(request: Extract<ExecutorRequest, { method: 'executor.permission' }>): Promise<void> {
      if (typeof input.canUseTool !== 'function') {
        respond(request.id, { behavior: 'deny', message: '宿主未提供审批回调' })
        return
      }
      try {
        const result = await input.canUseTool(request.params.toolName, request.params.input, {
          ...request.params.options,
          signal: hostSignal,
        } as Parameters<NonNullable<typeof input.canUseTool>>[2])
        respond(request.id, result)
      } catch (error) {
        respondError(request.id, error)
      }
    }

    async function runPrompt(request: Extract<ExecutorRequest, { method: 'executor.prompt' }>): Promise<void> {
      try {
        const result = typeof input.preparePromptForTools === 'function'
          ? await input.preparePromptForTools(request.params.toolNames)
          : { systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt : '' }
        respond(request.id, result)
      } catch (error) {
        respondError(request.id, error)
      }
    }

    async function runHook(request: Extract<ExecutorRequest, { method: 'executor.hook' }>): Promise<void> {
      const fn = (input as unknown as Record<string, unknown>)[request.params.hook]
      if (typeof fn !== 'function') { respondError(request.id, new Error(`宿主无回调: ${request.params.hook}`)); return }
      try {
        const args = Array.isArray(request.params.payload) ? request.params.payload : [request.params.payload]
        respond(request.id, await (fn as (...values: unknown[]) => unknown)(...args))
      } catch (error) {
        respondError(request.id, error)
      }
    }
  }
}

function stopChild(child: ChildProcess, writer: FrameWriteQueue, stopFrame: Uint8Array, children: Map<string, ExecutorSession>, sessionId: string, session: ExecutorSession): void {
  if (session.stopped) return
  session.stopped = true
  if (children.get(sessionId) === session) children.delete(sessionId)
  // 子进程可能已经退出：先判断再写帧，避免向已销毁的 stdin 写 stop 帧触发 EPIPE。
  if (child.exitCode !== null || child.signalCode !== null) { writer.close(); return }
  // 先发 stop 帧请求优雅退出，再按需升级为 SIGTERM/SIGKILL（进程组，覆盖工具子进程）。
  writer.push(stopFrame)
  writer.close()
  const kill = (signal: NodeJS.Signals): void => {
    try {
      if (process.platform !== 'win32' && typeof child.pid === 'number') process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      try { child.kill(signal) } catch { /* 已退出 */ }
    }
  }
  try { child.stdin?.end() } catch { /* 忽略 */ }
  const term = setTimeout(() => kill('SIGTERM'), 200)
  const hard = setTimeout(() => kill('SIGKILL'), 1_500)
  ;(term as { unref?: () => void }).unref?.()
  ;(hard as { unref?: () => void }).unref?.()
  child.once('exit', () => { clearTimeout(term); clearTimeout(hard) })
}