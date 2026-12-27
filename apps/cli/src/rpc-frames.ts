/**
 * `profer rpc` 的帧编解码（B3 · T09）。
 *
 * 协议：stdin/stdout 双向 JSONL，一行一条 JSON 记录，UTF-8。stdout 只放协议记录，
 * 诊断一律走 stderr（console 重定向由 B2 统一处理）。这里只做「字节流 ↔ 记录」的
 * 分帧与最小校验，不含任何业务语义、不触碰宿主。
 *
 * 设计要点（计划书 §3「CLI 与 RPC」）：
 * - 分片：一行可能跨多个 chunk，必须缓冲到 `\n` 才是一条记录。
 * - 多帧：一次 chunk 里可能有多条记录，逐条派发。
 * - 慢读：写出方向不阻塞读取循环（写入排队，`backpressure` 由调用方按需等待）。
 * - 错误帧：非法 JSON / 非对象 / 未知帧类型 → 产出可关联的 `error` 记录，不中断连接。
 * - 有界：单行超过 `maxLineBytes` 直接判错并丢弃该行，避免无界缓冲。
 * - EOF：`end()` 冲刷半行残余（不当作完整记录，直接判错）并结束。
 */

/** 单行上限：协议记录都很小，超限即视为恶意或损坏输入。 */
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024

/** 帧类别：请求（带 id）、响应（带 id）、通知（无 id）。 */
export type RpcFrameKind = 'request' | 'response' | 'notification' | 'error'

/** 一条已解析的协议记录（字段校验留给上层）。 */
export interface RpcFrame {
  kind: RpcFrameKind
  /** 关联 ID（命令关联用；不充当业务去重 ID）。 */
  id?: string
  /** 请求方法名（kind=request）。 */
  method?: string
  /** 请求参数（kind=request）。 */
  params?: unknown
  /** 成功响应的负载（kind=response）。 */
  result?: unknown
  /** 失败响应的错误对象（kind=error）。 */
  error?: RpcErrorPayload
  /** 通知名（kind=notification）。 */
  event?: string
  /** 通知负载（kind=notification）。 */
  data?: unknown
}

/** 错误负载：`code` 稳定，`message` 只给人看。 */
export interface RpcErrorPayload {
  code: string
  message: string
  /** 可选的补充信息（例如拒绝原因 / 未知方法）。 */
  details?: unknown
}

/** 行解析结果：一条记录或一条错误（都带可选的关联 id）。 */
export type ParsedLine =
  | { ok: true; frame: RpcFrame }
  | { ok: false; error: RpcErrorPayload; id?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function errorPayload(code: string, message: string, details?: unknown): RpcErrorPayload {
  const payload: RpcErrorPayload = { code, message }
  if (details !== undefined) payload.details = details
  return payload
}

/**
 * 解析一行 JSON 记录。
 *
 * 判定顺序：能读出 `id` 且有 `method` → 请求；有 `id` 且有 `error` → 错误响应；
 * 有 `id` 且有 `result` → 响应；无 `id` 且有 `event` → 通知；其余判为非法帧。
 */
export function parseLine(line: string): ParsedLine {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch (error) {
    return { ok: false, error: errorPayload('invalid_json', error instanceof Error ? error.message : String(error)) }
  }
  if (!isRecord(raw)) return { ok: false, error: errorPayload('invalid_frame', '记录必须是 JSON 对象') }

  const id = readId(raw.id)
  if (id === undefined && raw.id !== undefined && raw.id !== null) {
    return { ok: false, error: errorPayload('invalid_frame', 'id 必须是字符串或数字') }
  }

  if (typeof raw.method === 'string' && raw.method.length > 0) {
    if (id === undefined) return { ok: false, error: errorPayload('invalid_frame', '请求必须带 id') }
    return {
      ok: true,
      frame: { kind: 'request', id, method: raw.method, params: raw.params },
    }
  }

  if (isRecord(raw.error)) {
    const code = typeof raw.error.code === 'string' ? raw.error.code : 'error'
    const message = typeof raw.error.message === 'string' ? raw.error.message : 'error'
    return { ok: true, frame: { kind: 'error', id, error: { code, message, details: raw.error.details } } }
  }
  if ('result' in raw && id !== undefined) {
    return { ok: true, frame: { kind: 'response', id, result: raw.result } }
  }
  if (typeof raw.event === 'string' && raw.event.length > 0) {
    return { ok: true, frame: { kind: 'notification', event: raw.event, data: raw.data, id } }
  }
  return { ok: false, error: errorPayload('invalid_frame', '无法识别的帧'), id }
}

/** 编码一条协议记录为单行 JSONL（不含换行）。 */
export function encodeFrame(frame: RpcFrame): string {
  return JSON.stringify(wireOf(frame))
}

/** 把内部帧对象转成协议 JSON 对象（去掉 kind，改用字段区分）。 */
export function wireOf(frame: RpcFrame): Record<string, unknown> {
  if (frame.kind === 'request') {
    return {
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      method: frame.method,
      ...(frame.params !== undefined ? { params: frame.params } : {}),
    }
  }
  if (frame.kind === 'response') {
    return { ...(frame.id !== undefined ? { id: frame.id } : {}), result: frame.result }
  }
  if (frame.kind === 'error') {
    return { ...(frame.id !== undefined ? { id: frame.id } : {}), error: frame.error }
  }
  return { event: frame.event, ...(frame.data !== undefined ? { data: frame.data } : {}) }
}

/** 一行读取器的产出：一条解析结果，或（到达 EOF 时）一个结束标记。 */
export type LineEvent =
  | { kind: 'line'; parsed: ParsedLine }
  | { kind: 'eof' }

export interface LineReaderOptions {
  maxLineBytes?: number
}

/**
 * 行读取器：把字节流切成完整行。
 *
 * `push(chunk)` 返回本次可派发的所有行事件（同步）；`end()` 冲刷残余（残行按错误处理）
 * 并产出 `eof`。`\r\n` 与 `\n` 都接受（只去掉末尾 `\r`）。
 */
export class LineReader {
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private readonly maxLineBytes: number
  private overflowed = false

  constructor(options: LineReaderOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  }

  /** 是否处于「上一行超限、丢弃直到下一个换行」的状态。 */
  get discarding(): boolean {
    return this.overflowed
  }

  push(chunk: Uint8Array | string): LineEvent[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    const events: LineEvent[] = []
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      this.dispatch(line.replace(/\r$/, ''), events)
    }
    if (this.buffer.length > this.maxLineBytes) {
      // 超限：丢弃当前残行直到下一个换行（不当作完整记录）。
      this.buffer = ''
      if (!this.overflowed) {
        this.overflowed = true
        events.push({
          kind: 'line',
          parsed: { ok: false, error: errorPayload('line_too_long', `单行超过 ${this.maxLineBytes} 字节`) },
        })
      }
    }
    return events
  }

  end(): LineEvent[] {
    const events: LineEvent[] = []
    const rest = this.buffer + this.decoder.decode()
    this.buffer = ''
    if (this.overflowed) {
      this.overflowed = false
    } else if (rest.trim().length > 0) {
      events.push({
        kind: 'line',
        parsed: { ok: false, error: errorPayload('truncated_line', 'EOF 时存在未结束的行') },
      })
    }
    events.push({ kind: 'eof' })
    return events
  }

  private dispatch(line: string, events: LineEvent[]): void {
    if (this.overflowed) {
      this.overflowed = false
      return
    }
    if (line.trim().length === 0) return
    events.push({ kind: 'line', parsed: parseLine(line) })
  }
}

/**
 * 写入器：把协议记录写到输出（stdout），只写字符串、不做任何格式化。
 *
 * `write` 回调返回是否已落盘（忽略即可）；`sink` 便于测试注入。
 */
export class FrameWriter {
  constructor(private readonly sink: (chunk: string) => boolean | void) {}

  write(frame: RpcFrame): void {
    this.sink(encodeFrame(frame) + '\n')
  }
}
