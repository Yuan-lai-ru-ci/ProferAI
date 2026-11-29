import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { ipcMain, ipcRenderer } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { AGENT_IPC_CHANNELS, CHAT_IPC_CHANNELS, type AgentWorkspace, type GlobalMcpDefinition, type WorkspaceGlobalMcpSummary } from '@profer/shared'
import { CORE_RESOURCE_OPERATIONS } from '../../lib/core-resource-channels'
import { CORE_DOMAIN_CHANNELS } from '../../lib/core-domain-channels'
import { CORE_PAYLOAD_CHANNELS } from '../../lib/core-payload-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../../lib/core-maintenance-channels'
import { CORE_CHAT_CHANNELS } from '../../lib/core-chat-channels'
import { CORE_TARGET_IPC_CHANNELS, type CoreTargetsSnapshot } from '../../types/settings'
import { CoreClient } from './core-client'

/**
 * Full index cannot load with the shared Electron mock (no webUtils export). Like
 * core-maintenance-scope.test.ts, transpile the EXACT real helper and public methods.
 * No replacement API mapping/scope algorithm. Electron IPC and target selection are
 * doubles; actual registered handler/routing/CoreClient/HTTP/runtime/disk are real.
 */
const root = mkdtempSync(join(tmpdir(), 'global-mcp-core-chain-'))
const originalConfig = process.env.PROFER_CONFIG_DIR
process.env.PROFER_CONFIG_DIR = join(root, 'desktop')
mkdirSync(process.env.PROFER_CONFIG_DIR)
const desktopPath = join(process.env.PROFER_CONFIG_DIR, 'global-mcp.json')
const targets = await import('./core-target-service')
const { registerGlobalMcpIpc } = await import('./global-mcp-ipc')
interface RuntimeFixture {
  workspaces: { createManaged(name: string): AgentWorkspace }
  shutdown(): Promise<void>
}
interface CoreFixture {
  runtime: RuntimeFixture; server: Server; client: CoreClient; configDir: string
  workspace: AgentWorkspace; otherWorkspace: AgentWorkspace; httpRequests: number; capabilities: string[]
}
// Nonliteral acceptance imports avoid expanding Electron tsc into the separate Core
// app's incompatible ws ambient declarations. This remains a real module import.
const runtimePath = new URL('../../../../core/src/runtime.ts', import.meta.url).pathname
const serverPath = new URL('../../../../core/src/server.ts', import.meta.url).pathname
const { createCoreAgentRuntime } = await import(runtimePath) as {
  createCoreAgentRuntime(config: { host: string; port: number; configDir: string; workspaceRoot: string }): RuntimeFixture
}
const { createCoreServer, listenCoreServer, closeCoreServer } = await import(serverPath) as {
  createCoreServer(options: { version: string; runtime: RuntimeFixture; apiKey?: string; authorizeRequest?: () => boolean; connectionHandler?: () => Promise<boolean> }): Server
  listenCoreServer(server: Server, host: string, port: number): Promise<void>
  closeCoreServer(server: Server): Promise<void>
}
const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>()
const registration = spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, handler) })
try { registerGlobalMcpIpc() } finally { registration.mockRestore() }
let state: CoreTargetsSnapshot = { currentId: 'core-a', generation: 0, targets: [] }
let currentClient: CoreClient | null = null
const getTargets = spyOn(targets, 'listCoreTargets').mockImplementation(() => state)
const getClient = spyOn(targets, 'getActiveCoreClient').mockImplementation(() => currentClient)
const ipcCalls: Array<{ channel: string; args: unknown[] }> = []
interface PublicApi {
  listGlobalMcpServers(): Promise<GlobalMcpDefinition[]>
  listWorkspaceGlobalMcpServers(slug: string): Promise<WorkspaceGlobalMcpSummary[]>
  saveGlobalMcpServer(definition: GlobalMcpDefinition, mode: 'create' | 'update'): Promise<void>
  deleteGlobalMcpServer(name: string): Promise<void>
}
interface PreloadFixture { api: PublicApi; changed(snapshot: CoreTargetsSnapshot): void }
function preloadFixture(): PreloadFixture {
  const source = readFileSync(new URL('../../preload/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('let resourceTarget:')
  const end = source.indexOf('\nimport type { CustomNotificationSound', start)
  if (start < 0 || end < start) throw new Error('Actual preload resource helper boundary changed')
  const helper = source.slice(start, end)
  const methods = ['listGlobalMcpServers', 'listWorkspaceGlobalMcpServers', 'saveGlobalMcpServer', 'deleteGlobalMcpServer'].map(name => {
    const begin = source.lastIndexOf(`  ${name}: (`), finish = source.indexOf('\n', begin)
    if (begin < 0 || finish < begin) throw new Error(`Actual preload API entry missing: ${name}`)
    return source.slice(begin, finish)
  }).join('\n')
  let changed: ((_event: unknown, snapshot: CoreTargetsSnapshot) => void) | undefined
  const on = spyOn(ipcRenderer, 'on').mockImplementation((_channel, callback) => {
    changed = callback as typeof changed
    return ipcRenderer
  })
  const deps = { ipcRenderer, CORE_TARGET_IPC_CHANNELS, CHAT_IPC_CHANNELS, AGENT_IPC_CHANNELS, CORE_RESOURCE_OPERATIONS, CORE_DOMAIN_CHANNELS, CORE_CHAT_CHANNELS, CORE_MAINTENANCE_CHANNELS, CORE_PAYLOAD_CHANNELS }
  try {
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${helper}\nconst api = {\n${methods}\n}`)
    const api = new Function(...Object.keys(deps), `${js}; return api`)(...Object.values(deps)) as PublicApi
    return { api, changed: snapshot => { if (!changed) throw new Error('Actual preload did not register target listener'); changed({}, snapshot) } }
  } finally { on.mockRestore() }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
async function waitForGate(entered: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([entered, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('actual HTTP response gate not entered')), 3000)
    })])
  } finally { clearTimeout(timer) }
}
const paused = new Set<{ release(): void }>()
/** Pause AFTER real fetch, never synthesize a response/result. */
function delayNextResourceResponse(base: CoreFixture) {
  const entered = deferred<void>(), resume = deferred<void>()
  let available = true
  const client = new CoreClient({ baseUrl: `http://127.0.0.1:${(base.server.address() as AddressInfo).port}`, token: 'fixture-owner', fetchImpl: async (url, init) => {
    const response = await fetch(url, init)
    if (available && new URL(url).pathname === '/resources/operations') {
      available = false; entered.resolve(); await resume.promise
    }
    return response
  } })
  const control = { client, entered: entered.promise, release: () => { resume.resolve(); paused.delete(control) } }
  paused.add(control)
  return control
}
let a: CoreFixture, b: CoreFixture, pairedServer: Server, pairedClient: CoreClient, pairedCapabilities: string[]
let preload: PreloadFixture
const desktopBytes = `${JSON.stringify([{ name: 'desktop-must-not-leak', entry: { type: 'http', url: 'https://desktop.invalid', enabled: true, headers: { Authorization: 'fake-desktop-secret' } }, workspaceIds: [] }], null, 2)}\n`
async function fixture(name: string): Promise<CoreFixture> {
  const configDir = join(root, name)
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
  const workspace = runtime.workspaces.createManaged('Same slug workspace'), otherWorkspace = runtime.workspaces.createManaged('Unbound workspace')
  const item = { runtime, workspace, otherWorkspace, configDir, httpRequests: 0 } as CoreFixture
  item.server = createCoreServer({ version: 'chain-fixture', runtime, apiKey: 'fixture-owner', connectionHandler: async () => { item.httpRequests++; return false } })
  await listenCoreServer(item.server, '127.0.0.1', 0)
  item.client = new CoreClient({ baseUrl: `http://127.0.0.1:${(item.server.address() as AddressInfo).port}`, token: 'fixture-owner' })
  item.capabilities = (await item.client.identity()).capabilities
  return item
}
function select(core: CoreFixture, id: string, options: { client?: CoreClient | null; capabilities?: string[]; generation?: number; broadcast?: boolean } = {}) {
  currentClient = 'client' in options ? options.client ?? null : core.client
  state = { currentId: id, generation: options.generation ?? state.generation + 1, targets: [{ id, name: id, kind: 'remote', status: currentClient ? 'connected' : 'disconnected', capabilities: options.capabilities ?? core.capabilities }] }
  if (options.broadcast !== false) preload.changed(state)
}
function definition(name: string, core = a): GlobalMcpDefinition {
  return { name, workspaceIds: [core.workspace.id], entry: { type: 'http', url: 'https://fixture.invalid/mcp', enabled: true, headers: { Authorization: `fake-${name}-secret` } } }
}
function disk(core: CoreFixture): GlobalMcpDefinition[] {
  const path = join(core.configDir, 'global-mcp.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as GlobalMcpDefinition[] : []
}
function assertDesktopUntouched() { expect(readFileSync(desktopPath, 'utf8')).toBe(desktopBytes) }
beforeAll(async () => {
  a = await fixture('core-a'); b = await fixture('core-b')
  pairedServer = createCoreServer({ version: 'paired-fixture', runtime: a.runtime, authorizeRequest: () => true })
  await listenCoreServer(pairedServer, '127.0.0.1', 0)
  pairedClient = new CoreClient({ baseUrl: `http://127.0.0.1:${(pairedServer.address() as AddressInfo).port}`, token: 'fixture-paired' })
  pairedCapabilities = (await pairedClient.identity()).capabilities
  writeFileSync(desktopPath, desktopBytes)
  globalThis.__proferElectronTestHooks.ipcRendererInvoke = async (channel, ...args) => {
    if (channel === CORE_TARGET_IPC_CHANNELS.LIST) return state
    ipcCalls.push({ channel, args })
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`Actual global MCP handler missing: ${channel}`)
    return handler({} as Electron.IpcMainInvokeEvent, ...args)
  }
})
beforeEach(() => {
  for (const core of [a, b]) writeFileSync(join(core.configDir, 'global-mcp.json'), '[]\n')
  ipcCalls.length = 0
  preload = preloadFixture()
  select(a, 'core-a', { broadcast: false }) // first request must query actual scope helper
})
afterEach(() => { for (const control of paused) control.release() })
afterAll(async () => {
  for (const control of paused) control.release()
  globalThis.__proferElectronTestHooks.ipcRendererInvoke = null
  getTargets.mockRestore(); getClient.mockRestore()
  if (pairedServer) await closeCoreServer(pairedServer)
  for (const core of [a, b]) if (core) { await closeCoreServer(core.server); await core.runtime.shutdown() }
  if (originalConfig === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = originalConfig
  rmSync(root, { recursive: true, force: true })
})

test('四个真实preload入口→实际handler→CoreClient/HTTP/runtime/file-store CRUD与所属workspace', async () => {
  const first = definition('crud-owned-a')
  await preload.api.saveGlobalMcpServer(first, 'create')
  expect(await preload.api.listGlobalMcpServers()).toContainEqual(first)
  expect(await preload.api.listWorkspaceGlobalMcpServers(a.workspace.slug)).toEqual([{ name: first.name, enabled: true, shadowed: false }])
  expect(await preload.api.listWorkspaceGlobalMcpServers(a.otherWorkspace.slug)).toEqual([])
  const updated = { ...first, entry: { ...first.entry, url: 'https://updated.invalid', enabled: false }, workspaceIds: [a.otherWorkspace.id] }
  await preload.api.saveGlobalMcpServer(updated, 'update')
  expect(disk(a)).toContainEqual(updated)
  expect(await preload.api.listWorkspaceGlobalMcpServers(a.workspace.slug)).toEqual([])
  const summary = await preload.api.listWorkspaceGlobalMcpServers(a.otherWorkspace.slug)
  expect(summary).toEqual([{ name: first.name, enabled: false, shadowed: false }])
  expect(JSON.stringify(summary)).not.toContain('fake-crud-owned-a-secret')
  expect(disk(b)).toEqual([])
  await preload.api.deleteGlobalMcpServer(first.name)
  expect(disk(a)).toEqual([])
  expect(await preload.api.listGlobalMcpServers()).toEqual([])
  expect(new Set(ipcCalls.map(call => call.channel))).toEqual(new Set([AGENT_IPC_CHANNELS.SAVE_GLOBAL_MCP, AGENT_IPC_CHANNELS.DELETE_GLOBAL_MCP, AGENT_IPC_CHANNELS.LIST_GLOBAL_MCP, AGENT_IPC_CHANNELS.LIST_WORKSPACE_GLOBAL_MCP]))
  for (const call of ipcCalls) expect(call.args.at(-1)).toEqual({ __proferCoreResourceScope: { targetId: 'core-a', generation: state.generation } })
  assertDesktopUntouched()
})

test('同slug所属Core隔离；对面workspace ID不能借当前Core授权', async () => {
  expect(a.workspace.slug).toBe(b.workspace.slug)
  const one = definition('isolation-a'), two = definition('isolation-b', b)
  await preload.api.saveGlobalMcpServer(one, 'create')
  select(b, 'core-b')
  expect(await preload.api.listGlobalMcpServers()).toEqual([])
  await expect(preload.api.saveGlobalMcpServer({ ...two, workspaceIds: [a.workspace.id] }, 'create')).rejects.toThrow('工作区')
  await preload.api.saveGlobalMcpServer(two, 'create')
  expect(await preload.api.listGlobalMcpServers()).toEqual([two])
  expect(await preload.api.listWorkspaceGlobalMcpServers(b.workspace.slug)).toEqual([{ name: two.name, enabled: true, shadowed: false }])
  select(a, 'core-a')
  expect(await preload.api.listGlobalMcpServers()).toEqual([one])
  expect(disk(a)).toEqual([one]); expect(disk(b)).toEqual([two])
  assertDesktopUntouched()
})

test('断连/旧manage能力/marker缺操作拒绝四入口；真实paired可管理资源且不落桌面', async () => {
  await preload.api.saveGlobalMcpServer(definition('isolation-a'), 'create')
  const originalB = disk(b)
  const operations: Array<() => Promise<unknown>> = [
    () => preload.api.listGlobalMcpServers(), () => preload.api.listWorkspaceGlobalMcpServers(a.workspace.slug),
    () => preload.api.saveGlobalMcpServer(definition('must-not-save'), 'create'), () => preload.api.deleteGlobalMcpServer('isolation-a'),
  ]
  expect(pairedCapabilities).toContain('resources.manage')
  expect(pairedCapabilities).toContain('resources.operations.v1')
  for (const options of [
    { client: null, capabilities: a.capabilities, message: '未连接' },
    { client: a.client, capabilities: ['sessions.read'], message: 'resources.manage' },
    { client: a.client, capabilities: ['resources.manage'], message: '不支持资源操作' },
    { client: a.client, capabilities: ['resources.manage', 'resources.operations.v1'], message: '不支持资源操作' },
  ]) {
    select(a, 'core-a', options)
    const count = a.httpRequests
    for (const operation of operations) await expect(operation()).rejects.toThrow(options.message)
    expect(a.httpRequests).toBe(count)
  }
  // 真实 paired 端点与执行同权：预设/Skills/MCP 四个入口均可用，写入落所属 Core。
  select(a, 'core-a', { client: pairedClient, capabilities: pairedCapabilities })
  const pairedRow = definition('paired-owned')
  await preload.api.saveGlobalMcpServer(pairedRow, 'create')
  expect(await preload.api.listGlobalMcpServers()).toContainEqual(pairedRow)
  expect(await preload.api.listWorkspaceGlobalMcpServers(a.workspace.slug)).toContainEqual({ name: pairedRow.name, enabled: true, shadowed: false })
  expect(disk(a)).toContainEqual(pairedRow)
  await preload.api.deleteGlobalMcpServer(pairedRow.name)
  expect(await preload.api.listGlobalMcpServers()).not.toContainEqual(pairedRow)
  expect(disk(a)).not.toContainEqual(pairedRow)
  expect(disk(b)).toEqual(originalB)
  assertDesktopUntouched()
})

test('只有save token不能借出list/delete权限；不支持时不发送HTTP', async () => {
  select(a, 'core-a', { capabilities: ['resources.manage', 'resources.operations.v1', 'resource:saveGlobalMcpServer'] })
  const row = definition('save-only')
  await preload.api.saveGlobalMcpServer(row, 'create')
  expect(disk(a)).toContainEqual(row)
  const count = a.httpRequests
  await expect(preload.api.listGlobalMcpServers()).rejects.toThrow('listGlobalMcpServers')
  await expect(preload.api.deleteGlobalMcpServer(row.name)).rejects.toThrow('deleteGlobalMcpServer')
  expect(a.httpRequests).toBe(count)
  assertDesktopUntouched()
})

test.each(['target', 'generation'] as const)('实际HTTP私密列表迟到时%s变化拒绝，不交付前Core缓存', async kind => {
  await preload.api.saveGlobalMcpServer(definition('private-prior-core'), 'create')
  const delay = delayNextResourceResponse(a)
  select(a, 'core-a', { client: delay.client })
  let displayed: GlobalMcpDefinition[] = []
  const pending = preload.api.listGlobalMcpServers().then(value => { displayed = value })
  // Attach a non-blocking rejection observer before releasing the HTTP gate.
  const rejection = pending.then(() => null, error => error as Error)
  await waitForGate(delay.entered)
  if (kind === 'target') select(b, 'core-b')
  else select(a, 'core-a', { client: delay.client })
  delay.release(); expect((await rejection)?.message).toContain('Core 已切换')
  expect(displayed).toEqual([])
  if (kind === 'target') expect(await preload.api.listGlobalMcpServers()).toEqual(disk(b))
  assertDesktopUntouched()
})

test.each([{ capabilities: ['sessions.read'] }, { capabilities: ['resources.manage', 'resources.operations.v1'] }])('同目标同代次permission变化：实际HTTP迟到结果拒绝，不交付私密env %j', async ({ capabilities }) => {
  await preload.api.saveGlobalMcpServer(definition('private-prior-core'), 'create')
  const delay = delayNextResourceResponse(a)
  select(a, 'core-a', { client: delay.client })
  let displayed: GlobalMcpDefinition[] = []
  const pending = preload.api.listGlobalMcpServers().then(value => { displayed = value })
  // Attach a non-blocking rejection observer before releasing the HTTP gate.
  const rejection = pending.then(() => null, error => error as Error)
  await waitForGate(delay.entered)
  select(a, 'core-a', { client: delay.client, capabilities: [...capabilities], generation: state.generation })
  delay.release(); expect((await rejection)?.message).toContain('资源权限已变化')
  expect(displayed).toEqual([])
  assertDesktopUntouched()
})

test('写入已在旧Core提交但响应迟到：切Core不自动重放，不污染新Core store', async () => {
  await preload.api.saveGlobalMcpServer(definition('private-prior-core'), 'create')
  const delay = delayNextResourceResponse(a)
  select(a, 'core-a', { client: delay.client })
  const row = definition('committed-to-old-only'), before = disk(b)
  const pending = preload.api.saveGlobalMcpServer(row, 'create')
  // Attach a non-blocking rejection observer before releasing the HTTP gate.
  const rejection = pending.then(() => null, error => error as Error)
  await waitForGate(delay.entered)
  expect(disk(a)).toContainEqual(row) // committed outcome, not a rollback claim
  const requestsBefore = b.httpRequests
  select(b, 'core-b'); delay.release(); expect((await rejection)?.message).toContain('Core 已切换')
  expect(b.httpRequests).toBe(requestsBefore)
  expect(disk(b)).toEqual(before)
  expect(await preload.api.listGlobalMcpServers()).toEqual(before)
  assertDesktopUntouched()
})

test('preload初始化查询等待期间切Core：旧调用不发送资源IPC', async () => {
  const query = deferred<CoreTargetsSnapshot>()
  const transport = globalThis.__proferElectronTestHooks.ipcRendererInvoke!
  globalThis.__proferElectronTestHooks.ipcRendererInvoke = (channel, ...args) => channel === CORE_TARGET_IPC_CHANNELS.LIST ? query.promise : transport(channel, ...args)
  try {
    const old = state
    const pending = preload.api.listGlobalMcpServers()
    // Attach a non-blocking rejection observer before releasing the HTTP gate.
    const rejection = pending.then(() => null, error => error as Error)
    select(b, 'core-b'); query.resolve(old); expect((await rejection)?.message).toContain('Core 已切换')
    expect(ipcCalls).toEqual([])
    assertDesktopUntouched()
  } finally { globalThis.__proferElectronTestHooks.ipcRendererInvoke = transport }
})


test('真实HTTP连接关闭不回落桌面writer或重放写请求', async () => {
  const offline = await fixture('offline-core')
  const row = definition('offline-write', offline)
  try {
    select(offline, 'offline-core')
    await closeCoreServer(offline.server)
    await expect(preload.api.saveGlobalMcpServer(row, 'create')).rejects.toThrow()
    expect(disk(offline)).toEqual([])
    expect(disk(a)).toEqual([]); expect(disk(b)).toEqual([])
    assertDesktopUntouched()
  } finally { await closeCoreServer(offline.server); await offline.runtime.shutdown() }
})

test('preload仍保留旧scope但main已切换：实际handler拒绝旧调用，不发HTTP', async () => {
  await preload.api.listGlobalMcpServers() // preload now captures core-a scope
  const requestsBefore = b.httpRequests
  select(b, 'core-b', { broadcast: false }) // main switched, broadcast delayed
  await expect(preload.api.saveGlobalMcpServer(definition('stale-main-scope'), 'create')).rejects.toThrow('过期')
  expect(b.httpRequests).toBe(requestsBefore)
  expect(disk(a)).toEqual([]); expect(disk(b)).toEqual([])
  assertDesktopUntouched()
})
