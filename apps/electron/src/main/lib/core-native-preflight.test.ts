import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron' // intercepted by the repository Bun preload
import { CoreClient, type CoreWebSocket } from './core-client'
import { clearLocalCoreTargetClient, listCoreTargets, setLocalCoreClient } from './core-target-service'
import { updateLocalCoreStatus } from './core-local-service'
import { invokeCoreNative } from './core-native-routing'

class Socket implements CoreWebSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  holdRecovery = false
  releaseRecovery?: () => void
  readonly writes: unknown[] = []
  open() { this.readyState = 1; this.onopen?.() }
  close() { this.readyState = 3; this.onclose?.() }
  send(raw: string) {
    const command = JSON.parse(raw)
    const reply = (data?: unknown) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ kind: 'command_result', commandId: command._cmdId, ok: true, data }) }))
    switch (command.type) {
      case 'register_desktop_host': return reply({ registered: true })
      case 'resume_agent_events': {
        const recovered = () => reply({ requiresSnapshot: false, latestEventId: '0', replayed: 0 })
        if (this.holdRecovery) this.releaseRecovery = recovered
        else recovered()
        return
      }
      case 'native_snapshot': return reply({ sessionId: 's', revision: 'fixture-revision', messages: [] })
      case 'native_operation': this.writes.push({ operation: command.operation, sessionId: command.sessionId }); return reply()
      default: throw new Error('Unexpected fixture command')
    }
  }
}
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

test('old-generation native mutation is not sent on a recovered socket when the result would be rejected as stale', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'reopen-native-fixture-'))
  const paths = spyOn(app, 'getPath').mockReturnValue(directory)
  const sockets: Socket[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', recoverEvents: true, reconnectDelayMs: 5000,
    fetchImpl: async url => {
      if (new URL(url).pathname !== '/identity') throw new Error('Unexpected fixture request')
      return Response.json({ coreId: 'fixture', protocolVersion: 1, version: 'fixture', capabilities: [] })
    },
    webSocketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket },
  })
  try {
    const connected = client.connect(); sockets[0]!.open(); await connected
    updateLocalCoreStatus('running'); setLocalCoreClient(client); await tick()
    const initial = listCoreTargets()
    sockets[0]!.close()
    const reconnect = client.connect()
    sockets[1]!.holdRecovery = true; sockets[1]!.open(); await tick()
    expect(listCoreTargets()).toMatchObject({ generation: initial.generation, targets: [{ status: 'disconnected' }] })
    // Exercise the same native helper used by the rewind-execute IPC, with no real Core.
    const resolution = invokeCoreNative('s', 'rewind_execute', { planId: 'fixture-plan', expectedRevision: { session: 1, files: 1, state: 1 } })
      .then(() => 'accepted', error => error instanceof Error ? error.message : String(error))
    await tick()
    expect(sockets[1]!.writes).toEqual([])
    sockets[1]!.releaseRecovery!(); await reconnect
    expect(listCoreTargets().generation).toBe(initial.generation + 1)
    expect(await resolution).toContain('Core 已切换')
    expect(sockets[1]!.writes).toEqual([])
  } finally {
    clearLocalCoreTargetClient(); client.close(); updateLocalCoreStatus('starting'); paths.mockRestore(); rmSync(directory, { recursive: true, force: true })
  }
})

// Extra matrix keeps the original R fixture above intact (imports normalized only).
import { readFileSync } from 'node:fs'
import * as targets from './core-target-service'
import { captureCoreNativeRoute, forkCoreNative } from './core-native-routing'
import { AGENT_IPC_CHANNELS } from '@profer/shared'

class MatrixSocket extends Socket {
  readonly frames: Array<{ type: string; sessionId: string; operation?: string; input?: Record<string, unknown> }> = []
  holdNative = false
  holdOperations = false
  releaseNative?: () => void
  override send(raw: string) {
    const command = JSON.parse(raw)
    if (command.type !== 'native_snapshot' && command.type !== 'native_operation') return super.send(raw)
    this.frames.push(command)
    const data = command.type === 'native_snapshot'
      ? { sessionId: 's', revision: 'fixture-revision', messages: [] }
      : command.operation === 'fork' ? { id: 'forked', parentSessionId: 's' } : { sessionId: 's' }
    const reply = () => queueMicrotask(() => {
      this.onmessage?.({ data: JSON.stringify({ kind: 'command_result', commandId: command._cmdId, ok: true, data }) })
    })
    if (this.holdNative || (this.holdOperations && command.type === 'native_operation')) this.releaseNative = reply
    else reply()
  }
}

/** Execute the exact current IPC callback, not a handwritten copy of its native call. */
function directNativeIpc(kind: 'usage' | 'pi') {
  const source = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  const start = source.indexOf(kind === 'usage'
    ? '  ipcMain.handle(AGENT_IPC_CHANNELS.GET_CONTEXT_USAGE_SNAPSHOT,'
    : '  ipcMain.handle(\n    AGENT_IPC_CHANNELS.HAS_PI_FORK_ENTRY,')
  const end = source.indexOf(kind === 'usage' ? '\n  })' : '\n  )', start)
  if (start < 0 || end < start) throw new Error('Native IPC extraction boundary changed')
  let callback: ((event: unknown, id: string, messageId?: string) => Promise<unknown>) | undefined
  const deps = {
    ipcMain: { handle: (_channel: string, fn: typeof callback) => { callback = fn } },
    AGENT_IPC_CHANNELS, captureCoreNativeRoute,
    getAgentContextUsageSnapshot: () => { throw new Error('No desktop fallback expected') },
    getAgentSessionMeta: () => { throw new Error('No desktop fallback expected') },
  }
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end + (kind === 'usage' ? 5 : 4)))
  new Function(...Object.keys(deps), js)(...Object.values(deps))
  if (!callback) throw new Error('Native IPC not registered')
  const invoke = callback
  return (id: string) => invoke({}, id, 'message')
}

type NativePath = 'read' | 'write' | 'revision-write' | 'fork' | 'usage-ipc' | 'pi-ipc'
const nativePaths: NativePath[] = ['read', 'write', 'revision-write', 'fork', 'usage-ipc', 'pi-ipc']
function callNative(path: NativePath, id = 's') {
  switch (path) {
    case 'read': return invokeCoreNative(id, 'graph')
    case 'write': return invokeCoreNative(id, 'rewind_execute', { planId: 'fixture' })
    case 'revision-write': return invokeCoreNative(id, 'rewind', {})
    case 'fork': return forkCoreNative({ sessionId: id })
    case 'usage-ipc': return directNativeIpc('usage')(id)
    case 'pi-ipc': return directNativeIpc('pi')(id)
  }
}
function matrixClient(recovery = true) {
  const sockets: MatrixSocket[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', recoverEvents: recovery, reconnect: false,
    fetchImpl: async () => Response.json({ coreId: 'fixture', protocolVersion: 1, capabilities: [] }),
    webSocketFactory: () => { const socket = new MatrixSocket(); sockets.push(socket); return socket },
  })
  return { client, sockets }
}
async function localFixture(run: (client: CoreClient, sockets: MatrixSocket[]) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'native-preflight-matrix-'))
  const paths = spyOn(app, 'getPath').mockReturnValue(directory)
  const { client, sockets } = matrixClient()
  try {
    const connected = client.connect(); sockets[0]!.open(); await connected
    updateLocalCoreStatus('running'); setLocalCoreClient(client); await tick()
    await run(client, sockets)
  } finally {
    clearLocalCoreTargetClient(); client.close(); updateLocalCoreStatus('starting'); paths.mockRestore(); rmSync(directory, { recursive: true, force: true })
  }
}

for (const path of nativePaths) {
  test(`${path}: held recovery then generation advance rejects before any native frame; fresh retry is explicit only`, async () => {
    await localFixture(async (client, sockets) => {
      const generation = listCoreTargets().generation
      sockets[0]!.close()
      const reconnect = client.connect(); sockets[1]!.holdRecovery = true; sockets[1]!.open(); await tick()
      const pending = callNative(path).then(() => 'accepted', error => error.message as string)
      await tick(); expect(sockets[1]!.frames).toEqual([])
      sockets[1]!.releaseRecovery!(); await reconnect
      expect(listCoreTargets().generation).toBe(generation + 1)
      expect(await pending).toContain('Core 已切换')
      await tick(); expect(sockets[1]!.frames).toEqual([])
      await callNative(path)
      const frames = sockets[1]!.frames
      expect(frames.map(frame => frame.type)).toEqual(path === 'fork' || path === 'revision-write' ? ['native_snapshot', 'native_operation'] : ['native_operation'])
      expect(frames.every(frame => frame.sessionId === 's')).toBe(true)
      if (path === 'fork' || path === 'revision-write') expect(frames[1]!.input?.revision).toBe('fixture-revision')
    })
  })
  test(`${path}: response received after generation change still rejects and does not replay`, async () => {
    await localFixture(async (_client, sockets) => {
      const socket = sockets[0]!; socket.holdNative = true
      const pending = callNative(path).then(() => 'accepted', error => error.message as string)
      await tick(); expect(socket.frames).toHaveLength(1)
      clearLocalCoreTargetClient()
      socket.releaseNative!()
      expect(await pending).toContain('Core 已切换')
      await tick(); expect(socket.frames).toHaveLength(1)
    })
  })
}

for (const path of ['fork', 'revision-write'] as const) {
  test(`${path}: generation changes between snapshot guard and operation connect await, so no mutation frame`, async () => {
    await localFixture(async (client, sockets) => {
      const originalConnect = client.connect.bind(client)
      let calls = 0
      const connect = spyOn(client, 'connect').mockImplementation((timeout) => {
        if (++calls === 2) clearLocalCoreTargetClient()
        return originalConnect(timeout)
      })
      try {
        const pending = callNative(path).then(() => 'accepted', error => error.message as string)
        expect(await pending).toContain('Core 已切换')
        expect(sockets[0]!.frames.map(frame => frame.type)).toEqual(['native_snapshot'])
      } finally { connect.mockRestore() }
    })
  })
}

for (const path of nativePaths) {
  test(`${path}: remote route forwards raw session id and projects returned identity`, async () => {
    const { client, sockets } = matrixClient(false)
    const spies = [
      spyOn(targets, 'getCurrentCoreTargetId').mockReturnValue('remote-fixture'),
      spyOn(targets, 'currentCoreId').mockReturnValue('remote-core'),
      spyOn(targets, 'getCoreTargetGeneration').mockReturnValue(23),
      spyOn(targets, 'getActiveCoreClient').mockReturnValue(client),
    ]
    try {
      // Initially unopened: request itself initiates connect; no frame until open.
      const pending = callNative(path, targets.namespaceCoreSessionId('s', 'remote-core'))
      expect(sockets[0]!.frames).toEqual([])
      sockets[0]!.open()
      const result = await pending
      expect(sockets[0]!.frames.every(frame => frame.sessionId === 's')).toBe(true)
      expect(sockets[0]!.frames.length).toBe(path === 'fork' || path === 'revision-write' ? 2 : 1)
      if (path === 'fork') expect(result).toMatchObject({ id: targets.namespaceCoreSessionId('forked', 'remote-core'), parentSessionId: targets.namespaceCoreSessionId('s', 'remote-core') })
      else if (path === 'read' || path === 'write' || path === 'revision-write') expect(result).toMatchObject({ result: { sessionId: targets.namespaceCoreSessionId('s', 'remote-core') } })
    } finally { for (const spy of spies) spy.mockRestore(); client.close() }
  })
}

for (const path of ['fork', 'revision-write'] as const) {
  test(`${path}: successful operation response after route replacement is rejected without replay`, async () => {
    await localFixture(async (_client, sockets) => {
      const socket = sockets[0]!; socket.holdOperations = true
      const pending = callNative(path).then(() => 'accepted', error => error.message as string)
      await tick()
      expect(socket.frames.map(frame => frame.type)).toEqual(['native_snapshot', 'native_operation'])
      clearLocalCoreTargetClient()
      socket.releaseNative!()
      expect(await pending).toContain('Core 已切换')
      await tick(); expect(socket.frames).toHaveLength(2)
    })
  })
}
