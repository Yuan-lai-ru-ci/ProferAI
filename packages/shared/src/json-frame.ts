/**
 * 通用 NUL 分隔 JSON 帧编解码。
 *
 * 与 core-pipe-protocol 相同的物理格式：UTF-8 JSON + 单个 NUL 结尾，支持跨 chunk、
 * 一包多帧与帧上限。协议层只需提供 accept(value) 做形状校验并决定错误类型。
 */
export type JsonFrameErrorCode = 'FRAME_TOO_LARGE' | 'INVALID_FRAME'

export class JsonFrameError extends Error {
  readonly code: JsonFrameErrorCode
  constructor(code: JsonFrameErrorCode, message: string) {
    super(message)
    this.name = 'JsonFrameError'
    this.code = code
  }
}

export const JSON_FRAME_DEFAULT_MAX_BYTES = 100 * 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function encodeJsonFrame(message: unknown): Uint8Array {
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

export interface JsonFrameDecoderOptions<T> {
  maxFrameBytes?: number
  /** 校验并收窄帧内容；不合法时自行抛错（建议使用 createError 创建同型错误）。 */
  accept: (value: unknown) => T
  /** 物理层错误（空帧/UTF-8/JSON/超限）的类型构造；缺省使用 JsonFrameError。 */
  createError?: (code: JsonFrameErrorCode, message: string) => Error
}

/** 增量解帧：处理跨 chunk 的多字节字符与一包多帧。 */
export class JsonFrameDecoder<T> {
  private chunks: Uint8Array[] = []
  private buffered = 0
  private readonly maxFrameBytes: number
  private readonly accept: (value: unknown) => T
  private readonly createError: (code: JsonFrameErrorCode, message: string) => Error

  constructor(options: JsonFrameDecoderOptions<T>) {
    const maxFrameBytes = options.maxFrameBytes ?? JSON_FRAME_DEFAULT_MAX_BYTES
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new Error('管道帧上限无效')
    this.maxFrameBytes = maxFrameBytes
    this.accept = options.accept
    this.createError = options.createError ?? ((code, message) => new JsonFrameError(code, message))
  }

  push(chunk: Uint8Array): T[] {
    const messages: T[] = []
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

  private append(part: Uint8Array, messages: T[], complete = false): void {
    if (part.length > 0) { this.chunks.push(part); this.buffered += part.length }
    if (this.buffered > this.maxFrameBytes) throw this.createError('FRAME_TOO_LARGE', `管道帧超过上限: ${this.buffered} > ${this.maxFrameBytes}`)
    if (!complete) return
    // 先取出并清空状态，再解析：解析失败不能把坏帧残留在解码器里污染下一帧。
    const frame = concat(this.chunks, this.buffered)
    this.chunks = []
    this.buffered = 0
    if (frame.length === 0) throw this.createError('INVALID_FRAME', '空帧')
    let value: unknown
    try { value = JSON.parse(decoder.decode(frame)) }
    catch (error) {
      throw this.createError('INVALID_FRAME', `帧不是有效 UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    messages.push(this.accept(value))
  }
}