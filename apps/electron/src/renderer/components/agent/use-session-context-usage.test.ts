import { afterEach, expect, test } from 'bun:test'
import * as React from 'react'
import { createStore } from 'jotai'
import { coreTargetsAtom } from '../../atoms/core-target-atoms'
import { applyAgentEvent, agentStreamingStatesAtom, type AgentStreamState } from '../../atoms/agent-atoms'
import type { CoreTargetsSnapshot } from '../../../types/settings'
import type { AgentContextUsageSnapshot } from '@profer/shared'
import { useSessionContextUsage } from './use-session-context-usage'

// Actual React hook + real Jotai store; only scheduling is controlled (no module mocks).
function harness<T>(renderHook: () => T, store: ReturnType<typeof createStore>) {
  const internals = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: { ReactCurrentDispatcher: { current: unknown } } }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
  const slots: unknown[] = []
  const effects: Array<{ deps: readonly unknown[]; cleanup?: () => void }> = []
  let cursor = 0
  let pending: Array<() => void> = []
  const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  function useReducer(reducer: (state: unknown, action: unknown) => unknown, initial: unknown, init?: (value: unknown) => unknown) {
    const index = cursor++
    if (!(index in slots)) slots[index] = init ? init(initial) : initial
    return [slots[index], (action: unknown) => { slots[index] = reducer(slots[index], action) }]
  }
  const dispatcher = {
    useContext: () => store,
    useReducer,
    useState: (initial: unknown) => useReducer((value, action) => typeof action === 'function' ? action(value) : action, initial, value => typeof value === 'function' ? value() : value),
    useRef: (initial: unknown) => { const index = cursor++; return slots[index] ??= { current: initial } },
    useMemo: (create: () => unknown, deps: readonly unknown[]) => {
      const index = cursor++
      const previous = slots[index] as { deps: readonly unknown[]; value: unknown } | undefined
      if (!previous || !same(previous.deps, deps)) slots[index] = { deps, value: create() }
      return (slots[index] as { value: unknown }).value
    },
    useCallback: (callback: unknown) => { cursor++; return callback },
    useDebugValue: () => {},
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      const index = cursor++
      const prior = effects[index]
      if (!prior || !same(prior.deps, deps)) pending.push(() => {
        prior?.cleanup?.()
        const cleanup = effect()
        effects[index] = { deps, ...(cleanup ? { cleanup } : {}) }
      })
    },
  }
  return {
    render() {
      cursor = 0; pending = []
      const previous = internals.ReactCurrentDispatcher.current
      internals.ReactCurrentDispatcher.current = dispatcher
      let result: T
      try { result = renderHook() } finally { internals.ReactCurrentDispatcher.current = previous }
      pending.forEach(effect => effect())
      return result
    },
    unmount() { effects.forEach(effect => effect?.cleanup?.()) },
  }
}

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => { if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else Reflect.deleteProperty(globalThis, 'window') })
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
function target(id = 'remote-a', coreId = 'core-a', generation = 1): CoreTargetsSnapshot {
  return { currentId: id, generation, targets: [{ id, coreId, name: id, kind: id === 'local' ? 'local' : 'remote', status: 'connected', executionOwner: 'core', capabilities: ['sessions.read'] }] }
}
function snapshot(patch: object = {}) { return { coreId: 'core-a', sessionId: 's', runId: 'r', startedAt: 100, inputTokens: 42, usageUpdatedAt: 150, contextWindow: 200000, ...patch } }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(route = target(), initial?: Partial<AgentStreamState>) {
  const store = createStore(); store.set(coreTargetsAtom, route)
  let sessionId = route.currentId === 'local' ? 's' : `core:${encodeURIComponent(route.targets[0]!.coreId!)}:s`
  let calls: string[] = []
  let read: (id: string) => Promise<AgentContextUsageSnapshot | null> = async () => snapshot({ coreId: route.targets[0]?.coreId })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: { getAgentContextUsageSnapshot: (id: string) => { calls.push(id); return read(id) } } } })
  const setLive = (patch?: Partial<AgentStreamState>) => store.set(agentStreamingStatesAtom, new Map(patch ? [[sessionId, { content: '', toolActivities: [], running: false, ...patch }]] : []))
  setLive(initial)
  const create = () => harness(() => useSessionContextUsage(sessionId, store.get(agentStreamingStatesAtom).get(sessionId)), store)
  return { store, calls, setLive, create, setRead: (next: typeof read) => { read = next }, setSession: (id: string) => { sessionId = id } }
}

for (const id of ['remote-a', 'local']) test(`actual hook reads ${id} Core snapshot and re-reads after refresh`, async () => {
  const f = fixture(target(id)); let hook = f.create()
  try {
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()).toMatchObject(snapshot())
    expect(f.calls).toEqual([id === 'local' ? 's' : 'core:core-a:s'])
    hook.unmount(); hook = f.create()
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()?.inputTokens).toBe(42)
    expect(f.calls).toHaveLength(2)
  } finally { hook.unmount() }
})

test('legacy local retains anonymous live readings and saved snapshot recovery', async () => {
  const f = fixture({ currentId: 'local', generation: 0, targets: [{ id: 'local', name: 'legacy', kind: 'local', status: 'disconnected', executionOwner: 'legacy' }] }, { inputTokens: 11 })
  const hook = f.create()
  try {
    expect(hook.render()?.inputTokens).toBe(11); await tick(); expect(f.calls).toHaveLength(0)
    f.setLive(); hook.render(); await tick()
    expect(hook.render()?.inputTokens).toBe(42)
  } finally { hook.unmount() }
})

test('Core does not trust anonymous desktop/optimistic live usage; routed snapshot refreshes on live update', async () => {
  const f = fixture(target(), { running: true, runId: 'r', startedAt: 100, inputTokens: 999, usageUpdatedAt: 150 })
  const hook = f.create()
  try {
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()?.inputTokens).toBe(42)
    f.setLive({ running: true, runId: 'r', startedAt: 100, inputTokens: 63, usageUpdatedAt: 200 })
    f.setRead(async () => snapshot({ inputTokens: 63, usageUpdatedAt: 200 }))
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()?.inputTokens).toBe(63)
    expect(f.calls).toHaveLength(2)
  } finally { hook.unmount() }
})

for (const bad of [
  { coreId: 'other' }, { sessionId: 'other' }, { runId: '' }, { startedAt: 0 },
  { runId: undefined }, { coreId: undefined }, { inputTokens: -1 }, { inputTokens: 1.5 },
]) test(`Core rejects invalid snapshot identity/reading ${JSON.stringify(bad)}`, async () => {
  const f = fixture(); f.setRead(async () => snapshot(bad)); const hook = f.create()
  try { hook.render(); await tick(); expect(hook.render()).toBeNull(); expect(f.calls).toHaveLength(1) } finally { hook.unmount() }
})

test('Core IPC rejection stays hidden, never falls back to anonymous desktop live usage', async () => {
  const f = fixture(target('local'), { inputTokens: 77 })
  f.setRead(async () => { throw new Error('Core disconnected') }); const hook = f.create()
  try { hook.render(); await tick(); expect(hook.render()).toBeNull(); expect(f.calls).toEqual(['s']) } finally { hook.unmount() }
})

test('target switch with same raw ID rejects late response before React render; new Core can recover', async () => {
  const f = fixture(); const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise)
  const hook = f.create()
  try {
    hook.render(); await tick()
    f.store.set(coreTargetsAtom, target('remote-b', 'core-b', 2))
    pending.resolve(snapshot()); await tick()
    f.setSession('core:core-b:s'); f.setRead(async () => snapshot({ coreId: 'core-b', inputTokens: 20 }))
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()?.inputTokens).toBe(20)
  } finally { hook.unmount() }
})

test('same target reconnect generation invalidates saved response, even switching away/back before render', async () => {
  const f = fixture(); const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise)
  const hook = f.create()
  try {
    hook.render(); await tick()
    f.store.set(coreTargetsAtom, target('remote-a', 'core-a', 3))
    pending.resolve(snapshot()); await tick()
    f.setRead(async () => null)
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    expect(f.calls).toHaveLength(2)
  } finally { hook.unmount() }
})

test('new live store reading before render invalidates in-flight snapshot; older snapshot cannot mask newer live', async () => {
  const f = fixture(); const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise)
  const hook = f.create()
  try {
    hook.render(); await tick()
    f.setLive({ running: true, runId: 'r', startedAt: 100, inputTokens: 80, usageUpdatedAt: 300 })
    pending.resolve(snapshot()); await tick()
    f.setRead(async () => snapshot())
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    f.setLive({ running: true, runId: 'r', startedAt: 100, inputTokens: 90, usageUpdatedAt: 400 })
    f.setRead(async () => snapshot({ inputTokens: 90, usageUpdatedAt: 400 }))
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(90)
  } finally { hook.unmount() }
})

for (const bad of [{ runId: 'old' }, { startedAt: 99 }]) test(`snapshot cannot cross current run identity ${JSON.stringify(bad)}`, async () => {
  const f = fixture(target(), { running: true, runId: 'r', startedAt: 100 }); f.setRead(async () => snapshot(bad)); const hook = f.create()
  try { hook.render(); await tick(); expect(hook.render()).toBeNull(); expect(f.calls).toHaveLength(1) } finally { hook.unmount() }
})

test('actual compact transition discards pre-boundary reading and keeps null hidden until fresh measurement', async () => {
  const f = fixture(target(), { runId: 'r', startedAt: 100 }); const hook = f.create()
  try {
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    f.setLive({ runId: 'r', startedAt: 100, running: true, isCompacting: true })
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    f.setRead(async () => null)
    f.setLive({ runId: 'r', startedAt: 100, running: true, isCompacting: false })
    hook.render(); await tick(); expect(hook.render()).toBeNull()
    f.setRead(async () => snapshot({ inputTokens: 12, usageUpdatedAt: 250 }))
    f.setLive({ runId: 'r', startedAt: 100, running: true, inputTokens: 12, usageUpdatedAt: 250 })
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(12)
  } finally { hook.unmount() }
})

test('session change and unmount cancel late reading publication', async () => {
  const f = fixture(); const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise); const hook = f.create()
  hook.render(); await tick(); f.setSession('core:core-a:other'); f.setRead(async () => null)
  expect(hook.render()).toBeNull(); pending.resolve(snapshot()); await tick()
  expect(hook.render()).toBeNull(); hook.unmount()
})

for (const local of [false, true]) test(`disconnected ${local ? 'local' : 'remote'} Core hides saved data without invoking desktop`, async () => {
  const route = target(local ? 'local' : 'remote-a')
  const f = fixture(route); const hook = f.create()
  try {
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    f.store.set(coreTargetsAtom, { ...route, targets: route.targets.map(item => ({ ...item, status: 'disconnected' as const })) })
    expect(hook.render()).toBeNull(); await tick(); expect(f.calls).toHaveLength(1)
  } finally { hook.unmount() }
})

for (const sessionId of ['s', 'core:other:s']) test(`remote rejects non-current session namespace ${sessionId}`, async () => {
  const f = fixture(); f.setSession(sessionId); const hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(f.calls).toHaveLength(0) } finally { hook.unmount() }
})

test('optimistic Core run without confirmed run ID cannot inherit previous-run snapshot', async () => {
  const f = fixture(target(), { running: true, startedAt: 200, inputTokens: 999 }); const hook = f.create()
  try { hook.render(); await tick(); expect(hook.render()).toBeNull(); expect(f.calls).toHaveLength(1) } finally { hook.unmount() }
})

test('compact boundary in live store before React render rejects old in-flight result', async () => {
  const f = fixture(target(), { runId: 'r', startedAt: 100, inputTokens: 42, usageUpdatedAt: 150 })
  const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise); const hook = f.create()
  try {
    hook.render(); f.setLive({ runId: 'r', startedAt: 100, isCompacting: false })
    pending.resolve(snapshot()); await tick(); f.setRead(async () => null)
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
  } finally { hook.unmount() }
})

test('synchronous old-host read error stays hidden and unmount cancels pending read', async () => {
  const f = fixture(); f.setRead(() => { throw new Error('host unavailable') }); let hook = f.create()
  expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull(); hook.unmount()
  const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise); hook = f.create()
  hook.render(); hook.unmount(); pending.resolve(snapshot()); await tick()
  // A fresh mount does not inherit an unmounted request's result.
  f.setRead(async () => null); hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull() } finally { hook.unmount() }
})

test('missing Core identity fails closed and does not issue anonymous reads', async () => {
  const route = target('local'); delete route.targets[0]!.coreId
  const f = fixture(route, { inputTokens: 77 }); const hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(f.calls).toHaveLength(0) } finally { hook.unmount() }
})

test('a newer run in store before render rejects an old-run in-flight reading', async () => {
  const f = fixture(target(), { running: true, runId: 'r', startedAt: 100 })
  const pending = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => pending.promise); const hook = f.create()
  try {
    hook.render(); f.setLive({ running: true, runId: 'next', startedAt: 200 })
    pending.resolve(snapshot()); await tick(); f.setRead(async () => snapshot())
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    f.setLive({ running: true, runId: 'next', startedAt: 200, inputTokens: 12, usageUpdatedAt: 250 })
    f.setRead(async () => snapshot({ runId: 'next', startedAt: 200, inputTokens: 12, usageUpdatedAt: 250 }))
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(12)
  } finally { hook.unmount() }
})

test('completed Core state without run identity re-reads the trusted persisted snapshot', async () => {
  const f = fixture(target(), { running: false, inputTokens: 42, usageUpdatedAt: 150 }); const hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(hook.render()?.inputTokens).toBe(42) } finally { hook.unmount() }
})


test('managed local disconnect removes identity/capabilities but never enables anonymous live fallback', async () => {
  const first = target('local'); const f = fixture(first, { inputTokens: 808 }); const hook = f.create()
  try {
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    f.store.set(coreTargetsAtom, { currentId: 'local', generation: first.generation, targets: [{ id: 'local', kind: 'local', name: 'Core', status: 'disconnected', executionOwner: 'core' }] })
    expect(hook.render()).toBeNull(); await tick(); expect(f.calls).toHaveLength(1)
  } finally { hook.unmount() }
})

for (const marker of [undefined, 'core'] as const) test(`local startup without identity does not guess legacy (${marker})`, async () => {
  const f = fixture({ currentId: 'local', generation: 0, targets: [{ id: 'local', kind: 'local', name: 'starting', status: 'disconnected', executionOwner: marker }] }, { inputTokens: 808 })
  const hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(f.calls).toHaveLength(0) } finally { hook.unmount() }
})

for (const saved of [false, true]) test(`real reducer compact ABA before render invalidates ${saved ? 'saved' : 'pending'} pre-boundary reading`, async () => {
  const f = fixture(target(), { running: true, runId: 'r', startedAt: 100, isCompacting: false })
  const old = deferred<AgentContextUsageSnapshot | null>(); f.setRead(saved ? async () => snapshot() : () => old.promise)
  const hook = f.create()
  try {
    hook.render(); await tick(); if (saved) expect(hook.render()?.inputTokens).toBe(42)
    const id = 'core:core-a:s'
    for (const type of ['compacting', 'compact_complete'] as const) f.store.set(agentStreamingStatesAtom, prev => new Map(prev).set(id, applyAgentEvent(prev.get(id)!, { type })))
    f.setRead(async () => null); old.resolve(snapshot()); await tick()
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    expect(f.calls).toHaveLength(2)
    f.setRead(async () => snapshot({ inputTokens: 12, usageUpdatedAt: 250 }))
    f.store.set(agentStreamingStatesAtom, prev => new Map(prev).set(id, applyAgentEvent(prev.get(id)!, { type: 'usage_update', usage: { inputTokens: 12 }, snapshot: snapshot({ inputTokens: 12, usageUpdatedAt: 250 }) })))
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(12)
  } finally { hook.unmount() }
})

test('compaction watermark invalidates pending read across stream cleanup and identical run reconstruction', async () => {
  const live = { running: true, runId: 'r', startedAt: 100, isCompacting: false }
  const f = fixture(target(), live); const old = deferred<AgentContextUsageSnapshot | null>(); f.setRead(() => old.promise)
  const hook = f.create()
  try {
    hook.render(); const id = 'core:core-a:s'
    f.store.set(agentStreamingStatesAtom, previous => new Map(previous).set(id, applyAgentEvent(previous.get(id)!, { type: 'compact_complete' })))
    f.setLive(); f.setLive(live)
    f.setRead(async () => null); old.resolve(snapshot()); await tick()
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull()
    expect(f.calls).toHaveLength(2)
  } finally { hook.unmount() }
})

test('real failed/skipped compact before render does not invalidate or fabricate previous reading', async () => {
  const f = fixture(target(), { running: true, runId: 'r', startedAt: 100, isCompacting: false }); const old = deferred<AgentContextUsageSnapshot | null>()
  f.setRead(() => old.promise); const hook = f.create()
  try {
    hook.render(); const id = 'core:core-a:s'
    for (const type of ['compacting', 'compact_failed'] as const) f.store.set(agentStreamingStatesAtom, prev => new Map(prev).set(id, applyAgentEvent(prev.get(id)!, { type })))
    old.resolve(snapshot()); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    expect(f.calls).toHaveLength(1)
  } finally { hook.unmount() }
})

test('same Core endpoint/client generation replacement refreshes saved reading without text activity', async () => {
  const first = target(); first.targets[0]!.selectedEndpointId = 'primary'
  const f = fixture(first); const hook = f.create()
  try {
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    f.setRead(async () => snapshot({ inputTokens: 80, usageUpdatedAt: 250 }))
    f.store.set(coreTargetsAtom, { ...first, generation: first.generation + 1, targets: [{ ...first.targets[0]!, selectedEndpointId: 'secondary' }] })
    expect(hook.render()).toBeNull(); await tick(); expect(hook.render()?.inputTokens).toBe(80)
    expect(f.calls).toHaveLength(2)
  } finally { hook.unmount() }
})

test('unknown local ownership with no live usage cannot read a desktop saved snapshot', async () => {
  const f = fixture({ currentId: 'local', generation: 0, targets: [{ id: 'local', name: 'unresolved', kind: 'local', status: 'disconnected' }] })
  const hook = f.create()
  try { expect(hook.render()).toBeNull(); await tick(); expect(hook.render()).toBeNull(); expect(f.calls).toHaveLength(0) } finally { hook.unmount() }
})

// 真实故障：同一轮读数在 Core 持久化侧与桌面事件侧各打一次墙钟（相差 1ms），
// 旧逻辑把它当成「过期快照」丢掉，上下文用量按钮在跑完一轮后永远不出现。
test('同一份读数只差墙钟（Core 持久化 vs 桌面事件）时仍采纳，不因 1ms 差值隐藏按钮', async () => {
  const f = fixture(target(), { running: false, runId: 'r', startedAt: 100, inputTokens: 42, usageUpdatedAt: 151 })
  const hook = f.create()
  try {
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()?.inputTokens).toBe(42)
    expect(f.calls).toHaveLength(1)
  } finally { hook.unmount() }
})

test('读数不同（token 变化）时仍按时间戳判新旧，不让旧快照覆盖更新的实时读数', async () => {
  const f = fixture(target(), { running: false, runId: 'r', startedAt: 100, inputTokens: 80, usageUpdatedAt: 151 })
  const hook = f.create()
  try {
    expect(hook.render()).toBeNull(); await tick()
    expect(hook.render()).toBeNull()
  } finally { hook.unmount() }
})
