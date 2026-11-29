/**
 * Electron 侧的本机 Core 管道客户端。
 *
 * CoreClient 原有的 fetchImpl / webSocketFactory 注入点在这里落地成管道实现：
 * 请求走 core.request 帧，命令与事件走与 WS 网关完全相同的帧，只是不再有
 * 监听端口、API Token 或 HTTP/WS 网络栈。
 */
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  CORE_PIPE_MAX_QUEUE_BYTES, CorePipeFrameDecoder, encodeCorePipeFrame,
  type CorePipeMessage,
} from '@profer/shared'
import type { CoreWebSocket } from './core-client'

interface PendingRequest {
  resolve: (result: { status: number; body: unknown }) => void
  reject: (error: Error) => void
  cleanup: () => void
}

export interface CorePipeClient {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
  webSocketFactory: (url: string, options: { headers: Record<string, string>; protocols: string[] }) => CoreWebSocket
  close(): void
}

function createWriter(output: Writable, onOverflow: () => void): { send(message: CorePipeMessage): void; close(): void } {
  const queue: Uint8Array[] = []
  let queued = 0
  let writing = false
  let failed = false
  const flush = (): void => {
    if (writing || failed) return
    writing = true
    while (queue.length > 0) {
      const frame = queue.shift()!
      queued -= frame.length
      if (!output.write(frame)) {
        output.once('drain', () => { writing = false; flush() })
        return
      }
    }
    writing = false
  }
  return {
    send(message) {
      if (failed) return
      const frame = encodeCorePipeFrame(message)
      queue.push(frame)
      queued += frame.length
      if (queued > CORE_PIPE_MAX_QUEUE_BYTES) { failed = true; queue.length = 0; onOverflow(); return }
      flush()
    },
    close() { failed = true; queue.length = 0 },
  }
}

class PipeCoreSocket implements CoreWebSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  private readonly buffered: Record<string, unknown>[] = []

  constructor(private readonly sendCommand: (command: Record<string, unknown>) => void, private readonly onClosed: () => void) {
    queueMicrotask(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.()
      for (const frame of this.buffered.splice(0)) this.deliver(frame)
    })
  }

  deliver(frame: Record<string, unknown>): void {
    if (!this.onmessage || this.readyState !== 1) { this.buffered.push(frame); return }
    this.onmessage({ data: JSON.stringify(frame) })
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('本机 Core 管道未连接')
    const command = JSON.parse(data) as Record<string, unknown>
    this.sendCommand(command)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.()
    this.onClosed()
  }
}

export function createCorePipeClient(options: { input: Writable; output: Readable }): CorePipeClient {
  const requests = new Map<string, PendingRequest>()
  const events: CorePipeMessage[] = []
  const decoder = new CorePipeFrameDecoder()
  let socket: PipeCoreSocket | null = null
  let closed = false

  const failAll = (error: Error): void => { for (const [id, pending] of requests) { requests.delete(id); pending.cleanup(); pending.reject(error) } }
  const closeSocket = (): void => {
    if (closed) return
    closed = true
    writer.close()
    failAll(new Error('本机 Core 管道已关闭'))
    socket?.close()
    options.input.off?.('error', onError)
    options.output.off?.('error', onError)
  }
  const onError = (error: Error): void => { console.warn('[Core] 本机管道错误:', error.message); closeSocket() }
  const writer = createWriter(options.input, () => { console.warn('[Core] 本机管道发送队列溢出'); closeSocket() })

  const dispatch = (message: CorePipeMessage): void => {
    if ('id' in message && 'result' in message) {
      const pending = requests.get(message.id)
      if (!pending) return
      requests.delete(message.id)
      pending.cleanup()
      pending.resolve(message.result.kind === 'response'
        ? { status: message.result.status, body: message.result.body }
        : { status: message.result.ok ? 200 : 400, body: message.result })
      return
    }
    if (!('method' in message)) return
    if (message.method === 'core.event') { socket?.deliver(message.params.frame); return }
    if (message.method === 'core.hello') {
      if (message.params.protocolVersion !== 1) { socket?.close(); return }
      return
    }
    if (message.method === 'core.pong') { socket?.deliver({ kind: 'pong', serverTime: message.params.serverTime }) }
    if (message.method === 'core.host_request') { socket?.deliver({ kind: 'host_request', request: message.params.request }) }
  }

  options.output.on('data', (chunk: Buffer) => {
    if (closed) return
    let messages: CorePipeMessage[]
    try { messages = decoder.push(chunk) }
    catch (error) { onError(error instanceof Error ? error : new Error(String(error))); return }
    for (const message of messages) dispatch(message)
  })
  options.output.once('end', () => closeSocket())
  options.output.once('error', onError)
  options.input.once?.('error', onError)

  const request = (method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; body: unknown }> => {
    if (closed) return Promise.reject(new Error('本机 Core 管道已关闭'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id)
        reject(new Error('本机 Core 管道请求超时'))
      }, Math.max(1, timeoutMs))
      const onAbort = (): void => {
        if (!requests.has(id)) return
        requests.delete(id)
        cleanup()
        reject(new Error('本机 Core 管道请求已中止'))
      }
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      if (signal?.aborted) { cleanup(); reject(new Error('本机 Core 管道请求已中止')); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      requests.set(id, { resolve, reject, cleanup })
      writer.send({ jsonrpc: '2.0', id, method: 'core.request', params: { method, path, ...(body === undefined ? {} : { body }) } })
    })
  }

  return {
    fetchImpl: async (input, init) => {
      const url = new URL(input)
      const method = init?.method ?? 'GET'
      let body: unknown
      if (init?.body !== undefined && init.body !== null) {
        try { body = JSON.parse(String(init.body)) } catch { throw new Error('本机 Core 请求体不是 JSON') }
      }
      // 健康检查在启动轮询里高频重试，必须有短硬顶；其余请求沿用 30s 上限。
      const result = await request(method, `${url.pathname}${url.search}`, body, url.pathname === '/health' ? 2_000 : 30_000, init?.signal ?? undefined)
      // 204/205/304 与 HEAD 不允许带 body：Core 的 sendJson(204, {}) 会带回空对象，
      // 直接透传会让 undici 的 Response 构造器抛 TypeError。这里必须丢弃响应体。
      const noBody = [204, 205, 304].includes(result.status) || method === 'HEAD' || result.body === undefined
      return new Response(noBody ? null : JSON.stringify(result.body), {
        status: result.status,
        headers: { 'content-type': 'application/json' },
      })
    },
    webSocketFactory: () => {
      socket ??= new PipeCoreSocket(
        command => writer.send({ jsonrpc: '2.0', id: String(command._cmdId ?? randomUUID()), method: 'core.command', params: { command } }),
        closeSocket,
      )
      return socket
    },
    close: closeSocket,
  }
}