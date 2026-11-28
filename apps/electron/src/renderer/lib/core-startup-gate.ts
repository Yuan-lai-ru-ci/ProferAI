/** 本机/所选 Core 启动期的就绪等待；渲染层用它决定何时挂载数据初始化器。 */
export interface CoreStartupSnapshotLike {
  startup?: 'restoring' | 'offline' | 'fallback'
  currentId?: string
}
export interface CoreStartupProbe {
  listCoreTargets(): Promise<CoreStartupSnapshotLike>
  onCoreTargetChanged(listener: (snapshot: CoreStartupSnapshotLike) => void): () => void
}

/**
 * 等待 Core 目标完成启动恢复。
 *
 * 只把“远程目标恢复”视为未就绪；本机内核启动中不阻塞首屏——界面先渲染，
 * 数据初始化器靠目标代际变化与失败重试自行追平，避免整窗空白等内核。
 * 失败、离线或旧链都立即放行，让首屏显示可诊断的错误态。
 */
export async function waitForCoreStartupSettled(
  probe: CoreStartupProbe,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const pollMs = options.pollMs ?? 500
  if (options.signal?.aborted) return
  return new Promise<void>(resolve => {
    let done = false
    let unsubscribe: (() => void) | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let poll: ReturnType<typeof setInterval> | undefined
    const onAbort = (): void => finish()
    const finish = (): void => {
      if (done) return
      done = true
      if (timeout) clearTimeout(timeout)
      if (poll) clearInterval(poll)
      unsubscribe?.()
      options.signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const blocking = (snapshot: CoreStartupSnapshotLike): boolean => snapshot.startup === 'restoring' && snapshot.currentId !== 'local'
    const check = (snapshot: CoreStartupSnapshotLike): void => { if (!blocking(snapshot)) finish() }
    const checkSnapshot = (): void => { void probe.listCoreTargets().then(check).catch(() => { /* 瞬时 IPC/Core 失败继续轮询，不能提前放行 */ }) }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    unsubscribe = probe.onCoreTargetChanged(check)
    timeout = setTimeout(finish, timeoutMs)
    // 失败路径不一定广播目标快照；轮询保证应用最终能显示错误态。
    poll = setInterval(checkSnapshot, pollMs)
    checkSnapshot()
  })
}