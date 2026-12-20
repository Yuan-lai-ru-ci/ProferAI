import type { BackgroundTaskPort } from '@profer/agent-runtime'
import type { BackgroundCommandSnapshot } from '@profer/shared'
import type { PiInterruptReservation } from './prompt-chain'

/** 等待只持有订阅，不持有进程。用户消息同步抢占等待，异步准备期间也不会被预算回收。 */
export class PiBackgroundWait {
  private readonly controller = new AbortController()
  private reservation?: PiInterruptReservation

  reserve(contentReady: Promise<string>): Promise<void> {
    // 同一事件循环内若有第二次提交，准备失败也不能产生未处理拒绝。
    contentReady.catch(() => {})
    if (this.reservation) return Promise.reject(new Error('已有用户消息正在启动'))
    const accepted = new Promise<void>((resolveAccepted, rejectAccepted) => {
      this.reservation = { contentReady, resolveAccepted, rejectAccepted }
    })
    this.controller.abort()
    return accepted
  }

  async first(port: BackgroundTaskPort, sessionId: string, ids: string[], ms: number, stop: AbortSignal) {
    const signal = AbortSignal.any([this.controller.signal, stop])
    const timer = setTimeout(() => this.controller.abort(), ms)
    const finished: Array<BackgroundCommandSnapshot & { output: string }> = []
    try {
      await Promise.race(ids.map(async id => {
        try {
          const result = await port.waitForCommand!(sessionId, id, signal)
          if (!signal.aborted) finished.push({ ...result.snapshot, output: result.output })
        } catch { /* 超预算、抢占或宿主清理 */ }
      }))
    } finally {
      clearTimeout(timer)
      this.controller.abort()
    }
    return finished
  }

  takeUserPrompt(): PiInterruptReservation | undefined {
    return this.reservation
  }
}
