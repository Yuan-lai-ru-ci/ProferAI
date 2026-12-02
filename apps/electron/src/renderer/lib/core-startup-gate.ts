/** 本机/所选 Core 启动期的就绪等待；渲染层用它决定何时挂载数据初始化器。 */
export interface CoreStartupSnapshotLike {
  startup?: 'restoring' | 'offline'
  currentId?: string
}
export interface CoreStartupProbe {
  listCoreTargets(): Promise<CoreStartupSnapshotLike>
  onCoreTargetChanged(listener: (snapshot: CoreStartupSnapshotLike) => void): () => void
}

/**
 * 等待 Core 目标完成启动恢复。
 *
 * 本机收到操作路由即放行，不等待独立服务握手；远程离线/超时仍放行界面，
 * 让用户能重试或主动切回本机。资源访问始终遵循真实路由。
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