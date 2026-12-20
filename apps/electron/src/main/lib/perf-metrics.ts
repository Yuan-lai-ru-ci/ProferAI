/**
 * 桌面主进程性能指标（P0-1 指标化）。
 *
 * 与 apps/core/src/perf-metrics.ts 同一套口径：只测量、不改变行为。
 * 采样默认关闭，`PROFER_PERF=1` 时开启；未开启时 measureSync 只多一次函数调用，
 * 采样器不启动、快照全为空值，对启动与常驻性能没有可测影响。
 *
 * `PROFER_PERF_FILE` 指向一个 JSON 路径时，启用后会周期把快照落盘（供隔离实例基线脚本
 * 观测常驻期间的编译/启动阶段数据）；落盘失败静默，观测绝不影响主流程。
 */
import { writeFile } from 'node:fs'

export interface DesktopPerfMetricsOptions {
  enabled?: boolean
  now?: () => number
  /** 快照落盘路径（来自 PROFER_PERF_FILE）；未设置或未启用时不写。 */
  filePath?: string
  /** 落盘周期，默认 5000ms。 */
  flushIntervalMs?: number
}

export interface SyncSpanStats {
  count: number
  lastMs: number
  maxMs: number
  totalMs: number
  p99Ms: number
}

export interface EventLoopStats {
  samples: number
  maxMs: number
  p99Ms: number
  over50Ms: number
  over250Ms: number
}

export interface DesktopPerfMetricsSnapshot {
  enabled: boolean
  uptimeMs: number
  eventLoop: EventLoopStats
  sync: Record<string, SyncSpanStats>
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number }
  cpu: { userMs: number; systemMs: number }
}

export interface DesktopPerfMetrics {
  readonly enabled: boolean
  /** 计时一个同步段并透传返回值；关闭时几乎零开销。 */
  measureSync<T>(label: string, fn: () => T): T
  /** 以 intervalMs 周期采样事件循环延迟；未启用时为空操作。 */
  startSampling(intervalMs?: number): void
  stopSampling(): void
  /** 采样一次；周期采样器与测试共用。 */
  sampleEventLoopTick(intervalMs?: number): void
  snapshot(): DesktopPerfMetricsSnapshot
  /** 停止采样并停止落盘（测试/退出用）。 */
  dispose(): void
}

const MAX_SAMPLES = 2048
const DEFAULT_LOOP_INTERVAL_MS = 250
const DEFAULT_FLUSH_INTERVAL_MS = 5_000

interface Ring {
  values: number[]
  next: number
}

function createRing(): Ring {
  return { values: [], next: 0 }
}

function pushRing(ring: Ring, value: number): void {
  if (ring.values.length < MAX_SAMPLES) {
    ring.values.push(value)
    return
  }
  ring.values[ring.next] = value
  ring.next = (ring.next + 1) % MAX_SAMPLES
}

function p99(ring: Ring): number {
  if (ring.values.length === 0) return 0
  const sorted = [...ring.values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.99) - 1))
  return sorted[index]!
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}

function unrefTimer(timer: unknown): void {
  ;(timer as { unref?: () => void }).unref?.()
}

export function createDesktopPerfMetrics(options: DesktopPerfMetricsOptions = {}): DesktopPerfMetrics {
  const enabled = options.enabled ?? false
  const now = options.now ?? (() => globalThis.performance.now())
  const startedAt = now()
  const filePath = enabled ? options.filePath : undefined
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS

  const spans = new Map<string, { ring: Ring; count: number; lastMs: number; maxMs: number; totalMs: number }>()
  const loopRing = createRing()
  let loopSamples = 0
  let loopMaxMs = 0
  let loopOver50 = 0
  let loopOver250 = 0
  let lastTick: number | undefined
  let sampler: ReturnType<typeof setInterval> | undefined
  let flusher: ReturnType<typeof setInterval> | undefined
  let flushing = false

  const sampleEventLoopTick = (intervalMs = DEFAULT_LOOP_INTERVAL_MS): void => {
    if (!enabled) return
    const tick = now()
    if (lastTick === undefined) {
      lastTick = tick
      return
    }
    // 只统计「超过了本应触发的时刻」的部分；正数才是真实延迟。
    const lag = tick - lastTick - intervalMs
    lastTick = tick
    if (lag <= 0) return
    loopSamples += 1
    if (lag > loopMaxMs) loopMaxMs = lag
    if (lag >= 50) loopOver50 += 1
    if (lag >= 250) loopOver250 += 1
    pushRing(loopRing, lag)
  }

  const buildSnapshot = (): DesktopPerfMetricsSnapshot => {
    const sync: Record<string, SyncSpanStats> = {}
    for (const [label, entry] of spans) {
      sync[label] = {
        count: entry.count,
        lastMs: round(entry.lastMs),
        maxMs: round(entry.maxMs),
        totalMs: round(entry.totalMs),
        p99Ms: round(p99(entry.ring)),
      }
    }
    let memory = { rss: 0, heapUsed: 0, heapTotal: 0, external: 0 }
    let cpu = { userMs: 0, systemMs: 0 }
    try {
      const usage = process.memoryUsage()
      memory = { rss: usage.rss, heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, external: usage.external }
    } catch { /* 指标失败不影响主流程 */ }
    try {
      const usage = process.cpuUsage()
      cpu = { userMs: round(usage.user / 1000), systemMs: round(usage.system / 1000) }
    } catch { /* 受限运行时可能不提供 */ }
    return {
      enabled,
      uptimeMs: Math.round(now() - startedAt),
      eventLoop: {
        samples: loopSamples,
        maxMs: round(loopMaxMs),
        p99Ms: round(p99(loopRing)),
        over50Ms: loopOver50,
        over250Ms: loopOver250,
      },
      sync,
      memory,
      cpu,
    }
  }

  const flushSnapshot = (): void => {
    if (!filePath || flushing) return
    flushing = true
    try {
      const payload = JSON.stringify(buildSnapshot())
      // 异步写盘：指标落盘不占事件循环主路径；失败静默（观测手段不能影响运行）。
      writeFile(filePath, payload, 'utf8', () => { flushing = false })
    } catch {
      flushing = false
    }
  }

  const stopSampling = (): void => {
    if (!sampler) return
    clearInterval(sampler)
    sampler = undefined
  }

  const dispose = (): void => {
    stopSampling()
    if (flusher) {
      clearInterval(flusher)
      flusher = undefined
    }
  }

  return {
    enabled,
    measureSync<T>(label: string, fn: () => T): T {
      if (!enabled) return fn()
      const started = now()
      try {
        return fn()
      } finally {
        const elapsed = now() - started
        const entry = spans.get(label) ?? { ring: createRing(), count: 0, lastMs: 0, maxMs: 0, totalMs: 0 }
        entry.count += 1
        entry.lastMs = elapsed
        entry.totalMs += elapsed
        if (elapsed > entry.maxMs) entry.maxMs = elapsed
        pushRing(entry.ring, elapsed)
        spans.set(label, entry)
      }
    },
    startSampling(intervalMs = DEFAULT_LOOP_INTERVAL_MS): void {
      if (!enabled || sampler) return
      lastTick = now()
      sampler = setInterval(() => sampleEventLoopTick(intervalMs), intervalMs)
      // 指标采样不能阻止进程退出。
      unrefTimer(sampler)
      if (filePath && !flusher) {
        flusher = setInterval(() => flushSnapshot(), flushIntervalMs)
        unrefTimer(flusher)
      }
    },
    stopSampling,
    sampleEventLoopTick,
    snapshot: buildSnapshot,
    dispose,
  }
}

let shared: DesktopPerfMetrics | undefined

/** 桌面主进程共享实例；是否记录由 PROFER_PERF=1 决定，落盘由 PROFER_PERF_FILE 决定。 */
export function desktopPerfMetrics(): DesktopPerfMetrics {
  if (!shared) {
    shared = createDesktopPerfMetrics({
      enabled: process.env.PROFER_PERF === '1',
      filePath: process.env.PROFER_PERF_FILE,
    })
  }
  return shared
}

/** 仅测试使用：停止并丢弃共享实例，避免跨用例串数据。 */
export function resetDesktopPerfMetricsForTest(): void {
  shared?.dispose()
  shared = undefined
}
