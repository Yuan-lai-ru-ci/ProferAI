/**
 * Core 宿主性能指标（P0 指标化）。
 *
 * 只测量、不改变行为：事件循环 lag、同步段耗时直方图、会话存储写字节数。
 * 采样默认关闭；`PROFER_CORE_METRICS=1` 或 `PROFER_CORE_DEBUG=1` 时开启，
 * 快照经 `/debug/metrics`（仅 debug 模式挂载）读取。关闭时 measureSync 只多两次
 * now() 调用，写观测为空操作。观测绝不能抛错影响持久化或事件处理。
 */
import type { SessionStoreWriteSample } from '@profer/session-store'

export interface CorePerfMetricsOptions {
  enabled?: boolean
  now?: () => number
}

export interface SyncSpanStats {
  count: number
  lastMs: number
  maxMs: number
  totalMs: number
  p99Ms: number
}

export interface WriteKindStats {
  count: number
  bytes: number
  files: number
  ms: number
}

export interface CorePerfMetricsSnapshot {
  enabled: boolean
  uptimeMs: number
  eventLoop: {
    samples: number
    maxMs: number
    p99Ms: number
    over50Ms: number
    over250Ms: number
  }
  sync: Record<string, SyncSpanStats>
  writes: {
    count: number
    bytes: number
    files: number
    ms: number
    byKind: Record<string, WriteKindStats>
  }
  memory: { rss: number; heapUsed: number; heapTotal: number }
  cpu: { userMs: number; systemMs: number }
}

export interface CorePerfMetrics {
  readonly enabled: boolean
  /** 计时一个同步段并透传返回值；关闭时几乎零开销。 */
  measureSync<T>(label: string, fn: () => T): T
  /** 记录一次会话存储写入（字节/文件数/耗时）。 */
  addWrite(sample: SessionStoreWriteSample): void
  /** 以 intervalMs 周期采样事件循环延迟；未启用时为空操作。 */
  startSampling(intervalMs?: number): void
  stopSampling(): void
  /** 采样一次；周期采样器与测试共用。 */
  sampleEventLoopTick(intervalMs?: number): void
  snapshot(): CorePerfMetricsSnapshot
}

const MAX_SAMPLES = 2048
const DEFAULT_LOOP_INTERVAL_MS = 250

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

export function createCorePerfMetrics(options: CorePerfMetricsOptions = {}): CorePerfMetrics {
  const enabled = options.enabled ?? false
  const now = options.now ?? (() => globalThis.performance.now())
  const startedAt = now()

  const spans = new Map<string, { ring: Ring; count: number; lastMs: number; maxMs: number; totalMs: number }>()
  const loopRing = createRing()
  let loopSamples = 0
  let loopMaxMs = 0
  let loopOver50 = 0
  let loopOver250 = 0
  let lastTick: number | undefined
  let sampler: ReturnType<typeof setInterval> | undefined

  const writes = {
    count: 0,
    bytes: 0,
    files: 0,
    ms: 0,
    byKind: new Map<string, WriteKindStats>(),
  }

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
    addWrite(sample: SessionStoreWriteSample): void {
      if (!enabled) return
      writes.count += 1
      writes.bytes += sample.bytes
      writes.files += sample.files
      writes.ms += sample.ms
      const kind = writes.byKind.get(sample.kind) ?? { count: 0, bytes: 0, files: 0, ms: 0 }
      kind.count += 1
      kind.bytes += sample.bytes
      kind.files += sample.files
      kind.ms += sample.ms
      writes.byKind.set(sample.kind, kind)
    },
    startSampling(intervalMs = DEFAULT_LOOP_INTERVAL_MS): void {
      if (!enabled || sampler) return
      lastTick = now()
      sampler = setInterval(() => sampleEventLoopTick(intervalMs), intervalMs)
      // 指标采样不能阻止进程退出。
      ;(sampler as { unref?: () => void }).unref?.()
    },
    stopSampling(): void {
      if (!sampler) return
      clearInterval(sampler)
      sampler = undefined
    },
    sampleEventLoopTick,
    snapshot(): CorePerfMetricsSnapshot {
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
      const byKind: Record<string, WriteKindStats> = {}
      for (const [kind, entry] of writes.byKind) {
        byKind[kind] = { count: entry.count, bytes: entry.bytes, files: entry.files, ms: round(entry.ms) }
      }
      let memory = { rss: 0, heapUsed: 0, heapTotal: 0 }
      let cpu = { userMs: 0, systemMs: 0 }
      try {
        const usage = process.memoryUsage()
        memory = { rss: usage.rss, heapUsed: usage.heapUsed, heapTotal: usage.heapTotal }
      } catch { /* 指标失败不影响主流程 */ }
      try {
        const usage = process.cpuUsage()
        cpu = { userMs: round(usage.user / 1000), systemMs: round(usage.system / 1000) }
      } catch { /* Bun/受限运行时可能不提供 */ }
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
        writes: { count: writes.count, bytes: writes.bytes, files: writes.files, ms: round(writes.ms), byKind },
        memory,
        cpu,
      }
    },
  }
}

let shared: CorePerfMetrics | undefined

/** Core 进程内共享实例；是否记录由 PROFER_CORE_METRICS / PROFER_CORE_DEBUG 决定。 */
export function corePerfMetrics(): CorePerfMetrics {
  if (!shared) {
    shared = createCorePerfMetrics({
      enabled: process.env.PROFER_CORE_METRICS === '1' || process.env.PROFER_CORE_DEBUG === '1',
    })
  }
  return shared
}

/** 仅测试使用：停止并丢弃共享实例，避免跨用例串数据。 */
export function resetCorePerfMetricsForTest(): void {
  shared?.stopSampling()
  shared = undefined
}