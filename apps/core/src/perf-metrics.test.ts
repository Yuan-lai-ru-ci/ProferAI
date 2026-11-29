import { expect, test } from 'bun:test'
import { createCorePerfMetrics } from './perf-metrics'

test('measureSync 记录次数、最大值与总和，并透传返回值', () => {
  let now = 0
  const metrics = createCorePerfMetrics({ enabled: true, now: () => now })
  expect(metrics.measureSync('sessions.writeIndex', () => { now += 5; return 42 })).toBe(42)
  now = 100
  metrics.measureSync('sessions.writeIndex', () => { now += 20 })
  now = 200
  metrics.measureSync('sessions.writeIndex', () => { now += 1 })
  const stats = metrics.snapshot().sync['sessions.writeIndex']!
  expect(stats.count).toBe(3)
  expect(stats.maxMs).toBe(20)
  expect(stats.totalMs).toBe(26)
  expect(stats.p99Ms).toBe(20)
})

test('addWrite 聚合总量与分类', () => {
  const metrics = createCorePerfMetrics({ enabled: true })
  metrics.addWrite({ kind: 'session-index', bytes: 100, files: 2, ms: 3 })
  metrics.addWrite({ kind: 'pi-state', bytes: 50, files: 2, ms: 4 })
  metrics.addWrite({ kind: 'session-index', bytes: 10, files: 1, ms: 1 })
  const writes = metrics.snapshot().writes
  expect(writes.count).toBe(3)
  expect(writes.bytes).toBe(160)
  expect(writes.files).toBe(5)
  expect(writes.byKind['session-index']).toEqual({ count: 2, bytes: 110, files: 3, ms: 4 })
  expect(writes.byKind['pi-state']!.bytes).toBe(50)
})

test('事件循环 lag 采样只统计超过预期触发时刻的部分', () => {
  let now = 0
  const metrics = createCorePerfMetrics({ enabled: true, now: () => now })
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

test('未启用时不记录、不启动采样', () => {
  const metrics = createCorePerfMetrics({ enabled: false })
  expect(metrics.measureSync('x', () => 1)).toBe(1)
  metrics.addWrite({ kind: 'session-index', bytes: 1, files: 1, ms: 1 })
  metrics.startSampling(1)
  metrics.sampleEventLoopTick(1)
  const snapshot = metrics.snapshot()
  expect(snapshot.enabled).toBe(false)
  expect(snapshot.sync).toEqual({})
  expect(snapshot.writes.count).toBe(0)
  expect(snapshot.eventLoop.samples).toBe(0)
  metrics.stopSampling()
})

test('measureSync 在异常时也记录耗时并继续抛出', () => {
  let now = 0
  const metrics = createCorePerfMetrics({ enabled: true, now: () => now })
  expect(() => metrics.measureSync('sessions.writeIndex', () => { now += 7; throw new Error('boom') })).toThrow('boom')
  expect(metrics.snapshot().sync['sessions.writeIndex']!.count).toBe(1)
})