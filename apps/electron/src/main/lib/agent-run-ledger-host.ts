import { AgentRunLedger, DEFAULT_RUN_LEDGER_RETENTION, type RunLedgerPort, type RunLedgerRetention, type RunLedgerSnapshot } from '@profer/agent-runtime'
import { createFileRunLedgerPort } from '@profer/session-store'

/** 桌面账本写入合并窗口：窗口内多次 Run 状态变化合并为一次整文件原子落盘。 */
export const DESKTOP_RUN_LEDGER_FLUSH_INTERVAL_MS = 250

/** 本进程所有桌面账本实例（默认创建即注册），退出时由 flushDesktopRunLedger() 统一冲刷。 */
const desktopRunLedgerHosts = new Set<{ flush(): void }>()

export interface DesktopRunLedgerOptions {
  /** 写入合并窗口（毫秒）；0 表示立即写盘。默认 250ms，退出时由 flushDesktopRunLedger() 同步冲刷。 */
  flushIntervalMs?: number
  /** 保留策略（性能 P0-5c）：默认 DEFAULT_RUN_LEDGER_RETENTION；传 false 关闭裁剪（测试或特殊场景）。 */
  retention?: RunLedgerRetention | false
  /** 裁剪判定时钟（测试注入）；默认 Date.now。 */
  now?: () => number
}

/** 两条执行链共用一个文件账本；先对账旧进程，未知副作用不自动重放。 */
export function createDesktopRunLedger(resolvePath: () => string, options: DesktopRunLedgerOptions = {}): {
  ledger: AgentRunLedger
  initialize(): void
  /** 同步冲刷尚未落盘的待写快照；无待写内容时为 no-op。 */
  flush(): void
} {
  const flushIntervalMs = options.flushIntervalMs ?? DESKTOP_RUN_LEDGER_FLUSH_INTERVAL_MS
  const retention = options.retention === false ? undefined
    : options.retention ?? { ...DEFAULT_RUN_LEDGER_RETENTION }
  let filePort: RunLedgerPort | undefined
  let initialized = false
  let initializationError: unknown
  let initializationFailed = false
  // 裁剪阈值在 createFileRunLedgerPort 中生效：每次落盘先归档旧记录再写裁剪后的主快照。
  const file = (): RunLedgerPort => filePort ??= createFileRunLedgerPort(resolvePath(), retention !== undefined ? { retention, ...(options.now ? { now: options.now } : {}) } : {})

  // 待写快照只保留最新一份：端口缓存已是内存事实源，窗口内合并写盘不丢状态。
  // 写盘失败时保留该快照，下一次写入先同步重试、退出时由 flush 同步重试。
  let pendingSnapshot: RunLedgerSnapshot | undefined
  let flushTimer: ReturnType<typeof setTimeout> | undefined

  function flush(): void {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    if (pendingSnapshot === undefined) return
    const snapshot = pendingSnapshot
    pendingSnapshot = undefined
    try {
      file().save(snapshot)
    } catch (error) {
      // 同步写盘失败时调用栈无法感知；重新挂回待写并记录，绝不静默丢弃终态或中间状态。
      if (pendingSnapshot === undefined) pendingSnapshot = snapshot
      console.error('[Run 账本] 写入失败，保留待写快照等待重试：', error)
    }
  }

  function persist(next: RunLedgerSnapshot): void {
    // 窗口内合并：只保留最新快照，旧待写直接被新快照覆盖（新快照包含旧快照的全部状态）。
    pendingSnapshot = next
    if (flushIntervalMs <= 0) {
      flush()
      return
    }
    if (flushTimer === undefined) {
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        flush()
      }, flushIntervalMs)
      // 定时器不应阻止进程退出；退出路径由 flushDesktopRunLedger() 显式冲刷。
      const handle = flushTimer as unknown as { unref?: () => void }
      handle.unref?.()
    }
  }

  const ledger = new AgentRunLedger({
    load() {
      initialize()
      // 窗口内尚未落盘的快照才是最新事实：读路径必须先看到它，否则同进程后续读写会回退到磁盘旧态。
      return pendingSnapshot ?? file().load()
    },
    save: persist,
  })
  function initialize(): void {
    if (initializationFailed) throw initializationError
    if (initialized) return
    // 同步重入只用于 reconcile 自己读取账本，尚未向任何运行入口开放。
    initialized = true
    try {
      ledger.reconcileInterrupted()
    } catch (error) {
      initialized = false
      initializationFailed = true
      initializationError = error
      throw error
    }
  }
  const host = { ledger, initialize, flush }
  // 默认自注册：调用方（agent-service 的 desktopRuns）无需改动即可被进程退出 flush 覆盖。
  desktopRunLedgerHosts.add(host)
  return host
}

type DesktopRunLedgerHost = ReturnType<typeof createDesktopRunLedger>
/**
 * 所有实例创建即自注册；此函数返回注销句柄（测试清理或需要提前脱离退出 flush 时使用，重复注册幂等）。
 */
export function registerDesktopRunLedger(host: DesktopRunLedgerHost): () => void {
  desktopRunLedgerHosts.add(host)
  return () => { desktopRunLedgerHosts.delete(host) }
}

/**
 * 同步冲刷本进程所有桌面账本的待写快照。
 * 在 before-quit 的持久化 flushPromise 中调用，保证终态（completed/failed/stopped）不会因节流窗口丢失。
 * 单宿主写盘失败已在 flush 内部降级为保留并记录，不中断其他宿主。
 */
export function flushDesktopRunLedger(): void {
  for (const host of desktopRunLedgerHosts) host.flush()
}
