/**
 * 桌面 ↔ 内嵌 Core 的管道传输（Core 侧）。
 *
 * 桌面通过 stdin/stdout 传帧（日志走 stderr），Core 在本进程内复用与 HTTP 完全相同的请求处理器和
 * WebSocket 网关分发：管道只是把「网络收发」换成「帧收发」，没有监听端口、
 * 没有 API Token 交换，也没有 HTTP/WS 服务器。
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import {
  CORE_PIPE_MAX_QUEUE_BYTES, CORE_PIPE_PROTOCOL_VERSION, CorePipeFrameDecoder, encodeCorePipeFrame,
  type CorePipeMessage,
} from '@profer/shared'
import { emitCoreServerConnection } from './server'

export interface DesktopPipeOptions {
  /** createCoreServer 创建但从未 listen 的实例；复用其 request 监听与网关。 */
  server: Server
  /** 仅用于通过既有 owner 鉴权语义；不离开本进程、不写日志、不落盘。 */
  ownerToken: string
  input: Readable
  output: Writable
  onShutdown: (reason: string) => void
}

class PipeWriter {
  private readonly queue: Uint8Array[] = []
  private queuedBytes = 0
  private writing = false
  private failed = false

  constructor(private readonly output: Writable, private readonly onOverflow: () => void) {}

  send(message: CorePipeMessage): void {
    if (this.failed) return
    const frame = encodeCorePipeFrame(message)
    this.queue.push(frame)
    this.queuedBytes += frame.length
    if (this.queuedBytes > CORE_PIPE_MAX_QUEUE_BYTES) {
      this.failed = true
      this.queue.length = 0
      this.onOverflow()
      return
    }
    this.flush()
  }

  close(): void { this.failed = true; this.queue.length = 0 }

  private flush(): void {
    if (this.writing || this.failed) return
    this.writing = true
    while (this.queue.length > 0) {
      const frame = this.queue.shift()!
      this.queuedBytes -= frame.length
      if (!this.output.write(frame)) {
        // 保持 writing=true 直到 drain，避免每次 send 都注册新的 drain 监听。
        this.output.once('drain', () => { this.writing = false; this.flush() })
        return
      }
    }
    this.writing = false
  }
}

class PipeSocket extends EventEmitter {
  readyState = 1
  constructor(private readonly emitFrame: (frame: Record<string, unknown>) => void) { super() }
  send(data: string): void {
    try { this.emitFrame(JSON.parse(data) as Record<string, unknown>) }
    catch (error) { console.warn('[Core] 管道网关帧序列化失败:', error instanceof Error ? error.message : error) }
  }
  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
}

class PipeResponse extends EventEmitter {
  statusCode = 200
  headersSent = false
  writableEnded = false
  destroyed = false
  private headers = new Map<string, string>()
  private chunks: Buffer[] = []

  setHeader(name: string, value: unknown): this {
    this.headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value))
    return this
  }
  getHeader(name: string): string | undefined { return this.headers.get(name.toLowerCase()) }
  removeHeader(name: string): this { this.headers.delete(name.toLowerCase()); return this }
  writeHead(status: number, headers?: Record<string, unknown> | string, ...rest: unknown[]): this {
    this.statusCode = status
    const source = headers && typeof headers === 'object' ? headers : rest[0]
    if (source && typeof source === 'object') for (const [key, value] of Object.entries(source)) this.setHeader(key, value)
    this.headersSent = true
    return this
  }
  write(chunk: unknown): boolean {
    if (this.destroyed) return false
    this.headersSent = true
    if (chunk !== undefined) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }
  end(chunk?: unknown): this {
    if (this.writableEnded) return this
    if (chunk !== undefined) this.write(chunk)
    this.writableEnded = true
    this.headersSent = true
    this.emit('finish')
    this.emit('close')
    return this
  }
  destroy(): this {
    if (!this.destroyed) { this.destroyed = true; this.emit('close') }
    return this
  }
  bodyText(): string { return Buffer.concat(this.chunks).toString('utf8') }
}

class PipeRequest extends PassThrough {
  readonly method: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly socket = { remoteAddress: '127.0.0.1', encrypted: false }
  readonly httpVersion = '1.1'
  complete = false

  constructor(method: string, path: string, body: unknown, ownerToken: string) {
    super()
    this.method = method
    this.url = path
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    this.headers = {
      host: '127.0.0.1',
      authorization: `Bearer ${ownerToken}`,
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    }
    // 先让处理器挂载流监听，再喂 body，避免小请求在监听前结束。
    queueMicrotask(() => { this.end(payload) })
  }
}

interface PipeRequestResult { status: number; body: unknown }

function isPipeRequest(message: CorePipeMessage): message is Extract<CorePipeMessage, { method: 'core.request' } | { method: 'core.command' }> {
  return 'id' in message && 'method' in message && (message.method === 'core.request' || message.method === 'core.command')
}

function parseResponseText(text: string, contentType: string | undefined): unknown {
  if (!text.trim()) return null
  try { return JSON.parse(text) as unknown }
  catch { return contentType?.includes('json') ? { error: 'invalid_response_json' } : text }
}

async function performRequest(server: Server, ownerToken: string, method: string, path: string, body: unknown): Promise<PipeRequestResult> {
  const url = new URL(path, 'http://127.0.0.1')
  // 桌面事件走网关推送；SSE 只属于 HTTP 传输。
  if (url.pathname.startsWith('/sessions/') && url.pathname.endsWith('/events')) {
    return { status: 501, body: { error: 'stream_not_supported_on_pipe' } }
  }
  const listener = server.listeners('request')[0] as ((request: IncomingMessage, response: ServerResponse) => unknown) | undefined
  if (!listener) return { status: 500, body: { error: 'core_request_handler_missing' } }
  const request = new PipeRequest(method, path, body, ownerToken)
  const response = new PipeResponse()
  const finished = new Promise<PipeRequestResult>(resolve => {
    response.once('finish', () => resolve({
      status: response.statusCode,
      body: parseResponseText(response.bodyText(), response.getHeader('content-type')),
    }))
    response.once('close', () => {
      if (!response.writableEnded) resolve({ status: 499, body: { error: 'request_closed' } })
    })
  })
  try {
    void Promise.resolve(listener(request as unknown as IncomingMessage, response as unknown as ServerResponse)).catch(error => {
      if (!response.writableEnded) response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    })
  } catch (error) {
    if (!response.writableEnded) response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
  return finished
}

export function startDesktopPipeServer(options: DesktopPipeOptions): { close(): Promise<void> } {
  const writer = new PipeWriter(options.output, () => shutdown('backpressure overflow'))
  const decoder = new CorePipeFrameDecoder()
  const socket = new PipeSocket(frame => writer.send({ jsonrpc: '2.0', method: 'core.event', params: { frame } }))
  let closed = false
  let shutdownReason = ''
  const shutdown = (reason: string): void => {
    if (closed) return
    closed = true
    shutdownReason = reason
    writer.close()
    socket.close()
    options.onShutdown(reason)
  }

  if (!emitCoreServerConnection(options.server, socket, { headers: {}, socket: { remoteAddress: '127.0.0.1' } })) {
    throw new Error('Core 网关未就绪，不能建立桌面管道')
  }
  writer.send({ jsonrpc: '2.0', method: 'core.hello', params: { protocolVersion: CORE_PIPE_PROTOCOL_VERSION, serverTime: Date.now() } })

  const onData = (chunk: Uint8Array): void => {
    let messages: CorePipeMessage[]
    try { messages = decoder.push(chunk) }
    catch (error) {
      console.warn('[Core] 桌面管道帧无效:', error instanceof Error ? error.message : error)
      shutdown('invalid frame')
      return
    }
    for (const message of messages) {
      if (isPipeRequest(message) && message.method === 'core.request') {
        const requestId = message.id
        const { method, path, body } = message.params
        void performRequest(options.server, options.ownerToken, method, path, body)
          .then(result => writer.send({ jsonrpc: '2.0', id: requestId, result: { kind: 'response', status: result.status, body: result.body } }))
          .catch(error => {
            writer.send({ jsonrpc: '2.0', id: requestId, result: { kind: 'response', status: 500, body: { error: error instanceof Error ? error.message : String(error) } } })
          })
        continue
      }
      if (isPipeRequest(message) && message.method === 'core.command') {
        socket.emit('message', JSON.stringify(message.params.command))
        continue
      }
    }
  }
  const onEnd = (): void => shutdown('desktop pipe closed')
  const onError = (error: Error): void => { console.warn('[Core] 桌面管道读取失败:', error.message); shutdown('pipe read error') }
  options.input.on('data', onData)
  options.input.once('end', onEnd)
  options.input.once('error', onError)
  options.output.once('error', onError)

  console.log(`[Core] desktop pipe ready${shutdownReason ? ` (${shutdownReason})` : ''}`)
  return {
    close: async () => {
      if (!closed) shutdown('pipe closed by core')
      options.input.off('data', onData)
      options.input.off('end', onEnd)
      options.input.off('error', onError)
      options.output.off('error', onError)
      if (!options.input.destroyed) options.input.destroy()
      if (!options.output.destroyed) options.output.destroy()
    },
  }
}