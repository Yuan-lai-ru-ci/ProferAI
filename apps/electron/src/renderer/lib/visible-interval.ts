/**
 * 可见性感知定时器（性能 P1-2）
 *
 * 语义接近 `setInterval`，仅做一件事：页面不可见（`document.hidden`）时暂停 tick，
 * 重新可见时恢复原周期，隐藏期间不补跑。
 *
 * - 可见时：保持调用方传入的原周期（默认直接用 setInterval）。
 * - 隐藏时：不触发回调；恢复可见后从现在重新计时，不会在切回瞬间连发。
 * - `document` 不可用（SSR、部分测试环境）：默认可见，行为等同原生 setInterval。
 *
 * 只应用于纯视觉/倒计时的周期刷新（渲染当前时间、倒计时动画等）；
 * 后台必须继续影响正确性或后端状态的轮询（如 Core 启动门禁、连接状态探测）不应使用它。
 */

type TimerId = ReturnType<typeof setInterval>

/** 只依赖工具真正用到的最小文档接口，便于测试注入替身。 */
export interface VisibilityDocument {
  readonly hidden: boolean
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface VisibleIntervalOptions {
  /** 覆盖可见性判断；默认读取 `document.hidden`。 */
  isVisible?: () => boolean
  /** 覆盖调度实现，默认使用全局 setInterval / clearInterval。 */
  setInterval?: (handler: () => void, timeout: number) => TimerId
  clearInterval?: (id: TimerId) => void
  /** 覆盖事件源，默认读取全局 document。 */
  document?: VisibilityDocument | null
}

/** 当前页面是否可见；`document` 不可用时默认可见。 */
export function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true
  return !document.hidden
}

/**
 * 启动一个可见性感知的周期回调。
 * @returns 清理函数：清除底层定时器并移除 visibilitychange 监听。
 */
export function startVisibleInterval(
  callback: () => void,
  intervalMs: number,
  options: VisibleIntervalOptions = {},
): () => void {
  const resolveVisible = options.isVisible ?? isDocumentVisible
  const resolveDocument = (): VisibilityDocument | null => {
    if (options.document !== undefined) return options.document
    return typeof document === 'undefined' ? null : document as unknown as VisibilityDocument
  }
  const schedule = options.setInterval ?? ((handler: () => void, timeout: number) => setInterval(handler, timeout))
  const unschedule = options.clearInterval ?? ((id: TimerId) => clearInterval(id))

  const doc = resolveDocument()
  let timer: TimerId | null = null
  let stopped = false

  const stopTimer = (): void => {
    if (timer !== null) {
      unschedule(timer)
      timer = null
    }
  }
  const sync = (): void => {
    if (stopped) return
    const visible = resolveVisible()
    if (visible) {
      // 已经在跑就保持原周期，不重置计时。
      if (timer === null) timer = schedule(() => { callback() }, intervalMs)
    } else {
      // 隐藏时暂停；不补跑隐藏期间的 tick，恢复可见时从现在重新计时。
      stopTimer()
    }
  }

  doc?.addEventListener('visibilitychange', sync)
  sync()

  return () => {
    stopped = true
    doc?.removeEventListener('visibilitychange', sync)
    stopTimer()
  }
}
