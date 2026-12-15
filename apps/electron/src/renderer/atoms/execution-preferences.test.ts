import { expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import { resolveExecutionPreferences } from '@profer/shared'
import { coreCatalogRevisionAtom, coreTargetsAtom } from './core-target-atoms'
import { acceptExecutionAtom, executionScopeAtom, executionStateAtom, loadExecutionAtom, patchPreferences } from './execution-preferences'

test('恢复继承只删除选中字段，系统默认和显式配置保持独立', () => {
  const route = { channelId: 'c', modelId: 'm' }
  const next = patchPreferences({ todoModel: null, automationModel: null, todoSession: 'fresh' }, { todoModel: undefined })
  expect(Object.keys(next).sort()).toEqual(['automationModel', 'todoSession'])
  const result = resolveExecutionPreferences({ todoModel: route, automationModel: route }, next)
  expect(result.todoModel).toEqual(route)
  expect(result.automationModel).toBeUndefined()
  expect(result.todoSession).toBe('fresh')
})

test('切换 Core 后不显示前一目标快照，迟到的保存不能覆盖当前值', () => {
  const store = createStore()
  const local = store.get(executionScopeAtom)
  const snapshot = { preferences: {}, updatedAt: 3 }
  store.set(acceptExecutionAtom, local, snapshot)
  store.set(coreTargetsAtom, { currentId: 'linux', generation: 1, targets: [] })
  expect(store.get(executionStateAtom)).toBeUndefined()
  store.set(acceptExecutionAtom, store.get(executionScopeAtom), snapshot)
  store.set(acceptExecutionAtom, local, { ...snapshot, updatedAt: 5 })
  store.set(acceptExecutionAtom, store.get(executionScopeAtom), { ...snapshot, updatedAt: 2 })
  expect(store.get(executionStateAtom)?.snapshot).toEqual(snapshot)
})

test('加载失败不得写入空默认，重试成功后恢复', async () => {
  const store = createStore()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let failed = true
  let version = 1
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: { getGlobalExecutionPreferences: async () => {
    if (failed) throw new Error('offline')
    return { preferences: {}, updatedAt: version }
  } } } })
  try {
    await store.set(loadExecutionAtom)
    expect(store.get(executionStateAtom)?.error).toBe('offline')
    expect(store.get(executionStateAtom)?.snapshot).toBeUndefined()
    failed = false
    await store.set(loadExecutionAtom, true)
    expect(store.get(executionStateAtom)?.snapshot?.updatedAt).toBe(1)
    version = 2
    await store.set(loadExecutionAtom)
    expect(store.get(executionStateAtom)?.snapshot?.updatedAt).toBe(1)
    store.set(coreCatalogRevisionAtom, n => n + 1)
    await store.set(loadExecutionAtom)
    expect(store.get(executionStateAtom)?.snapshot?.updatedAt).toBe(2)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
