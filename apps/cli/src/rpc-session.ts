/**
 * `profer rpc` 的协议层（B3 · T09）：协商、命令分发、事件投影、关闭与 EOF。
 *
 * 边界（计划书 §3「CLI 与 RPC」）：
 * - 只暴露声明的公共入口（Profer.open 的 app 面），不暴露内部实例、
 *   不提供任意方法调度（命令是白名单 switch，不是 method 字符串反射）。
 * - 宿主在命令 run 内动态 import，显式传 config-dir；这里不读环境、不启动 Core。
 * - 命令关联 ID（帧 id）与业务去重 ID（runs.start 的 requestId）分开。
 * - stdout 只放协议记录；诊断走 stderr 由调用方注入的 `diagnose` 负责。
 * - EOF 触发关闭，关闭会等待在飞 run 收尾，不留下孤儿执行。
 *
 * 本文件只用结构化类型描述宿主与 run（不 import @profer/agent-host）：
 * 协议层不依赖具体宿主，命令层注入 SDK 实例。
 */

import { LineReader, type LineEvent, type RpcErrorPayload, type RpcFrame } from './rpc-frames'

/** 与 @profer/agent-host 的 RunEvent 形状一致（结构化兼容，不引入包依赖）。 */
export interface RpcRunEvent {
  type: string
  sessionId: string
  runId: string
  seq: number
  requestId?: string
  data?: unknown
}

/** 与 @profer/agent-host 的 RunAnswer 形状一致（不支持永久授权）。 */
export type RpcRunAnswer =
  | { decision: 'allow' | 'deny' }
  | { answers: Record<string, string> }
  | { approved: boolean }

/** 与 @profer/agent-host 的 RunResult 形状一致。 */
export interface RpcRunResult {
  sessionId: string
  runId: string
  status: string
  text: string
  error?: string
}

/** 协商版本：首帧 `hello` 声明，响应回显（客户端与宿主各自声明能力）。 */
export const RPC_PROTOCOL_VERSION = 1

/** 服务端声明的能力（客户端据此决定是否发交互相关命令）。 */
export const RPC_CAPABILITIES = [
  'workspaces.list',
  'workspaces.createManaged',
  'sessions.create',
  'sessions.get',
  'sessions.messages',
  'runs.start',
  'runs.get',
  'runs.cancel',
  'requests.respond',
  'close',
] as const

/** 宿主的最小接口（由 `Profer.open` 的返回值满足）。 */
export interface RpcHostApp {
  workspaces: {
    list(): Promise<unknown>
    createManaged(name: string): Promise<unknown>
  }
  sessions: {
    create(input: unknown): Promise<unknown>
    get(sessionId: string): Promise<unknown>
    messages(sessionId: string): Promise<unknown>
  }
  runs: {
    start(input: { sessionId: string; prompt: string; requestId: string }): Promise<RpcHostRun>
    /** 真实宿主是 async（ProferApp.runs.get）。 */
    get(runId: string): Promise<RpcHostRun | undefined>
  }
  close(): Promise<void>
}

/** run 句柄的最小接口（与 AgentHostRun 一致）。 */
export interface RpcHostRun {
  readonly runId: string
  readonly sessionId: string
  readonly events: AsyncIterable<RpcRunEvent>
  respond(requestId: string, answer: RpcRunAnswer): Promise<boolean>
  cancel(): Promise<void>
  result(): Promise<RpcRunResult>
}

export interface RpcSessionOptions {
  /** 打开宿主（真实实现在命令 run 内动态 import）。 */
  openHost(configDir: string, options: { interactive: boolean }): Promise<RpcHostApp>
  /** 已解析的配置根（显式 --config-dir，绝不隐式用桌面默认目录）。 */
  configDir: string
  /** 诊断输出（必须走 stderr）。 */
  diagnose?(line: string): void
  /** 协商握手超时（毫秒）；默认 30 秒。 */
  handshakeTimeoutMs?: number
  onHandshakeTimeout?(): void
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000

/** 稳定错误码：调用方按 code 判定，不做字符串比较。 */
const RUN_ERRORS = new Set(['session_busy', 'duplicate_conflict', 'session_missing', 'admission_denied', 'service_closed', 'invalid_input', 'request_replayed'])
const CODES = {
  notNegotiated: 'not_negotiated',
  badRequest: 'bad_request',
  unknownMethod: 'unknown_method',
  versionUnsupported: 'version_unsupported',
  hostOpenFailed: 'host_open_failed',
  runMissing: 'run_missing',
  closed: 'closed',
  internal: 'internal',
} as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.length === 0) throw new RpcCommandError(CODES.badRequest, `${key} 必填且为非空字符串`)
  return value
}

/** 命令执行期错误（带稳定 code）。 */
class RpcCommandError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message)
    this.name = 'RpcCommandError'
  }
}

/**
 * 一条 RPC 会话：按行读输入、按白名单派发命令、把 run 事件投影成通知。
 *
 * 生命周期：`hello` 协商 → 命令 → `close` 或 EOF → 等待在飞 run 收尾 → 退出。
 */
export class RpcSession {
  private readonly reader = new LineReader()
  private readonly pending = new Map<string, RpcHostRun>()
  private readonly pumping = new Map<string, Promise<void>>()
  private app: RpcHostApp | undefined
  private negotiated = false
  private closing: Promise<void> | undefined
  private closed = false
  private closeRequested = false
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined
  /** 超时/关闭信号：用于打断阻塞的 openHost，不让读取循环卡住。 */
  private readonly abort = new AbortController()
  /** 已开泵的 runId（防同一 run 的事件/run_result 重复派发）。 */
  private readonly pumped = new Set<string>()
  /** 关闭失败（close 报错）：由调用方据此返回非零退出码。 */
  private closeError: unknown
  /** 写出一个帧。允许返回 Promise（慢读背压：stdout 满时在 drain 前暂停泵）。 */
  private readonly write: (frame: RpcFrame) => void | Promise<void>
  private readonly diagnose: (line: string) => void

  constructor(
    private readonly options: RpcSessionOptions,
    write: (frame: RpcFrame) => void | Promise<void>,
  ) {
    this.write = write
    this.diagnose = options.diagnose ?? (() => {})
  }

  /** 启动：读握手超时计时器。 */
  begin(): void {
    if (this.options.handshakeTimeoutMs === 0) return
    this.handshakeTimer = setTimeout(() => {
      if (this.negotiated || this.closed) return
      this.diagnose('rpc: 未在限定时间内完成 hello 协商，关闭连接')
      // 超时：中止可能阻塞的 openHost，不继续阻塞读取。
      this.abort.abort(new Error('handshake_timeout'))
      this.closeError = new Error('handshake_timeout')
      void this.shutdown('handshake_timeout')
      this.options.onHandshakeTimeout?.()
    }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS)
    // 不因为计时器把进程钉住。
    this.handshakeTimer.unref?.()
  }

  /** 喂入一个输入 chunk；返回是否已请求关闭（EOF / close 命令）。 */
  async feed(chunk: Uint8Array | string): Promise<void> {
    for (const event of this.reader.push(chunk)) await this.consume(event)
  }

  /** 输入结束（EOF）：冲刷残余、关闭宿主、等待在飞 run 收尾。 */
  async end(): Promise<void> {
    for (const event of this.reader.end()) await this.consume(event)
    await this.shutdown('eof')
  }

  /**
   * 关闭：幂等；重复调用共享同一等待结果。
   *
   * 顺序必须是「先关宿主、再等事件」：宿主 close 会停掉仍在跑的 run（触发其事件流结束），
   * 先等 pump 再 close 会死锁（未结束的模型永远不产出终态）。
   */
  async shutdown(reason: string): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
    this.closing = (async () => {
      try {
        await this.app?.close()
      } catch (error) {
        this.closeError = error
        this.diagnose(`rpc: 关闭宿主失败：${error instanceof Error ? error.message : String(error)}`)
      }
      this.app = undefined
      // 宿主已停止运行，事件流会结束；再等在飞的事件投影收尾（有界：事件流已终结）。
      const pending = [...this.pumping.values()]
      if (pending.length > 0) await Promise.allSettled(pending)
      this.diagnose(`rpc: 已关闭（${reason}）`)
    })()
    return this.closing
  }

  /** 关闭是否失败（close 报错）：调用方据此返回非零退出码。 */
  get shutdownFailed(): boolean {
    return this.closeError !== undefined
  }

  /** 关闭失败的错误信息（未失败时为 undefined）。 */
  get shutdownError(): string | undefined {
    if (this.closeError === undefined) return undefined
    return this.closeError instanceof Error ? this.closeError.message : String(this.closeError)
  }

  /** 是否已请求关闭（供调用方决定是否退出进程）。 */
  get isClosed(): boolean {
    return this.closed
  }

  /** 是否已收到 close 命令（而不是 EOF）。 */
  get closeRequestedByClient(): boolean {
    return this.closeRequested
  }

  private async consume(event: LineEvent): Promise<void> {
    if (this.closed || event.kind === 'eof') return
    const { parsed } = event
    if (!parsed.ok) {
      // 错误帧：能关联的按 id 回，不能关联的当作协议级错误通知。
      await this.writeError(parsed.id, parsed.error)
      return
    }
    const frame = parsed.frame
    if (frame.kind !== 'request') {
      // 客户端发来的响应 / 通知：本协议没有反向请求，直接判为非法帧。
      await this.writeError(frame.id, { code: CODES.badRequest, message: '服务端不接受该帧类型' })
      return
    }
    await this.handleRequest(frame)
  }

  private async writeError(id: string | undefined, error: RpcErrorPayload): Promise<void> {
    await this.write({ kind: 'error', id, error })
  }

  private async handleRequest(frame: RpcFrame): Promise<void> {
    const id = frame.id!
    const method = frame.method!
    try {
      if (method === 'hello') {
        await this.handleHello(id, frame.params)
        return
      }
      if (!this.negotiated) {
        throw new RpcCommandError(CODES.notNegotiated, '必须先发送 hello 协商版本与能力')
      }
      if (method === 'close') {
        this.closeRequested = true
        await this.shutdown('client_close')
        if (this.shutdownFailed) throw new RpcCommandError('close_failed', this.shutdownError ?? '关闭失败')
        await this.write({ kind: 'response', id, result: { closed: true } })
        return
      }
      const result = await this.dispatch(method, frame.params)
      await this.write({ kind: 'response', id, result })
    } catch (error) {
      if (error instanceof RpcCommandError) {
        await this.writeError(id, { code: error.code, message: error.message, details: error.details })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      const code = (error as { code?: unknown })?.code
      await this.writeError(id, {
        code: typeof code === 'string' && RUN_ERRORS.has(code) ? code : CODES.internal,
        message,
      })
      this.diagnose(`rpc: ${method} 失败：${message}`)
    }
  }

  private async handleHello(id: string, params: unknown): Promise<void> {
    if (this.negotiated) throw new RpcCommandError(CODES.badRequest, '已完成 hello 协商')
    const body = asRecord(params)
    if (!body) throw new RpcCommandError(CODES.badRequest, 'hello 需要 params 对象')
    const version = body.protocolVersion ?? body.version
    if (typeof version !== 'number' || !Number.isInteger(version)) {
      throw new RpcCommandError(CODES.badRequest, 'hello 需要整数 protocolVersion')
    }
    if (version !== RPC_PROTOCOL_VERSION) {
      throw new RpcCommandError(CODES.versionUnsupported, `不支持的协议版本：${version}`, { supported: [RPC_PROTOCOL_VERSION] })
    }
    const clientCapabilities = Array.isArray(body.capabilities)
      ? body.capabilities.filter((item): item is string => typeof item === 'string')
      : []
    // 客户端是否声明可交互（hello 的 capabilities）：宿主据此决定是否派发交互请求。
    // 无处理方时宿主按计划书拒绝需审批的工具、明确停止问答/计划，不悬挂、不自动批准。
    const interactive = clientCapabilities.includes('interactive')
    if (!this.app) {
      try {
        this.app = await this.openWithAbort(interactive)
      } catch (error) {
        throw new RpcCommandError(CODES.hostOpenFailed, error instanceof Error ? error.message : String(error))
      }
    }
    this.negotiated = true
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
    await this.write({
      kind: 'response',
      id,
      result: {
        protocolVersion: RPC_PROTOCOL_VERSION,
        capabilities: [...RPC_CAPABILITIES],
        interactive,
        configDir: this.options.configDir,
      },
    })
  }

  /**
   * 打开宿主，并与超时/关闭信号赛跑：openHost 可能因写锁/初始化阻塞，
   * 不得让读取循环卡住（超时后立即报错并退出）。
   */
  private openWithAbort(interactive: boolean): Promise<RpcHostApp> {
    const signal = this.abort.signal
    if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('已中止'))
    const opening = this.options.openHost(this.options.configDir, { interactive })
    return new Promise<RpcHostApp>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('已中止'))
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      opening.then(
        (app) => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) void app.close().catch(error => this.diagnose(String(error)))
          else resolve(app)
        },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  /** 白名单命令派发（不是任意方法调度）。 */
  private async dispatch(method: string, params: unknown): Promise<unknown> {
    const app = this.app
    if (!app) throw new RpcCommandError(CODES.hostOpenFailed, '宿主尚未打开')
    const body = params === undefined ? {} : asRecord(params)
    if (!body) throw new RpcCommandError(CODES.badRequest, 'params 必须是对象')

    switch (method) {
      case 'workspaces.list':
        return app.workspaces.list()
      case 'workspaces.createManaged':
        return app.workspaces.createManaged(requireString(body, 'name'))
      case 'sessions.create':
        return app.sessions.create(body.input ?? body)
      case 'sessions.get':
        return app.sessions.get(requireString(body, 'sessionId'))
      case 'sessions.messages':
        return app.sessions.messages(requireString(body, 'sessionId'))
      case 'runs.start':
        return this.startRun(body)
      case 'runs.get': {
        const runId = requireString(body, 'runId')
        const run = await app.runs.get(runId)
        if (!run) throw new RpcCommandError(CODES.runMissing, `找不到运行：${runId}`)
        return { runId: run.runId, sessionId: run.sessionId }
      }
      case 'runs.cancel': {
        const runId = requireString(body, 'runId')
        const run = this.pending.get(runId) ?? await app.runs.get(runId)
        if (!run) throw new RpcCommandError(CODES.runMissing, `找不到运行：${runId}`)
        // 已结束的 run 不能谎称取消成功：cancel() 后看终态。
        await run.cancel()
        const result = await run.result()
        if (result.status === 'completed') return { runId, cancelled: false, status: result.status }
        return { runId, cancelled: result.status === 'stopped', status: result.status }
      }
      case 'requests.respond': {
        const runId = requireString(body, 'runId')
        const requestId = requireString(body, 'requestId')
        const answer = asRecord(body.answer)
        if (!answer) throw new RpcCommandError(CODES.badRequest, 'answer 必须是对象')
        const run = this.pending.get(runId) ?? await app.runs.get(runId)
        if (!run) throw new RpcCommandError(CODES.runMissing, `找不到运行：${runId}`)
        const accepted = await run.respond(requestId, answer as unknown as RpcRunAnswer)
        return { runId, requestId, accepted }
      }
      default:
        throw new RpcCommandError(CODES.unknownMethod, `未知方法：${method}`)
    }
  }

  private async startRun(body: Record<string, unknown>): Promise<unknown> {
    const app = this.app!
    const sessionId = requireString(body, 'sessionId')
    const prompt = requireString(body, 'prompt')
    const requestId = requireString(body, 'requestId')
    const run = await app.runs.start({ sessionId, prompt, requestId })
    // 去重放在写 pending/pumping 之前：同一 runId 已开泵则直接复用，
    // 不覆盖之前的 pump、不泄漏 pending。
    if (this.pumped.has(run.runId)) return { runId: run.runId, sessionId: run.sessionId }
    this.pumped.add(run.runId)
    this.pending.set(run.runId, run)
    // 先注册（写入 pending）再启动事件泵：首帧不丢。
    const pump = this.pumpRun(run).catch((error) => {
      this.diagnose(`rpc: 事件泵失败：${error instanceof Error ? error.message : String(error)}`)
    })
    this.pumping.set(run.runId, pump)
    void pump.finally(() => this.pumping.delete(run.runId))
    return { runId: run.runId, sessionId: run.sessionId }
  }

  /** 把一条 run 的事件流投影为 `event` 通知（附 sessionId/runId/seq）。 */
  private async pumpRun(run: RpcHostRun): Promise<void> {
    try {
      for await (const event of run.events) {
        await this.write({
          kind: 'notification',
          event: 'event',
          data: {
            type: event.type,
            sessionId: event.sessionId,
            runId: event.runId,
            seq: event.seq,
            ...(event.requestId !== undefined ? { requestId: event.requestId } : {}),
            ...(event.data !== undefined ? { data: event.data } : {}),
          },
        })
      }
      // 事件流耗尽（终态已写入）：推一条终态通知，客户端不必再轮询 result。
      // 每个 run 最多一次：pumped 已去重；错误分支也只走一条。
      let result: RpcRunResult
      try {
        result = await run.result()
      } catch (error) {
        await this.write({
          kind: 'notification',
          event: 'run_result',
          data: {
            sessionId: run.sessionId,
            runId: run.runId,
            error: error instanceof Error ? error.message : String(error),
          },
        })
        return
      }
      await this.write({ kind: 'notification', event: 'run_result', data: result })
    } finally {
      this.pending.delete(run.runId)
    }
  }
}

/** 便于测试的会话工厂：接住写出的帧并返回会话实例。 */
export function createRpcSession(
  options: RpcSessionOptions,
  write: (frame: RpcFrame) => void | Promise<void>,
): RpcSession {
  return new RpcSession(options, write)
}
