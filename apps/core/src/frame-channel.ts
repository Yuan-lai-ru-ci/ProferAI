/**
 * 执行器进程与宿主之间的帧通道辅助：写侧背压队列 + 读侧异步消息队列。
 * 只处理字节与顺序，不解释协议。
 */
import type { Readable, Writable } from 'node:stream'
import type { JsonFrameDecoder } from '@profer/shared'

/** 有序写队列：write 返回 false 时等待 drain，避免把整帧挤进内核缓冲区后失序；游标出队保证均摊 O(1)。 */
export class FrameWriteQueue {
  private readonly queue: Uint8Array[] = []
  private head = 0
  private writing = false
  private failed = false

  constructor(private readonly output: Writable) {}

  push(frame: Uint8Array): void {
    if (this.failed) return
    this.queue.push(frame)
    this.flush()
  }

  close(): void { this.failed = true; this.queue.length = 0; this.head = 0 }

  private shiftFrame(): Uint8Array | undefined {
    if (this.head >= this.queue.length) return undefined
    const frame = this.queue[this.head++]
    if (this.head > 64 && this.head * 2 >= this.queue.length) {
      this.queue.splice(0, this.head)
      this.head = 0
    } else if (this.head === this.queue.length) {
      this.queue.length = 0
      this.head = 0
    }
    return frame
  }

  private flush(): void {
    if (this.writing || this.failed) return
    this.writing = true
    while (this.head < this.queue.length && !this.failed) {
      const frame = this.shiftFrame()!
      try {
        if (!this.output.write(frame)) {
          this.output.once('drain', () => { this.writing = false; this.flush() })
          return
        }
      } catch {
        // 写入已销毁/已退出的流（EPIPE、ERR_STREAM_DESTROYED）：丢弃队列，由退出路径收敛。
        this.failed = true
        this.queue.length = 0
        this.head = 0
        return
      }
    }
    this.writing = false
  }
}

const QUEUE_END = Symbol('frame-queue-end')
type END = typeof QUEUE_END
type Waiter<T> = { resolve: (value: T | END) => void; reject: (error: Error) => void }

/** 可关闭的异步消息队列；先入先出，均摊 O(1) 出队，失败后所有等待者立即收到错误。 */
export class AsyncFrameQueue<T> {
  private readonly items: T[] = []
  private itemsHead = 0
  private readonly waiters: Waiter<T>[] = []
  private waitersHead = 0
  private error: Error | undefined
  private ended = false

  private dequeue<U>(buffer: U[], getHead: () => number, setHead: (n: number) => void): U | undefined {
    const head = getHead()
    if (head >= buffer.length) return undefined
    const item = buffer[head]
    const nextHead = head + 1
    if (nextHead === buffer.length) {
      buffer.length = 0
      setHead(0)
    } else if (nextHead > 64 && nextHead * 2 >= buffer.length) {
      buffer.splice(0, nextHead)
      setHead(0)
    } else {
      setHead(nextHead)
    }
    return item
  }

  push(item: T): void {
    if (this.ended || this.error) return
    const waiter = this.dequeue(this.waiters, () => this.waitersHead, n => { this.waitersHead = n })
    if (waiter) { waiter.resolve(item); return }
    this.items.push(item)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    const pending = this.waiters.splice(this.waitersHead)
    this.waiters.length = 0
    this.waitersHead = 0
    for (const waiter of pending) waiter.resolve(QUEUE_END)
  }

  fail(error: Error): void {
    if (this.error || this.ended) return
    this.error = error
    const pending = this.waiters.splice(this.waitersHead)
    this.waiters.length = 0
    this.waitersHead = 0
    for (const waiter of pending) waiter.reject(error)
  }

  async *iterate(): AsyncIterable<T> {
    while (true) {
      if (this.error) throw this.error
      const item = this.dequeue(this.items, () => this.itemsHead, n => { this.itemsHead = n })
      if (item !== undefined) { yield item; continue }
      if (this.ended) return
      const next = await new Promise<T | END>((resolve, reject) => { this.waiters.push({ resolve, reject }) })
      if (next === QUEUE_END) return
      yield next
    }
  }
}

/** 持续读取 Readable 并按解码器产出消息；解析失败时先摘除监听再汇报，避免坏字节反复触发。 */
export function pumpFrames<T>(input: Readable, decoder: JsonFrameDecoder<T>, onMessage: (message: T) => void, onError: (error: Error) => void): () => void {
  const detach = (): void => { input.off('data', onData); input.off('error', onInputError) }
  const onData = (chunk: Buffer): void => {
    let messages: T[]
    try { messages = decoder.push(chunk) }
    catch (error) {
      // 同一 chunk 里先解析成功的帧会随本次异常一起丢弃：协议已违约，终止本次通道，
      // 继续读只会让坏字节按 chunk 反复触发 onError 刷日志。
      detach()
      onError(error instanceof Error ? error : new Error(String(error)))
      return
    }
    for (const message of messages) onMessage(message)
  }
  const onInputError = (error: Error): void => { detach(); onError(error) }
  input.on('data', onData)
  input.once('error', onInputError)
  return detach
}