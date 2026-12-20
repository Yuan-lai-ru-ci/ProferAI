import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopPerfMetrics, desktopPerfMetrics, resetDesktopPerfMetricsForTest } from './perf-metrics'

const roots: string[] = []
const envKeys = ['PROFER_PERF', 'PROFER_PERF_FILE']

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  resetDesktopPerfMetricsForTest()
  for (const key of envKeys) delete process.env[key]
})

test('measureSync 记录次数、最大值与总和，并透传返回值', () => {
  let now = 0
  const metrics = createDesktopPerfMetrics({ enabled: true, now: () => now })
  expect(metrics.measureSync('window.create', () => { now += 5; return 42 })).toBe(42)
  now = 100
  metrics.measureSync('window.create', () => { now += 20 })
  now = 200
  metrics.measureSync('window.create', () => { now += 1 })
  const stats = metrics.snapshot().sync['window.create']!
  expect(stats.count).toBe(3)
  expect(stats.maxMs).toBe(20)
  expect(stats.totalMs).toBe(26)
  expect(stats.p99Ms).toBe(20)
})

test('measureSync 在异常时也记录耗时并继续抛出', () => {
  let now = 0
  const metrics = createDesktopPerfMetrics({ enabled: true, now: () => now })
  expect(() => metrics.measureSync('window.create', () => { now += 7; throw new Error('boom') })).toThrow('boom')
  expect(metrics.snapshot().sync['window.create']!.count).toBe(1)
})

test('事件循环 lag 采样只统计超过预期触发时刻的部分', () => {
  let now = 0
  const metrics = createDesktopPerfMetrics({ enabled: true, now: () => now })
  metrics.sampleEventLoopTick(100)
  now = 100; metrics.sampleEventLoopTick(100)
  now = 250; metrics.sampleEventLoopTick(100)
  now = 1250; metrics.sampleEventLoopTick(100)
  const loop = metrics.snapshot().eventLoop
  expect(loop.samples).toBe(2)
  expect(loop.maxMs).toBe(900)
  expect(loop.over50Ms).toBe(2)
  expect(loop.over250Ms).toBe(1)
})

test('snapshot 包含 memory 与 cpu 且启用标记正确', () => {
  const metrics = createDesktopPerfMetrics({ enabled: true })
  const snapshot = metrics.snapshot()
  expect(snapshot.enabled).toBe(true)
  expect(snapshot.memory.rss).toBeGreaterThan(0)
  expect(snapshot.memory.heapUsed).toBeGreaterThan(0)
  expect(snapshot.cpu.userMs).toBeGreaterThanOrEqual(0)
  expect(snapshot.cpu.systemMs).toBeGreaterThanOrEqual(0)
  expect(snapshot.uptimeMs).toBeGreaterThanOrEqual(0)
})

test('未启用时不记录、不启动采样', () => {
  const metrics = createDesktopPerfMetrics({ enabled: false })
  expect(metrics.measureSync('x', () => 1)).toBe(1)
  metrics.startSampling(1)
  metrics.sampleEventLoopTick(1)
  const snapshot = metrics.snapshot()
  expect(snapshot.enabled).toBe(false)
  expect(snapshot.sync).toEqual({})
  expect(snapshot.eventLoop.samples).toBe(0)
  metrics.stopSampling()
})

test('desktopPerfMetrics 单例按 PROFER_PERF 开关', () => {
  delete process.env.PROFER_PERF
  expect(desktopPerfMetrics().enabled).toBe(false)
  resetDesktopPerfMetricsForTest()

  process.env.PROFER_PERF = '1'
  expect(desktopPerfMetrics().enabled).toBe(true)
  resetDesktopPerfMetricsForTest()
})

describe('PROFER_PERF_FILE 快照落盘', () => {
  test('启用且设置路径时周期写入 JSON 快照', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-perf-metrics-'))
    roots.push(root)
    const file = join(root, 'perf.json')
    const metrics = createDesktopPerfMetrics({ enabled: true, filePath: file, flushIntervalMs: 20 })
    metrics.startSampling(20)
    metrics.measureSync('boot', () => {})

    // 文件创建与写入有先后：等到能解析出内容再断言，避免读到空文件。
    const deadline = Date.now() + 2_000
    let snapshot: { enabled: boolean; sync: Record<string, unknown> } | undefined
    while (Date.now() < deadline) {
      if (existsSync(file)) {
        try {
          snapshot = JSON.parse(readFileSync(file, 'utf8'))
          if (snapshot?.enabled === true) break
        } catch { /* 写入进行中 */ }
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    metrics.dispose()

    expect(snapshot?.enabled).toBe(true)
    expect(snapshot?.sync['boot']).toBeDefined()
  })

  test('未启用时不落盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-perf-metrics-'))
    roots.push(root)
    const file = join(root, 'perf.json')
    const metrics = createDesktopPerfMetrics({ enabled: false, filePath: file, flushIntervalMs: 10 })
    metrics.startSampling(10)
    await new Promise(resolve => setTimeout(resolve, 60))
    metrics.dispose()
    expect(existsSync(file)).toBe(false)
  })
})
