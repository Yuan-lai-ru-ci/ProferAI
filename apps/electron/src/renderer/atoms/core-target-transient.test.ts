import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { coreTargetsAtom, coreTargetsLoadedAtom, coreTargetTransient } from './core-target-atoms'

test('首份快照之前默认状态是启动中，不是未连接', () => {
  const store = createStore()
  const snapshot = store.get(coreTargetsAtom)
  expect(snapshot.targets[0]?.status).toBe('starting')
  expect(store.get(coreTargetsLoadedAtom)).toBe(false)
})

test('starting/connecting 是中间态，其余状态不是', () => {
  expect(coreTargetTransient('starting')).toBe(true)
  expect(coreTargetTransient('connecting')).toBe(true)
  expect(coreTargetTransient('connected')).toBe(false)
  expect(coreTargetTransient('disconnected')).toBe(false)
  expect(coreTargetTransient('error')).toBe(false)
  expect(coreTargetTransient(undefined)).toBe(false)
})