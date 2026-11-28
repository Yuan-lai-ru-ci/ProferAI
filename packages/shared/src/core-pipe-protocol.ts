/**
 * 桌面 ↔ 内嵌 Core 的本机管道协议（v1）。
 *
 * 桌面拉起 Core 时通过 fd 3（父→Core）与 fd 4（Core→父）传递帧，
 * 每帧是一个 UTF-8 JSON 对象，以 NUL 字节分隔。stdout/stderr 仍只做日志，
 * stdin 仍只做宿主存活信号，三者互不混用。
 *
 * 本文件只依赖 TextEncoder/TextDecoder，Core 与 Electron 两侧共用，
 * 避免协议实现分叉。
 */

export const CORE_PIPE_PROTOCOL_VERSION = 1
export const CORE_PIPE_ENV_FLAG = 'PROFER_CORE_DESKTOP_PIPE'
/** 单帧上限；需容纳附件/文件读取的 base64 JSON。 */
export const CORE_PIPE_MAX_FRAME_BYTES = 100 * 1024 * 1024
/** 发送队列上限；超过即认为对端失联并关闭管道，靠快照恢复而不是无限堆积。 */
export const CORE_PIPE_MAX_QUEUE_BYTES = 256 * 1024 * 1024

export interface CorePipeRequestParams {
  method: string
  path: string
  body?: unknown
}

export interface CorePipeCommandParams {
  command: Record<string, unknown>
}

export type CorePipeRpcRequest =
  | { jsonrpc: '2.0'; id: string; method: 'core.request'; params: CorePipeRequestParams }
  | { jsonrpc: '2.0'; id: string; method: 'core.command'; params: CorePipeCommandParams }

export type CorePipeResult =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'command'; ok: true; data?: unknown }
  | { kind: 'command'; ok: false; error: string; code?: string }

export type CorePipeRpcResponse = { jsonrpc: '2.0'; id: string; result: CorePipeResult }

export type CorePipeNotification =
  | { jsonrpc: '2.0'; method: 'core.hello'; params: { protocolVersion: number; serverTime: number } }
  | { jsonrpc: '2.0'; method: 'core.pong'; params: { serverTime: number } }
  | { jsonrpc: '2.0'; method: 'core.event'; params: { frame: Record<string, unknown> } }
  | { jsonrpc: '2.0'; method: 'core.host_request'; params: { request: Record<string, unknown> } }

export type CorePipeMessage = CorePipeRpcRequest | CorePipeRpcResponse | CorePipeNotification

export type CorePipeFrameErrorCode = 'FRAME_TOO_LARGE' | 'INVALID_FRAME'

export class CorePipeFrameError extends Error {
  readonly code: CorePipeFrameErrorCode
  constructor(code: CorePipeFrameErrorCode, message: string) {
    super(message)
    this.name = 'CorePipeFrameError'
    this.code = code
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function encodeCorePipeFrame(message: CorePipeMessage): Uint8Array {
  const body = encoder.encode(JSON.stringify(message))
  const frame = new Uint8Array(body.length + 1)
  frame.set(body, 0)
  frame[body.length] = 0
  return frame
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  const merged = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length }
  return merged
}

function parseFrame(bytes: Uint8Array): CorePipeMessage {
  if (bytes.length === 0) throw new CorePipeFrameError('INVALID_FRAME', '空帧')
  let value: unknown
  try { value = JSON.parse(decoder.decode(bytes)) }
  catch (error) { throw new CorePipeFrameError('INVALID_FRAME', `帧不是有效 UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`) }
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    throw new CorePipeFrameError('INVALID_FRAME', '帧必须是 jsonrpc 2.0 对象')
  }
  const record = value as Record<string, unknown>
  const method = record.method
  const id = record.id
  const isRequest = typeof id === 'string' && (method === 'core.request' || method === 'core.command') && typeof record.params === 'object'
  const isResponse = typeof id === 'string' && typeof record.result === 'object' && record.result !== null
  const isNotification = typeof method === 'string'
    && ['core.hello', 'core.pong', 'core.event', 'core.host_request'].includes(method)
    && typeof record.params === 'object'
  if (!isRequest && !isResponse && !isNotification) throw new CorePipeFrameError('INVALID_FRAME', '帧缺少合法的 method/result')
  return value as CorePipeMessage
}

/** 增量解帧：处理跨 chunk 的多字节字符与一包多帧。 */
export class CorePipeFrameDecoder {
  private chunks: Uint8Array[] = []
  private buffered = 0
  private readonly maxFrameBytes: number

  constructor(maxFrameBytes: number = CORE_PIPE_MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new Error('管道帧上限无效')
    this.maxFrameBytes = maxFrameBytes
  }

  push(chunk: Uint8Array): CorePipeMessage[] {
    const messages: CorePipeMessage[] = []
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(0, offset)
      if (end === -1) {
        this.append(chunk.subarray(offset), messages)
        break
      }
      this.append(chunk.subarray(offset, end), messages, true)
      offset = end + 1
    }
    return messages
  }

  private append(part: Uint8Array, messages: CorePipeMessage[], complete = false): void {
    if (part.length > 0) { this.chunks.push(part); this.buffered += part.length }
    if (this.buffered > this.maxFrameBytes) throw new CorePipeFrameError('FRAME_TOO_LARGE', `管道帧超过上限: ${this.buffered} > ${this.maxFrameBytes}`)
    if (!complete) return
    // 先取出并清空状态，再解析：解析失败不能把坏帧残留在解码器里污染下一帧。
    const frame = concat(this.chunks, this.buffered)
    this.chunks = []
    this.buffered = 0
    messages.push(parseFrame(frame))
  }
}