import { expect, spyOn, test } from 'bun:test'
import { fork } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiMcpClientManager, discoverExternalMcpTools } from '@profer/agent-provider-pi/pi/mcp-tools'
import { ModelRuntime, createScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'
import { createCoreAgentRuntime } from './runtime'
import { Client } from '../../../packages/agent-provider-pi/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'
import { StreamableHTTPClientTransport } from '../../../packages/agent-provider-pi/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js'

const pause = (ms = 150) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function endpoint(stage: 'sse' | 'initialize' | 'notifications/initialized' | 'tools/list') {
  const methods: string[] = []
  const started = Promise.withResolvers<void>(), ready = Promise.withResolvers<number>()
  let flushed: (() => void) | undefined
  let closed = false
  const child = fork(join(import.meta.dir, 'test-fixtures/mcp-held-http.cjs'), [stage], { execPath: 'node', execArgv: [], serialization: 'json' })
  const exited = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', () => resolve()) })
  child.on('message', (message: { port?: number; method?: string } | string) => {
    if (message === 'entered') started.resolve()
    else if (message === 'closed') closed = true
    else if (message === 'flushed') flushed?.()
    else if (typeof message === 'object' && message.port) ready.resolve(message.port)
    else if (typeof message === 'object' && message.method) methods.push(message.method)
  })
  const port = await Promise.race([ready.promise, exited.then(() => { throw new Error('MCP fixture exited before listen') })])
  return { methods, started: started.promise, release: () => child.send('release'), heldStreamClosed: () => closed,
    servers: { demo: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } },
    // HTTP 回复和夹具观测走两条通道；等 IPC 上先前的方法通知全部到达后再读计数。
    flushEvents: () => new Promise<void>(resolve => { flushed = resolve; child.send('flush') }),
    async close() { child.disconnect(); await exited } }
}

test.each(['initialize', 'notifications/initialized', 'tools/list'] as const)('preparation %s cancels SDK request promptly, never publishes late inventory, and next discovery works', async stage => {
  const e = await endpoint(stage), manager = new PiMcpClientManager(), controller = new AbortController()
  let settled = false
  const options = { manager, strict: true, workspaceSlug: 'owned:one', signal: controller.signal }
  const pending = discoverExternalMcpTools(e.servers, options).then(value => ({ value }), error => ({ error })).finally(() => { settled = true })
  try {
    await e.started; controller.abort(); await pause()
    expect(settled).toBe(true)
    expect(await pending).toHaveProperty('error')
    if (stage === 'tools/list') expect(e.methods).toContain('notifications/cancelled')
    else expect(e.heldStreamClosed()).toBe(true)
    if (stage === 'notifications/initialized') expect(e.methods).not.toContain('tools/list')
    expect(manager.snapshots().every(snapshot => snapshot.toolCount === 0)).toBe(true)
    e.release(); await pause(15)
    expect(manager.snapshots().every(snapshot => snapshot.toolCount === 0)).toBe(true)
    const inventory = await discoverExternalMcpTools(e.servers, { manager, strict: true, workspaceSlug: 'owned:one' })
    expect(inventory.map(item => item.tool.name)).toEqual(['echo'])
    await e.flushEvents()
    expect(e.methods.filter(method => method === stage)).toHaveLength(2)
    expect(e.methods).not.toContain('tools/call')
  } finally { e.release(); await pending; await manager.dispose(); await e.close() }
})

test.each(['initialize', 'notifications/initialized', 'tools/list'] as const)('cancel one %s waiter does not abort another run in the same scope', async stage => {
  const e = await endpoint(stage), manager = new PiMcpClientManager(), controller = new AbortController()
  let firstSettled = false
  const first = discoverExternalMcpTools(e.servers, { manager, strict: true, workspaceSlug: 'shared', signal: controller.signal }).then(value => ({ value }), error => ({ error })).finally(() => { firstSettled = true })
  let second: ReturnType<typeof discoverExternalMcpTools> | undefined
  try {
    await e.started
    second = discoverExternalMcpTools(e.servers, { manager, strict: true, workspaceSlug: 'shared' })
    await pause(10); controller.abort(); await pause()
    expect(firstSettled).toBe(true)
    expect(await first).toHaveProperty('error')
    if (stage !== 'tools/list') expect(e.heldStreamClosed()).toBe(false)
    e.release()
    expect((await second).map(item => item.tool.name)).toEqual(['echo'])
    expect(e.methods.filter(method => method === 'initialize')).toHaveLength(1)
    expect(manager.snapshots()).toHaveLength(1)
    expect(manager.snapshots()[0]?.toolCount).toBe(1)
  } finally { e.release(); await first; await second?.catch(() => undefined); await manager.dispose(); await e.close() }
})

test.each(['initialize', 'notifications/initialized', 'tools/list'] as const)('Core Stop during %s releases run owner/lease before server gate, skips model, and permits next run', async stage => {
  const e = await endpoint(stage), root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-preparation-stop-')))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['NEXT_AFTER_PREPARATION_STOP'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [{ id: 'offline', name: 'Offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] })
  let running: Promise<unknown> | undefined
  try {
    const workspace = runtime.workspaces.createManaged('Preparation Stop')
    writeFileSync(join(root, 'workspaces', workspace.slug, 'mcp.json'), JSON.stringify({ servers: e.servers }))
    const session = runtime.sessions.create({ title: 'Preparation Stop', workspaceId: workspace.id, runtime: 'pi', channelId: 'offline', modelId: 'claude-sonnet-4-5' })
    let settled = false
    running = runtime.coordinator.run(runtime.createQuery(session, 'stop before model')).promise.finally(() => { settled = true })
    await e.started
    // A pending owner restart must drain on this run's awaited lease release,
    // not stay queued behind the deliberately unreleased server gate.
    await runtime.resourceOperation({ operation: 'restartMcpServer', args: ['demo', workspace.slug] })
    await runtime.coordinator.stop(session.id)
    await pause(250)
    expect(settled).toBe(true)
    expect(await running).toEqual({ status: 'stopped' })
    expect(await runtime.resourceOperation({ operation: 'listMcpConnectionSnapshots', args: [] })).toEqual([])
    expect(runtime.coordinator.ownership.getOwner(session.id)).toBeUndefined()
    expect(transport.calls).toHaveLength(0)
    if (stage === 'tools/list') expect(e.methods).toContain('notifications/cancelled')
    else expect(e.heldStreamClosed()).toBe(true)
    e.release()
    expect(await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'next run')).promise).toEqual({ status: 'completed' })
    expect(transport.calls).toHaveLength(1)
    expect(JSON.stringify(runtime.sessions.readMessages(session.id))).toContain('NEXT_AFTER_PREPARATION_STOP')
  } finally { e.release(); await running; await runtime.shutdown(); await e.close(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending(); rmSync(root, { recursive: true, force: true }) }
})

test('cancel final waiter while SSE endpoint handshake is pending closes actual stream before initialize', async () => {
  const e = await endpoint('sse')
  const manager = new PiMcpClientManager(), controller = new AbortController()
  let settled = false
  const pending = discoverExternalMcpTools({ sse: { type: 'sse', url: e.servers.demo.url } }, { manager, strict: true, workspaceSlug: 'sse-scope', signal: controller.signal }).then(value => ({ value }), error => ({ error })).finally(() => { settled = true })
  try {
    await e.started; controller.abort(); await pause()
    expect(settled).toBe(true)
    expect(e.heldStreamClosed()).toBe(true)
    expect(manager.snapshots()).toEqual([])
    expect(await pending).toHaveProperty('error')
  } finally { await pending; await manager.dispose(); await e.close() }
})

test('already aborted preparation never connects; execution uses its own signal rather than stale preparation signal', async () => {
  const e = await endpoint('tools/list'), manager = new PiMcpClientManager(), preparation = new AbortController()
  const options = { manager, strict: true, workspaceSlug: 'separate-signals', signal: preparation.signal }
  try {
    e.release()
    await discoverExternalMcpTools(e.servers, options)
    preparation.abort()
    const before = [...e.methods]
    await expect(discoverExternalMcpTools(e.servers, options)).rejects.toThrow()
    expect(e.methods).toEqual(before)
    expect(await manager.callTool('demo', e.servers.demo, 'echo', {}, new AbortController().signal, options)).toMatchObject({ content: [{ text: 'EXECUTION_SIGNAL_OK' }] })
    expect(e.methods.filter(method => method === 'tools/call')).toHaveLength(1)
    expect(e.methods.filter(method => method === 'initialize')).toHaveLength(1)
  } finally { await manager.dispose(); await e.close() }
})


test('normal retirement shares one physical SDK transport close across lease release and disposal', async () => {
  const e = await endpoint('tools/list'), manager = new PiMcpClientManager()
  const close = StreamableHTTPClientTransport.prototype.close
  const physicalClose = spyOn(StreamableHTTPClientTransport.prototype, 'close').mockImplementation(async function (this: StreamableHTTPClientTransport) { await close.call(this) })
  try {
    e.release()
    expect(await discoverExternalMcpTools(e.servers, { manager, strict: true, workspaceSlug: 'close-owner' })).toHaveLength(1)
    const release = manager.beginRun('close-owner')
    await manager.closeServer('demo', 'fixture restart', 'close-owner')
    expect(physicalClose).toHaveBeenCalledTimes(0)
    await Promise.all([release(), manager.closeServer('demo', 'fixture retirement', 'close-owner')])
    await manager.dispose()
    expect(physicalClose).toHaveBeenCalledTimes(1)
    expect(manager.snapshots()).toEqual([])
  } finally { await manager.dispose(); await e.close(); physicalClose.mockRestore() }
})

test('SDK fire-and-forget close observes rejection; explicit close still rejects and initialization error wins', async () => {
  const server = createServer((_req, res) => { res.writeHead(500).end('SYNTHETIC_INITIALIZATION_FAILURE') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager(), unhandled: unknown[] = [], warnings: unknown[] = []
  const closeError = new Error('SYNTHETIC_PRIVATE_CLOSE_FAILURE')
  const observe = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', observe)
  const close = StreamableHTTPClientTransport.prototype.close
  const physicalClose = spyOn(StreamableHTTPClientTransport.prototype, 'close').mockImplementation(async function (this: StreamableHTTPClientTransport) {
    await close.call(this); throw closeError
  })
  const connect = Client.prototype.connect
  let sdkClient: Client | undefined
  const connecting = spyOn(Client.prototype, 'connect').mockImplementation(function (this: Client, ...args: Parameters<Client['connect']>) {
    sdkClient = this
    return connect.apply(this, args)
  })
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(...args) }
  try {
    const config = { type: 'http', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }
    const error = await manager.listTools('demo', config, { strict: true, workspaceSlug: 'close-failure' }).then(() => undefined, error => error)
    expect(String(error)).toContain('SYNTHETIC_INITIALIZATION_FAILURE')
    expect(String(error)).not.toContain(closeError.message)
    await pause(30)
    expect(physicalClose).toHaveBeenCalledTimes(1)
    expect(manager.snapshots()).toEqual([])
    expect(unhandled).toEqual([])
    expect(sdkClient).toBeDefined()
    const explicitClose = sdkClient!.close()
    expect(sdkClient!.close()).toBe(explicitClose)
    await expect(explicitClose).rejects.toBe(closeError)
    expect(physicalClose).toHaveBeenCalledTimes(1)
    expect(warnings.map(String).join(' ')).toContain('关闭失败（详情已隐藏）')
    expect(warnings.map(String).join(' ')).not.toContain(closeError.message)
  } finally {
    console.warn = warn; process.off('unhandledRejection', observe)
    await manager.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    connecting.mockRestore(); physicalClose.mockRestore()
  }
})
