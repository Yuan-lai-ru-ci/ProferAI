import { afterEach, expect, spyOn, test } from 'bun:test'
import * as React from 'react'
import { createStore } from 'jotai'
import { coreTargetsAtom } from '../../renderer/atoms/core-target-atoms'
import { applyAgentEvent, agentStreamingStatesAtom, type AgentStreamState } from '../../renderer/atoms/agent-atoms'
import type { CoreTargetsSnapshot } from '../../types/settings'
import type { AgentContextUsageSnapshot } from '@profer/shared'
import { useSessionContextUsage } from '../../renderer/components/agent/use-session-context-usage'

// Actual React hook + real Jotai store; only scheduling is controlled (no module mocks).
function harness<T>(renderHook: () => T, store: ReturnType<typeof createStore>, onWrite: () => void) {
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
    useState: (initial: unknown) => {
      const [value, set] = useReducer((value, action) => typeof action === 'function' ? action(value) : action, initial, value => typeof value === 'function' ? value() : value)
      return [value, (action: unknown) => { onWrite(); (set as (action: unknown) => void)(action) }]
    },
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
  return { currentId: id, generation, targets: [{ id, coreId, name: id, kind: id === 'local' ? 'local' : 'remote', status: 'connected', capabilities: ['sessions.read'] }] }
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
  let writes = 0
  const create = () => harness(() => useSessionContextUsage(sessionId, store.get(agentStreamingStatesAtom).get(sessionId)), store, () => { writes++ })
  return { store, calls, get writes() { return writes }, setLive, create, setRead: (next: typeof read) => { read = next }, setSession: (id: string) => { sessionId = id } }
}

import { CoreClient, type CoreWebSocket } from './core-client'
import { setLocalCoreClient, clearLocalCoreTargetClient, listCoreTargets, getActiveCoreClient } from './core-target-service'
import { updateLocalCoreStatus } from './core-local-service'
import { captureCoreNativeRoute } from './core-native-routing'
const identity = { coreId: 'core-a', protocolVersion: 1, version: 'fixture', capabilities: ['sessions.read'] }
class Socket implements CoreWebSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  open() { this.readyState = 1; this.onopen?.() }
  close() { this.readyState = 3; this.onclose?.() }
  send(data: string) {
    const request = JSON.parse(data)
    if (!['resume_agent_events', 'register_desktop_host'].includes(request.type)) throw new Error(`unexpected frame: ${request.type}`)
    const dataResult = request.type === 'resume_agent_events' ? { requiresSnapshot: false, latestEventId: 'fixture:1', replayed: 0 } : {}
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ kind: 'command_result', commandId: request._cmdId, ok: true, data: dataResult }) }))
  }
}
test('managed local same-client automatic WebSocket reconnect publishes a new route generation and refreshes context usage', async () => {
  const sockets: Socket[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', recoverEvents: true, reconnectDelayMs: 1,
    fetchImpl: async url => { if (new URL(url).pathname !== '/identity') throw new Error('unexpected fixture request'); return Response.json(identity) },
    webSocketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket },
  })
  const handshake = client.connect(); sockets[0]!.open(); await handshake
  updateLocalCoreStatus('running')
  setLocalCoreClient(client, identity)
  const first = listCoreTargets()
  const oldRoute = captureCoreNativeRoute('s')!
  const f = fixture(first); const hook = f.create()
  try {
    expect(first.targets[0]).toMatchObject({ executionOwner: 'core', status: 'connected' })
    hook.render(); await tick(); expect(hook.render()?.inputTokens).toBe(42)
    sockets[0]!.close(); expect(client.isConnected).toBe(false)
    for (let i = 0; i < 100 && sockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 3))
    expect(sockets).toHaveLength(2)
    const reconnect = client.connect(); sockets[1]!.open(); await reconnect
    expect(client.isConnected).toBe(true)
    expect(getActiveCoreClient()).toBe(client)
    const after = listCoreTargets()
    f.setRead(async () => snapshot({ inputTokens: 80, usageUpdatedAt: 250 }))
    f.store.set(coreTargetsAtom, after)
    let rejectedOldRoute = false
    try { oldRoute.assertCurrent() } catch { rejectedOldRoute = true }
    const immediate = hook.render()?.inputTokens ?? null
    await tick()
    expect({ before: first.generation, after: after.generation, immediate, refreshed: hook.render()?.inputTokens, reads: f.calls.length, rejectedOldRoute })
      .toEqual({ before: first.generation, after: first.generation + 1, immediate: null, refreshed: 80, reads: 2, rejectedOldRoute: true })
  } finally { hook.unmount(); clearLocalCoreTargetClient(); client.close(); updateLocalCoreStatus('starting') }
})


// Real CoreClient and its actual automatic reconnect timer; only transport/recovery frames are in memory.
class HeldSocket extends Socket {
  hold = false
  releaseRecovery?: () => void
  override send(data: string) {
    const request = JSON.parse(data)
    if (request.type === 'register_desktop_host') { queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ kind: 'command_result', commandId: request._cmdId, ok: true, data: { registered: true } }) })); return }
    if (!this.hold) return super.send(data)
    if (request.type !== 'resume_agent_events') return super.send(data)
    this.releaseRecovery = () => super.send(data)
  }
}
async function localClientFixture(holdInitial = false) {
  const sockets: HeldSocket[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', recoverEvents: true, reconnectDelayMs: 1,
    fetchImpl: async url => { if (new URL(url).pathname !== '/identity') throw new Error('unexpected fixture request'); return Response.json(identity) },
    webSocketFactory: () => { const socket = new HeldSocket(); socket.hold = true; sockets.push(socket); return socket },
  })
  const handshake = client.connect(); sockets[0]!.hold = holdInitial; sockets[0]!.open()
  if (!holdInitial) await handshake; else await tick()
  updateLocalCoreStatus('running')
  setLocalCoreClient(client, identity)
  return { client, sockets, handshake, close() { clearLocalCoreTargetClient(); client.close(); updateLocalCoreStatus('starting') } }
}
for (const mode of ['managed', 'independent'] as const) test(`${mode} injected actual client: recovery gates status; two automatic socket replacements each advance exactly once`, async () => {
  const previousMode = process.env.PROFER_LOCAL_CORE_MODE
  process.env.PROFER_LOCAL_CORE_MODE = mode
  const f = await localClientFixture()
  const statuses: string[] = []
  const unsubscribe = f.client.addStatusListener(status => statuses.push(status))
  try {
    const before = listCoreTargets()
    expect(f.client.connectionStatus).toBe('open')
    setLocalCoreClient(f.client, identity)
    expect(listCoreTargets().generation).toBe(before.generation)
    for (let cycle = 1; cycle <= 2; cycle++) {
      const oldSocket = f.sockets.at(-1)!
      oldSocket.close(); await tick()
      expect(f.client.connectionStatus).toBe('closed')
      expect(listCoreTargets().generation).toBe(before.generation + cycle - 1)
      expect(listCoreTargets().targets[0]?.status).toBe('error')
      for (let i = 0; i < 100 && f.sockets.length < cycle + 1; i++) await new Promise(resolve => setTimeout(resolve, 3))
      expect(f.sockets).toHaveLength(cycle + 1)
      const newSocket = f.sockets.at(-1)!
      const reconnect = f.client.connect(); newSocket.open(); await tick()
      expect(f.client.isConnected).toBe(true) // socket open is not authoritative recovered status
      expect(f.client.connectionStatus).toBe('connecting')
      expect(listCoreTargets().targets[0]?.status).toBe('disconnected')
      expect(listCoreTargets().generation).toBe(before.generation + cycle - 1)
      setLocalCoreClient(f.client, identity)
      expect(listCoreTargets().targets[0]?.status).toBe('disconnected')
      expect(listCoreTargets().generation).toBe(before.generation + cycle - 1)
      expect(newSocket).not.toBe(oldSocket)
      expect(newSocket.releaseRecovery).toBeFunction()
      newSocket.releaseRecovery!(); await reconnect
      expect(f.client.connectionStatus).toBe('open')
      expect(listCoreTargets().targets[0]?.status).toBe('connected')
      expect(listCoreTargets().generation).toBe(before.generation + cycle)
      newSocket.open(); oldSocket.close(); await tick()
      expect(listCoreTargets().generation).toBe(before.generation + cycle)
      expect(listCoreTargets().targets[0]?.status).toBe('connected')
    }
    expect(statuses).toEqual(['closed', 'connecting', 'open', 'closed', 'connecting', 'open'])
  } finally {
    unsubscribe(); f.close()
    if (previousMode === undefined) delete process.env.PROFER_LOCAL_CORE_MODE; else process.env.PROFER_LOCAL_CORE_MODE = previousMode
  }
})

test('initial in-progress actual client injection is disconnected until recovery finishes', async () => {
  const f = await localClientFixture(true)
  try {
    expect(f.client.isConnected).toBe(true)
    const initial = listCoreTargets()
    expect(initial.targets[0]?.status).toBe('disconnected')
    expect(f.client.connectionStatus).toBe('connecting')
    f.sockets[0]!.releaseRecovery!(); await f.handshake
    expect(listCoreTargets().targets[0]?.status).toBe('connected')
    expect(listCoreTargets().generation).toBe(initial.generation + 1)
  } finally { f.close(); await f.handshake.catch(() => {}) }
})


import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { app } from 'electron'

class PublishFailureSocket implements CoreWebSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  open() { this.readyState = 1; this.onopen?.() }
  close() { this.readyState = 3; this.onclose?.() }
  send(raw: string) {
    const command = JSON.parse(raw)
    if (!['resume_agent_events', 'register_desktop_host'].includes(command.type)) throw new Error('Unexpected fixture command')
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ kind: 'command_result', commandId: command._cmdId, ok: true, data: { requiresSnapshot: false, latestEventId: '0', replayed: 0 } }) }))
  }
}

test('failure publishing a local close snapshot cannot suppress other subscribers or automatic recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'reopen-review-fixture-'))
  // All reads from app.getPath go to an empty fixture directory, never a real catalog.
  const paths = spyOn(app, 'getPath').mockReturnValue(directory)
  const catalog = join(directory, 'core-targets.json')
  const healthyCatalog = JSON.stringify({ preferredId: 'local', targets: [] })
  const sockets: PublishFailureSocket[] = [], laterStatuses: string[] = []
  const identity = { coreId: 'fixture', protocolVersion: 1, version: 'fixture', capabilities: ['sessions.read'] }
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', recoverEvents: true, reconnectDelayMs: 1,
    fetchImpl: async url => {
      if (new URL(url).pathname !== '/identity') throw new Error('Unexpected fixture request')
      return Response.json(identity)
    }, webSocketFactory: () => { const socket = new PublishFailureSocket(); sockets.push(socket); return socket },
  })
  try {
    writeFileSync(catalog, healthyCatalog)
    const handshake = client.connect(); sockets[0]!.open(); await handshake
    updateLocalCoreStatus('running'); setLocalCoreClient(client, identity)
    const initial = listCoreTargets()
    const off = client.addStatusListener(status => laterStatuses.push(status))
    let escaped: unknown
    try {
      writeFileSync(catalog, '{')
      try { sockets[0]!.close() } catch (error) { escaped = error }
      writeFileSync(catalog, healthyCatalog)
      for (let i = 0; i < 30 && sockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 3))
      if (sockets[1]) { const reopened = client.connect(); sockets[1].open(); await reopened }
      expect({ escaped: escaped instanceof Error ? escaped.name : escaped, laterStatuses, socketCount: sockets.length,
        status: listCoreTargets().targets[0]?.status, generationDelta: listCoreTargets().generation - initial.generation,
      }).toEqual({ escaped: undefined, laterStatuses: ['closed', 'connecting', 'open'], socketCount: 2, status: 'connected', generationDelta: 1 })
    } finally { off() }
  } finally {
    writeFileSync(catalog, healthyCatalog)
    clearLocalCoreTargetClient(); client.close(); updateLocalCoreStatus('starting'); paths.mockRestore(); rmSync(directory, { recursive: true, force: true })
  }
})
