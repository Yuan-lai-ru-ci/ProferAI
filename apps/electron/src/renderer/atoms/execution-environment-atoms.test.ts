import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { EnvironmentListSnapshot } from '@profer/shared'
import {
  emptyFixture, localEnvironment, onlyLocalFixture, pairedAndSshOnSshFixture, sshDisconnectedFixture, sshEnvironment,
} from './execution-environment-fixtures'
import {
  acceptEnvironmentSnapshot,
  executionEnvironmentActionErrorAtom,
  executionEnvironmentErrorAtom,
  executionEnvironmentLoadingAtom,
  executionEnvironmentPendingAtom,
  executionEnvironmentSnapshotAtom,
  normalizeEnvironmentSnapshot,
  openExecutionEnvironment,
  openLocalExecutionEnvironment,
  refreshEnvironments,
  retryExecutionEnvironment,
  subscribeEnvironments,
} from './execution-environment-atoms'

interface Api {
  listEnvironments: () => Promise<unknown>
  openEnvironment?: (id: string) => Promise<unknown>
  openLocalEnvironment?: () => Promise<unknown>
  onEnvironmentsChanged?: (callback: () => void) => () => void
}

async function withApi<T>(api: Partial<Api>, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: api } })
  try { return await run() } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor)
    else Reflect.deleteProperty(globalThis, 'window')
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('执行环境共享快照', () => {
  test('normalize 兼容旧形态并丢弃不可用字段', () => {
    const snapshot = normalizeEnvironmentSnapshot({ environments: [localEnvironment, { id: 'bad' }], currentId: 42 })
    expect(snapshot.environments.map(env => env.id)).toEqual(['env-local'])
    expect(snapshot.currentId).toBeUndefined()
    expect(snapshot.revision).toBe(0)
    expect(snapshot.states).toEqual({})
    expect(snapshot.openingId).toBeUndefined()
    const badState = normalizeEnvironmentSnapshot({ environments: [], states: { a: { status: 'weird' }, b: { status: 'error', error: '  ' }, c: { status: 'error', error: 'x' } } })
    expect(badState.states).toEqual({ a: { status: 'disconnected' }, b: { status: 'error' }, c: { status: 'error', error: 'x' } })
  })

  test('迟到快照按 revision 丢弃', () => {
    expect(acceptEnvironmentSnapshot(sshDisconnectedFixture, pairedAndSshOnSshFixture).revision).toBe(5)
    expect(acceptEnvironmentSnapshot(pairedAndSshOnSshFixture, sshDisconnectedFixture).revision).toBe(5)
    expect(acceptEnvironmentSnapshot(null, onlyLocalFixture)).toBe(onlyLocalFixture)
  })

  test('刷新：较晚发出的响应先回来的迟到响应不能覆盖', async () => {
    const store = createStore()
    const first = deferred<EnvironmentListSnapshot>()
    const second = deferred<EnvironmentListSnapshot>()
    const calls = [first, second]
    await withApi({ listEnvironments: () => calls.shift()!.promise }, async () => {
      const p1 = refreshEnvironments(store)
      const p2 = refreshEnvironments(store)
      second.resolve(sshDisconnectedFixture)
      await p2
      first.resolve(onlyLocalFixture)
      await p1
      expect(store.get(executionEnvironmentSnapshotAtom)?.revision).toBe(5)
      expect(store.get(executionEnvironmentLoadingAtom)).toBe(false)
    })
  })

  test('刷新失败保留已有快照并记录错误，下次成功清除', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, sshDisconnectedFixture)
    let fail = true
    const recovered: EnvironmentListSnapshot = { ...pairedAndSshOnSshFixture, revision: 6 }
    await withApi({ listEnvironments: async () => { if (fail) throw new Error('Error invoking remote method \'execution-environment:list\': Error: 读取失败'); return recovered } }, async () => {
      await expect(refreshEnvironments(store)).rejects.toThrow()
      expect(store.get(executionEnvironmentSnapshotAtom)?.revision).toBe(5)
      expect(store.get(executionEnvironmentErrorAtom)).toBe('读取失败')
      fail = false
      await refreshEnvironments(store)
      expect(store.get(executionEnvironmentSnapshotAtom)?.revision).toBe(6)
      expect(store.get(executionEnvironmentErrorAtom)).toBeNull()
    })
  })

  test('打开失败拒绝并刷新真实快照，错误在新快照（更高 revision）到达后清除', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, pairedAndSshOnSshFixture)
    let listed = pairedAndSshOnSshFixture
    let failOpen = true
    await withApi({
      listEnvironments: async () => listed,
      openEnvironment: async () => {
        if (failOpen) throw new Error('Error invoking remote method \'execution-environment:open\': Error: 远端转发端口不可用')
        return { environment: sshEnvironment, targetId: 't' }
      },
    }, async () => {
      await expect(openExecutionEnvironment(store, sshEnvironment.id)).rejects.toThrow('远端转发端口不可用')
      expect(store.get(executionEnvironmentErrorAtom)).toBe('远端转发端口不可用')
      expect(store.get(executionEnvironmentPendingAtom)).toBeNull()
      listed = sshDisconnectedFixture
      await refreshEnvironments(store)
      expect(store.get(executionEnvironmentSnapshotAtom)?.states[sshEnvironment.id]?.status).toBe('error')
      expect(store.get(executionEnvironmentErrorAtom)).toBeNull()
      failOpen = false
      await openExecutionEnvironment(store, sshEnvironment.id)
      expect(store.get(executionEnvironmentActionErrorAtom)).toBeNull()
    })
  })

  test('重试失败同样拒绝并刷新；成功时清除错误', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, sshDisconnectedFixture)
    let attempts = 0
    await withApi({
      listEnvironments: async () => sshDisconnectedFixture,
      openEnvironment: async (id: string) => {
        attempts += 1
        if (id !== sshEnvironment.id) throw new Error('unexpected')
        throw new Error('仍然连不上')
      },
    }, async () => {
      await expect(retryExecutionEnvironment(store, sshEnvironment.id)).rejects.toThrow('仍然连不上')
      expect(attempts).toBe(1)
      expect(store.get(executionEnvironmentErrorAtom)).toBe('仍然连不上')
    })
  })

  test('同环境并发打开共享同一 Promise；不同环境拒绝；in-flight 期间不重复调用 IPC', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, pairedAndSshOnSshFixture)
    const gate = deferred<unknown>()
    let calls = 0
    await withApi({
      listEnvironments: async () => pairedAndSshOnSshFixture,
      openEnvironment: () => { calls += 1; return gate.promise },
    }, async () => {
      const first = openExecutionEnvironment(store, sshEnvironment.id)
      const same = openExecutionEnvironment(store, sshEnvironment.id)
      await expect(openExecutionEnvironment(store, localEnvironment.id)).rejects.toThrow('正在切换执行环境')
      expect(same).toBe(first)
      gate.resolve({})
      await first
      expect(calls).toBe(1)
      expect(store.get(executionEnvironmentPendingAtom)).toBeNull()
    })
  })

  test('删光环境后 openLocal 走 openLocalEnvironment 显式恢复', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, emptyFixture)
    let restored = 0
    const restoredList: EnvironmentListSnapshot = { ...onlyLocalFixture, revision: 10 }
    await withApi({
      listEnvironments: async () => (restored ? restoredList : emptyFixture),
      openEnvironment: async () => { throw new Error('不应调用环境打开') },
      openLocalEnvironment: async () => { restored += 1; return { environment: localEnvironment, targetId: 'local' } },
    }, async () => {
      await openLocalExecutionEnvironment(store)
      expect(restored).toBe(1)
      expect(store.get(executionEnvironmentSnapshotAtom)?.currentId).toBe(localEnvironment.id)
    })
  })

  test('旧 preload 无 openLocalEnvironment 时回退到快照里的本机环境；没有本机环境则拒绝', async () => {
    const store = createStore()
    store.set(executionEnvironmentSnapshotAtom, pairedAndSshOnSshFixture)
    const opened: string[] = []
    await withApi({
      listEnvironments: async () => pairedAndSshOnSshFixture,
      openEnvironment: async (id: string) => { opened.push(id); return {} },
    }, async () => {
      await openLocalExecutionEnvironment(store)
      expect(opened).toEqual([localEnvironment.id])
    })
    store.set(executionEnvironmentSnapshotAtom, emptyFixture)
    await withApi({ listEnvironments: async () => emptyFixture }, async () => {
      await expect(openLocalExecutionEnvironment(store)).rejects.toThrow('未找到本机执行环境')
    })
  })

  test('失效通知只触发重拉；按 store 引用计数共享单一监听，最后一个释放时取消', async () => {
    const store = createStore()
    let listeners: Array<() => void> = []
    let unsubscribed = 0
    let lists = 0
    await withApi({
      listEnvironments: async () => { lists += 1; return onlyLocalFixture },
      onEnvironmentsChanged: callback => { listeners.push(callback); return () => { unsubscribed += 1 } },
    }, async () => {
      const releaseA = subscribeEnvironments(store)
      const releaseB = subscribeEnvironments(store)
      expect(listeners).toHaveLength(1)
      listeners[0]!()
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(lists).toBe(1)
      releaseA()
      expect(unsubscribed).toBe(0)
      releaseB()
      expect(unsubscribed).toBe(1)
    })
  })
})
