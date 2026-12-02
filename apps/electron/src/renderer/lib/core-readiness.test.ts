import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { coreTargetReady, runWhenCoreReady } from './core-readiness'

const local = (status: 'starting' | 'connecting' | 'connected' | 'disconnected' | 'error', executionOwner?: 'core' | 'legacy') =>
  ({ currentId: 'local', generation: 1, targets: [{ id: 'local', name: '本机内核', kind: 'local' as const, status, ...(executionOwner ? { executionOwner } : {}) }] })

describe('Core 就绪判定', () => {
  test('Given 本机内核 starting When 判定 Then 未就绪', () => {
    expect(coreTargetReady(local('starting'))).toBe(false)
    expect(coreTargetReady(local('connecting'))).toBe(false)
  })
  test('Given 本机内核 connected When 判定 Then 就绪', () => {
    expect(coreTargetReady(local('connected', 'core'))).toBe(true)
  })
  test('Given legacy 本机目标 When 判定 Then 不等待 Core', () => {
    expect(coreTargetReady(local('starting', 'legacy'))).toBe(true)
  })
  test('Given 尚无当前目标 When 判定 Then 等待权威路由', () => {
    expect(coreTargetReady({ currentId: 'local', generation: 0, targets: [] })).toBe(false)
  })
  test('首帧不假定本机；收到本机直跑快照即放行，远程离线不放行', () => {
    const store = createStore()
    let calls = 0
    const stop = runWhenCoreReady(store, () => { calls++ })
    expect(calls).toBe(0)
    store.set(coreTargetsAtom, { currentId: 'remote', generation: 1, startup: 'offline', targets: [{ id: 'remote', name: 'Remote', kind: 'remote', status: 'disconnected' }] })
    expect(calls).toBe(0)
    store.set(coreTargetsAtom, local('disconnected', 'legacy'))
    expect(calls).toBe(1)
    stop()
  })
  test('Given 启动中 When 等待就绪 Then 就绪后只执行一次', () => {
    const store = createStore()
    store.set(coreTargetsAtom, local('starting'))
    let calls = 0
    const stop = runWhenCoreReady(store, () => { calls += 1 })
    expect(calls).toBe(0)
    store.set(coreTargetsAtom, local('connecting'))
    expect(calls).toBe(0)
    store.set(coreTargetsAtom, local('connected', 'core'))
    expect(calls).toBe(1)
    store.set(coreTargetsAtom, { ...local('connected', 'core'), generation: 2 })
    expect(calls).toBe(1)
    stop()
  })
  test('Given 已就绪 When 等待 Then 立即执行一次', () => {
    const store = createStore()
    store.set(coreTargetsAtom, local('connected', 'core'))
    let calls = 0
    runWhenCoreReady(store, () => { calls += 1 })
    expect(calls).toBe(1)
  })
})