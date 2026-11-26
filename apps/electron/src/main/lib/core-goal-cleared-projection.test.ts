import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from 'jotai/vanilla'
import { AGENT_IPC_CHANNELS as C, type AgentGoalEvent, type AgentGoalState } from '@profer/shared'
import { agentGoalAtomFamily, goalHistoryAtomFamily, hydrateAgentGoalsAtom, mergeAgentGoalAtom } from '../../renderer/atoms/goal-atoms'
import type { CoreRecoverySnapshot, CoreWebSocket } from './core-client'

const goal = (patch: Partial<AgentGoalState> = {}): AgentGoalState => ({
  id: 'goal-a', sessionId: 'same-session', goal: 'bridge fixture', status: 'paused',
  iteration: 2, consecutiveFailures: 0, startedAt: 100, updatedAt: 200, revision: 2,
  limits: { maxIterations: 20, maxConsecutiveFailures: 3 },
  contract: { verification: 'fixture observation only' },
  history: [{ iteration: 1, startedAt: 100, finishedAt: 150, status: 'continue', summary: 'fixture', evidence: ['fixture-only'] }],
  ...patch,
})
const cleared = (patch: Partial<AgentGoalState> = {}) => goal({
  revision: 3, updatedAt: 300, status: 'stopped', reasonCode: 'cleared', stopReason: 'cleared',
  reasonDetail: '用户清除', lastSummary: 'archived', lastEvidence: ['fixture-only'],
  lifecycle: [{ id: 'lifecycle-a', goalId: 'goal-a', sessionId: 'same-session', runId: 'run-a', from: 'paused', to: 'cleared', reason: 'cleared', revision: 3, at: 300 }],
  ...patch,
})
const snapshot = (goals: AgentGoalState[] = []): CoreRecoverySnapshot => ({ sessions: [], goals, automations: [], delegations: [], pending: [], cursor: 'fixture:0' })
let nextSnapshot = snapshot()
const sockets: FakeSocket[] = []
// Only transport is fake. CoreClient framing, recovery, target listener and renderer merge are real.
class FakeSocket implements CoreWebSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  constructor(readonly url: string) {
    sockets.push(this)
    queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
  }
  frame(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
  goal(state: AgentGoalState) { this.frame({ kind: 'agent_event', sessionId: state.sessionId, payload: { kind: 'profer_event', event: { type: 'goal_state', sessionId: state.sessionId, state } } }) }
  send(raw: string) {
    const command = JSON.parse(raw)
    if (command.type === 'ping') { queueMicrotask(() => this.frame({ kind: 'pong' })); return }
    if (!['core_snapshot', 'resume_agent_events', 'register_desktop_host'].includes(command.type)) throw new Error(`Unexpected fake command: ${command.type}`)
    const data = command.type === 'core_snapshot' ? nextSnapshot
      : command.type === 'resume_agent_events' ? { requiresSnapshot: true, latestEventId: nextSnapshot.cursor, snapshot: nextSnapshot, replayed: 0 } : {}
    queueMicrotask(() => this.frame({ kind: 'command_result', commandId: command._cmdId, ok: true, data }))
  }
  close() { this.readyState = 3; this.onclose?.() }
}
mock.module('ws', () => ({ default: FakeSocket }))
const { CoreClient } = await import('./core-client')
const { attachLocalCoreClient, detachLocalCoreClient, registerLocalCoreSession, setLocalCorePublisher } = await import('./core-local-bridge')
const { app, BrowserWindow, safeStorage } = await import('electron')
const root = mkdtempSync(join(tmpdir(), 'profer-goal-projection-'))
const original = { path: app.getPath, windows: BrowserWindow.getAllWindows, storage: safeStorage.isEncryptionAvailable, fetch: globalThis.fetch }
app.getPath = () => root
safeStorage.isEncryptionAvailable = () => true
const identity = (coreId: string) => ({ coreId, protocolVersion: 1, version: 'fixture', capabilities: ['agent.events.resume'] })
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input)
  if (url === 'http://core-a.invalid/identity') return Response.json(identity('core:a'))
  if (url === 'http://core-b.invalid/identity') return Response.json(identity('core:b'))
  throw new Error(`Forbidden fixture HTTP: ${url}`)
}) as typeof fetch
writeFileSync(join(root, 'core-targets.json'), JSON.stringify({ preferredId: 'local', targets: ['a', 'b'].map(id => ({
  id, name: `Core ${id}`, coreId: `core:${id}`, selectedEndpointId: id,
  endpoints: [{ id, label: 'fake', baseUrl: `http://core-${id}.invalid`, encryptedToken: Buffer.from('fixture-only').toString('base64') }],
})) }))
const service = await import('./core-target-service')
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
function renderer() {
  const store = createStore()
  const events: AgentGoalEvent[] = []
  const streams: unknown[] = []
  const publish = (channel: string, payload?: unknown) => {
    if (channel === C.GOAL_EVENT) { events.push(payload as AgentGoalEvent); store.set(mergeAgentGoalAtom, payload as AgentGoalEvent) }
    if (channel === C.STREAM_EVENT) streams.push(payload)
  }
  return { store, events, streams, publish, current: (id = 'same-session') => store.get(agentGoalAtomFamily(id)), history: (id = 'same-session') => store.get(goalHistoryAtomFamily(id)) }
}
async function local(h: ReturnType<typeof renderer>, goals: AgentGoalState[] = []) {
  nextSnapshot = snapshot(goals)
  const client = new CoreClient({ baseUrl: 'http://local.invalid', token: 'fixture-only', reconnect: false,
    fetchImpl: async () => Response.json(identity('local')), webSocketFactory: url => new FakeSocket(url) })
  setLocalCorePublisher(h.publish)
  attachLocalCoreClient(client, (channel, _id, payload) => h.publish(channel, payload))
  await client.connect()
  return { client, socket: sockets.at(-1)! }
}
function remoteWindow(h: ReturnType<typeof renderer>) {
  const window = new BrowserWindow({ show: false })
  window.webContents.isDestroyed = () => false
  window.webContents.send = h.publish
  BrowserWindow.getAllWindows = () => [window]
}
afterEach(async () => {
  detachLocalCoreClient()
  setLocalCorePublisher(() => {})
  await service.selectCoreTarget('local')
  for (const socket of sockets) socket.close()
  sockets.length = 0
  nextSnapshot = snapshot()
  BrowserWindow.getAllWindows = original.windows
})
afterAll(() => { app.getPath = original.path; safeStorage.isEncryptionAvailable = original.storage; globalThis.fetch = original.fetch; rmSync(root, { recursive: true, force: true }) })

describe('CoreClient → real bridge → Jotai cleared Goal projection', () => {
  test('local 无 handler：clear 不丢 owner/revision/历史，低版本与迟到水合不能复活', async () => {
    const h = renderer()
    const { socket } = await local(h)
    socket.goal(goal())
    socket.goal(cleared())
    expect(h.events.at(-1)).toEqual({ sessionId: 'same-session', state: cleared() })
    expect(h.current()).toBeUndefined()
    expect(h.history()).toEqual([cleared()])
    socket.goal(goal({ revision: 1, updatedAt: 999 }))
    socket.goal(goal({ revision: 99 }))
    h.store.set(hydrateAgentGoalsAtom, [goal()])
    expect(h.current()).toBeUndefined()
    expect(h.history()).toEqual([cleared()])
  })

  test('local 活跃 handler：handler 仍收到原帧，但 Goal channel 集中发布恰好一次', async () => {
    const h = renderer()
    const { socket } = await local(h)
    const handled: unknown[] = []
    const release = registerLocalCoreSession('same-session', event => { handled.push(event); h.publish(C.STREAM_EVENT, event) })
    socket.goal(goal({ status: 'active', activeRunId: 'run-a' }))
    socket.goal(cleared())
    expect(handled).toHaveLength(2)
    expect(h.events).toHaveLength(2)
    expect(h.events.at(-1)?.state).toEqual(cleared())
    expect(h.streams).toHaveLength(2)
    expect(h.current()).toBeUndefined()
    expect(h.history()).toEqual([cleared()])
    release()
  })

  test('local snapshot恢复与新 Goal 替换后，旧 owner 高 revision / clear / retired连接均无效', async () => {
    const h = renderer()
    const { client, socket } = await local(h, [goal()])
    await client.refreshSnapshot()
    expect(h.current()).toEqual(goal())
    nextSnapshot = snapshot([cleared()])
    await client.refreshSnapshot()
    expect(h.current()).toBeUndefined()
    expect(h.history()).toEqual([cleared()])
    const replacement = goal({ id: 'goal-b', revision: 1, startedAt: 400, updatedAt: 400 })
    socket.goal(replacement)
    socket.goal(goal({ revision: 100, updatedAt: 900 }))
    socket.goal(cleared({ revision: 101, updatedAt: 901 }))
    nextSnapshot = snapshot([goal({ revision: 102 })])
    await client.refreshSnapshot()
    expect(h.current()).toEqual(replacement)
    const count = h.events.length
    const other = await local(h)
    socket.goal(goal({ id: 'retired', startedAt: 999 }))
    expect(h.events).toHaveLength(count)
    other.socket.close()
    other.socket.goal(goal({ id: 'disconnected', startedAt: 1000 }))
    expect(h.events).toHaveLength(count)
    client.close()
  })

  test('remote 实际 target listener：clear 完整归档，snapshot 与 live 同路，只 namespace session 身份', async () => {
    const h = renderer(); remoteWindow(h)
    nextSnapshot = snapshot([goal()])
    await service.selectCoreTarget('a'); await flush()
    const client = service.getActiveCoreClient()!
    const socket = sockets.at(-1)!
    const id = service.namespaceCoreSessionId('same-session', 'core:a')
    expect(h.current(id)).toEqual({ ...goal(), sessionId: id })
    socket.goal(cleared())
    const projected = { ...cleared(), sessionId: id, lifecycle: cleared().lifecycle!.map(item => ({ ...item, sessionId: id })) }
    expect(h.events.at(-1)).toEqual({ sessionId: id, state: projected })
    expect(h.current(id)).toBeUndefined()
    expect(h.history(id)).toEqual([projected])
    nextSnapshot = snapshot([goal({ revision: 99 })]); await client.refreshSnapshot()
    expect(h.current(id)).toBeUndefined()
    const replacement = goal({ id: 'goal-b', revision: 1, startedAt: 400 })
    socket.goal(replacement)
    socket.goal(cleared({ revision: 100 }))
    expect(h.current(id)).toEqual({ ...replacement, sessionId: id })
    nextSnapshot = snapshot([cleared()]); await client.refreshSnapshot()
    expect(h.current(id)?.id).toBe('goal-b')
    expect(h.current('same-session')).toBeUndefined()
  })

  test('remote clear快照先到仍归档；切 Core 同 raw IDs 不串，断开/切回后的旧socket不可复活', async () => {
    const h = renderer(); remoteWindow(h)
    nextSnapshot = snapshot([cleared()])
    await service.selectCoreTarget('a'); await flush()
    const a = sockets.at(-1)!
    const aId = service.namespaceCoreSessionId('same-session', 'core:a')
    expect(h.current(aId)).toBeUndefined()
    expect(h.history(aId)?.[0]).toMatchObject({ id: 'goal-a', sessionId: aId, revision: 3, reasonCode: 'cleared' })
    nextSnapshot = snapshot([goal()])
    await service.selectCoreTarget('b'); await flush()
    const b = sockets.at(-1)!
    const bId = service.namespaceCoreSessionId('same-session', 'core:b')
    expect(h.current(bId)).toEqual({ ...goal(), sessionId: bId })
    const count = h.events.length
    a.goal(goal({ id: 'late-a', startedAt: 999 }))
    expect(h.events).toHaveLength(count)
    b.close(); b.goal(goal({ id: 'late-b', startedAt: 999 }))
    expect(h.events).toHaveLength(count)
    await service.selectCoreTarget('local')
    a.goal(goal({ id: 'late-a-after-switch', startedAt: 1000 }))
    expect(h.events).toHaveLength(count)
    expect(h.current(aId)).toBeUndefined()
    expect(h.current(bId)?.id).toBe('goal-a')
  })
})
