import { randomUUID } from 'node:crypto'

export interface CoreEventFrame { kind: string; sessionId?: string; payload?: unknown; eventId?: string; [key: string]: unknown }

const DEFAULT_MAX_EVENT_BYTES = 8 * 1024 * 1024

function estimateValueBytes(value: unknown, limit: number, depth = 0): number {
  if (value === null || value === undefined) return 4
  const type = typeof value
  if (type === 'string') return (value as string).length + 2
  if (type === 'number' || type === 'boolean') return 8
  if (depth > 8) return 64
  if (Array.isArray(value)) {
    let total = 2
    for (let i = 0; i < value.length; i++) {
      total += estimateValueBytes(value[i], limit - total, depth + 1) + 1
      if (total > limit) return total
    }
    return total
  }
  if (type === 'object') {
    let total = 2
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      total += k.length + 4 + estimateValueBytes(v, limit - total, depth + 1)
      if (total > limit) return total
    }
    return total
  }
  return 16
}

/** 进程级有界事件窗口（条数 + 字节双上限）；重启epoch改变时必须读取权威快照，不能把旧游标当新进程水位。 */
export class CoreEventWindow {
  readonly epoch = randomUUID()
  private sequence = 0
  private head = 0
  private totalBytes = 0
  private readonly events: Array<{ seq: number; event: CoreEventFrame; bytes: number }> = []
  constructor(private readonly capacity = 2000, private readonly maxBytes = DEFAULT_MAX_EVENT_BYTES) {}
  private get length(): number { return this.events.length - this.head }
  private evictFront(): void {
    const dropped = this.events[this.head++]
    if (dropped) this.totalBytes -= dropped.bytes
    if (this.head > 128 && this.head * 2 >= this.events.length) {
      this.events.splice(0, this.head)
      this.head = 0
    }
  }
  append(frame: CoreEventFrame, precomputedBytes?: number): CoreEventFrame {
    const seq = ++this.sequence
    const event = { ...frame, eventId: `${this.epoch}:${seq}` }
    const bytes = precomputedBytes ?? estimateValueBytes(event, this.maxBytes + 1)
    if (bytes > this.maxBytes) {
      // 超大单帧不常驻重放窗口，重连端按 requiresSnapshot 拉取权威快照。
      this.events.length = 0
      this.head = 0
      this.totalBytes = 0
      return event
    }
    this.events.push({ seq, event, bytes })
    this.totalBytes += bytes
    while (this.length > this.capacity || (this.length > 1 && this.totalBytes > this.maxBytes)) {
      this.evictFront()
    }
    return event
  }
  get cursor(): string { return `${this.epoch}:${this.sequence}` }
  /** 迟加入时只恢复当前运行最后一条未落盘的助手帧，不另存一份流式历史。 */
  partialAssistant(sessionId: string, runId: string): unknown {
    for (let i = this.events.length - 1; i >= this.head; i--) {
      const frame = this.events[i]!.event
      if (frame.kind !== 'agent_event' || frame.sessionId !== sessionId) continue
      const data = frame.payload as { kind?: string; runId?: string; message?: unknown; event?: {
        type?: string; runId?: string; payload?: { kind?: string; message?: unknown }
      } } | undefined
      if (!data || (data.runId ?? data.event?.runId) !== runId) continue
      const payload = data.event?.type === 'stream_payload' ? data.event.payload : data
      if (payload?.kind !== 'sdk_message') continue
      const message = payload.message as { type?: string; _partial?: boolean } | undefined
      if (message?.type === 'assistant') return message._partial ? message : undefined
      if (message?.type === 'result') return undefined
    }
  }
  resume(cursor: unknown): { events: CoreEventFrame[]; requiresSnapshot: boolean; latestEventId: string; oldestEventId: string | null } {
    const latestEventId = this.cursor
    const count = this.length
    const oldestEventId = count > 0 ? this.events[this.head]!.event.eventId ?? null : null
    const prefix = `${this.epoch}:`
    const offset = typeof cursor === 'string' && cursor.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : NaN
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.sequence || offset < this.sequence - count) {
      return { events: [], requiresSnapshot: true, latestEventId, oldestEventId }
    }
    const result: CoreEventFrame[] = []
    for (let i = this.head; i < this.events.length; i++) {
      const entry = this.events[i]!
      if (entry.seq > offset) result.push(entry.event)
    }
    return { events: result, requiresSnapshot: false, latestEventId, oldestEventId }
  }
}
