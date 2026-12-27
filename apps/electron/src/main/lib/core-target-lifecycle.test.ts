import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { app, safeStorage } from 'electron'
import { AGENT_IPC_CHANNELS as C_CHANNEL } from '@profer/shared'
import type { CoreAgentEvent, CoreRecoverySnapshot } from './core-client'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = mkdtempSync(join(tmpdir(), 'profer-core-target-lifecycle-'))
const storePath = join(root, 'core-targets.json')
const { CoreClientError } = await import('./core-client')
const rejectedEndpoints = new Set<string>()
const identityCalls: string[] = []
const network = new Map<string, string>()
const transportCalls: string[] = []
const endpointPins = new Map<string, string>()
let discoveredEndpoints: string[] = []
let emitPreview: ((sessionId: string, payload: unknown) => void) | undefined
const published: Array<{ channel: string; data: unknown }> = []
let identityGate: Promise<void> | undefined
let clockOffset = 0
const now = Date.now
class FixtureCoreClient {
  private connected = true
  private status: import('./core-client').CoreConnectionStatus = 'open'
  private readonly statusListeners = new Set<(status: import('./core-client').CoreConnectionStatus) => void>()
  get connectionStatus() { return this.status }
  statusCallbacks() { return [...this.statusListeners] }
  addStatusListener(listener: (status: import('./core-client').CoreConnectionStatus) => void) { this.statusListeners.add(listener); return () => { this.statusListeners.delete(listener) } }
  emitStatus(status: import('./core-client').CoreConnectionStatus) { this.status = status; for (const listener of this.statusListeners) listener(status) }
  constructor(private readonly options: { baseUrl: string; identityPin?: string; reconnect?: boolean; onEvent?: (event: CoreAgentEvent) => void; onStatus?: (value: 'open' | 'closed') => void }) {}
  agent(event: CoreAgentEvent) { this.options.onEvent?.(event) }
  get reconnect() { return this.options.reconnect }
  disconnect() { this.connected = false; this.options.onStatus?.('closed'); this.emitStatus('closed') }
  reopen() { this.connected = true; this.options.onStatus?.('open'); this.emitStatus('open') }
  get address() { return this.options.baseUrl }
  async identity(): Promise<{ coreId: string; version: string; protocolVersion: number; capabilities: string[]; platform: string; osId: string }> {
    await identityGate
    identityCalls.push(this.address)
    if (rejectedEndpoints.has(this.address)) throw new CoreClientError('unauthorized', { status: 401 })
    const pin = endpointPins.get(this.address)
    if (pin && pin !== this.options.identityPin) throw new Error('Core 身份不匹配')
    const coreId = network.get(this.address)
    if (!coreId) {
      clockOffset += 5_000
      throw new Error('不可达')
    }
    return { coreId, version: '0.1.17', protocolVersion: 1, capabilities: ['agent.events.resume', 'desktop.host'], platform: 'linux', osId: 'ubuntu' }
  }
  private latestChatSnapshot?: NonNullable<CoreRecoverySnapshot['chat']>
  private readonly chatSnapshotListeners = new Set<(chat: NonNullable<CoreRecoverySnapshot['chat']>) => void>()
  addChatEventListener() { return () => {} }
  addChatSnapshotListener(listener: (chat: NonNullable<CoreRecoverySnapshot['chat']>) => void) {
    this.chatSnapshotListeners.add(listener)
    // 与真实 CoreClient 一致：订阅时若已有最新快照，立即回调一次。
    if (this.latestChatSnapshot) listener(this.latestChatSnapshot)
    return () => { this.chatSnapshotListeners.delete(listener) }
  }
  emitChatSnapshot(chat: NonNullable<CoreRecoverySnapshot['chat']>) {
    this.latestChatSnapshot = chat
    for (const listener of this.chatSnapshotListeners) listener(chat)
  }
  addSnapshotListener() { return () => {} }
  addPlanningEventListener() { return () => {} }
  async connect() { transportCalls.push(`connect:${this.address}`) }
  get isConnected() { return this.connected }
  startEventRecovery() { transportCalls.push(`refresh:${this.address}`) }
  async waitForHostIdle() { transportCalls.push(`idle:${this.address}`) }
  async probeLatency() { return 22 }
  close() { transportCalls.push(`close:${this.address}`); this.options.onStatus?.('closed'); this.emitStatus('closed') }
}
const originalPath = app.getPath
const originalStorage = safeStorage.isEncryptionAvailable
app.getPath = () => root
safeStorage.isEncryptionAvailable = () => true
mock.module('./core-client', () => ({ CoreClient: FixtureCoreClient, CoreClientError }))
mock.module('./core-discovery', () => ({ discoverPairedCore: async () => discoveredEndpoints.length ? { endpoints: discoveredEndpoints } : undefined }))
mock.module('./core-local-bridge', () => ({ attachLocalCoreClient: () => {}, detachLocalCoreClient: () => {}, getLocalCoreClient: () => service.getManagedLocalCoreClient(), setLocalCorePublisher: () => {}, getLocalCoreStartFailure: () => null }))
mock.module('./core-host-connection', () => ({ configureCoreHostConnection: (_client: unknown, options: { emitPreview: typeof emitPreview }) => { emitPreview = options.emitPreview } }))
const { BrowserWindow } = await import('electron')
const originalWindows = BrowserWindow.getAllWindows
const previewWindow = new BrowserWindow({ show: false })
previewWindow.webContents.isDestroyed = () => false
previewWindow.webContents.send = (channel: string, data: unknown) => { published.push({ channel, data }) }
BrowserWindow.getAllWindows = () => [previewWindow]
mock.module('./chat-stream-bus', () => ({ pushChatStream: () => {} }))
const service = await import('./core-target-service')
const A = 'https://one.example.test'
const B = 'https://backup.example.test'
const C = 'https://other.example.test'

const input = (baseUrl: string) => ({ name: '工作机', baseUrl, token: 'fixture-only' })
afterAll(() => { BrowserWindow.getAllWindows = originalWindows; Date.now = now; app.getPath = originalPath; safeStorage.isEncryptionAvailable = originalStorage; rmSync(root, { recursive: true, force: true }) })

describe('远程内核生命周期', () => {
  test('启动重试超时保持原 Core 离线，用户主动选择后才回本机', async () => {
    writeFileSync(storePath, JSON.stringify({ currentId: 'one', targets: [{ id: 'one', name: '旧工作机', baseUrl: A, encryptedToken: 'Zml4dHVyZS1vbmx5', coreId: 'core-one' }] }))
    Date.now = () => now() + clockOffset
    const startup = service.activateSavedCoreTarget()
    expect(service.listCoreTargets()).toMatchObject({ currentId: 'one', startup: 'restoring' })
    await startup
    expect(service.listCoreTargets()).toMatchObject({ currentId: 'one', startup: 'offline' })
    expect(service.getActiveCoreClient()).toBeNull()
    expect(JSON.parse(readFileSync(storePath, 'utf8')).currentId).toBe('one')
    await service.selectCoreTarget('local')
    expect(JSON.parse(readFileSync(storePath, 'utf8')).preferredId).toBe('local')
    await service.removeCoreTarget('one')
    Date.now = now
  }, 6_000)

  test('验证保存不同地址归入同一张卡，另一身份不能覆盖，令牌不回显', async () => {
    network.set(A, 'core-one')
    network.set(B, 'core-one')
    const a = await service.addCoreTarget(input(A))
    const b = await service.addCoreTarget(input(B))
    expect(a).toMatchObject({ platform: 'linux', osId: 'ubuntu' })
    expect(b).toMatchObject({ platform: 'linux', osId: 'ubuntu' })
    expect(JSON.parse(readFileSync(storePath, 'utf8')).targets[0]).toMatchObject({ platform: 'linux', osId: 'ubuntu' })
    expect(a.id).toBe(b.id)
    expect(service.listCoreTargets().currentId).toBe('local')
    expect(b.endpoints?.map(e => e.baseUrl)).toEqual([A, B])
    expect(JSON.stringify(service.listCoreTargets())).not.toContain('fixture-only')
    network.set(C, 'core-other')
    await expect(service.saveCoreEndpoint(a.id, { endpointId: b.endpoints![1]!.id, baseUrl: C })).rejects.toThrow('这是另一台内核')
    expect(service.listCoreTargets().targets.find(target => target.id === a.id)?.endpoints).toEqual(b.endpoints)
  })

  test('新内核离线不换环境；同 Core 换线交接连接并推进路由世代', async () => {
    const one = service.listCoreTargets().targets.find(target => target.coreId === 'core-one')!
    const other = await service.addCoreTarget(input(C))
    await service.selectCoreTarget(one.id)
    const sessionId = service.namespaceCoreSessionId('preview-session', 'core-one')
    emitPreview?.(sessionId, { kind: 'profer_event', event: { type: 'file_preview' } })
    expect(published.at(-1)?.data).toMatchObject({ sessionId })
    const before = service.listCoreTargets()
    const old = service.getActiveCoreClient()
    network.delete(C)
    await expect(service.selectCoreTarget(other.id)).rejects.toThrow('不可达')
    expect(service.getActiveCoreClient()).toBe(old)
    expect(service.listCoreTargets()).toEqual(before)
    const line = one.endpoints![1]!
    const changed = await service.selectCoreEndpoint(one.id, line.id)
    expect(changed).toMatchObject({ currentId: one.id, generation: before.generation + 1 })
    expect(changed.targets.find(target => target.id === one.id)?.selectedEndpointId).toBe(line.id)
    expect(transportCalls.slice(-4)).toEqual([`connect:${B}`, `idle:${A}`, `refresh:${B}`, `close:${A}`])
    await service.selectCoreTarget('local')
  })

  test('配对保存身份与加密授权，地址变化经发现验证后接续同一目标', async () => {
    const pin = `sha256/${Buffer.alloc(32, 1).toString('base64')}`
    const first = 'https://paired.example.test'
    const moved = 'https://moved.example.test'
    network.set(first, 'paired-core')
    endpointPins.set(first, pin)
    const target = await service.savePairedCoreTarget({ name: 'Paired', coreId: 'paired-core', endpoints: [first], identityPin: pin, bindingId: 'binding', credential: 'paired-credential' })
    expect(service.listCoreTargets().currentId).toBe('local')
    const saved = JSON.parse(readFileSync(storePath, 'utf8')).targets.find((value: { coreId: string }) => value.coreId === 'paired-core')
    expect(saved.endpoints[0]).toMatchObject({ identityPin: pin, bindingId: 'binding' })
    expect(saved.endpoints[0].encryptedToken).not.toBe('paired-credential')
    expect(JSON.stringify(service.listCoreTargets())).not.toContain('paired-credential')
    await expect(service.savePairedCoreTarget({ name: 'Other', coreId: 'paired-core', endpoints: [first], identityPin: `sha256/${Buffer.alloc(32, 2).toString('base64')}`, bindingId: 'evil', credential: 'wrong' })).rejects.toThrow('不一致')
    network.delete(first)
    network.set(moved, 'paired-core')
    endpointPins.set(moved, pin)
    discoveredEndpoints = [moved]
    const connected = await service.selectCoreTarget(target.id)
    expect(connected.currentId).toBe(target.id)
    expect(connected.targets.find(value => value.id === target.id)?.baseUrl).toBe(moved)
    expect(connected.targets.find(value => value.id === target.id)?.coreId).toBe('paired-core')
    const client = service.getActiveCoreClient() as unknown as FixtureCoreClient
    expect(client.reconnect).toBe(false)
    // 同一设备的另一窗使用 SSH，原窗口的快照和自动重连必须仍是配对身份。
    const sshUrl = 'http://127.0.0.1:29017'
    network.set(sshUrl, 'paired-core')
    await service.saveCoreEndpoint(target.id, { baseUrl: sshUrl, label: 'ssh:fixture', token: 'fixture-owner', plainOwnerEndpoint: true })
    const sshLine = service.listCoreTargets().targets.find(t => t.id === target.id)!.endpoints!.find(e => e.label === 'ssh:fixture')!
    const { runCoreWindow } = await import('./core-window-scope')
    await service.initializeWindowCore(7061)
    try {
      await runCoreWindow(7061, () => service.selectCoreEndpoint(target.id, sshLine.id))
      expect(runCoreWindow(7061, service.currentCorePrincipal)).toBe('owner')
      expect(service.currentCorePrincipal()).toBe('paired')
      expect(service.listCoreTargets().targets.find(t => t.id === target.id)?.baseUrl).toBe(moved)
    } finally { service.disposeWindowCore(7061) }
    rejectedEndpoints.add(moved)
    const calls = identityCalls.length
    client.disconnect()
    await Bun.sleep(6_200)
    expect(identityCalls.slice(calls)).toEqual([moved])
    expect(service.listCoreTargets().currentId).toBe(target.id)
    expect(service.listCoreTargets().targets.find(value => value.id === target.id)?.status).toBe('error')
    rejectedEndpoints.delete(moved)
    expect((await service.selectCoreTarget(target.id)).targets.find(value => value.id === target.id)?.status).toBe('connected')
    await service.selectCoreTarget('local')
    discoveredEndpoints = []
  }, 8_000)
})

test('本机摘要固定为桌面直跑，不再透传本机 Core 身份', () => {
  const client = new FixtureCoreClient({ baseUrl: 'http://local.test' })
  const identity = { protocolVersion: 1, coreId: 'local-core', version: 'fixture', capabilities: [], platform: 'linux', osId: 'debian' }
  try {
    service.setLocalCoreClient(client as unknown as Parameters<typeof service.setLocalCoreClient>[0], identity)
    const local = service.listCoreTargets().targets.find(target => target.kind === 'local')
    expect(local).toMatchObject({ name: 'Desktop', status: 'connected', executionOwner: 'legacy' })
    expect(local?.platform).toBeUndefined()
    expect(local?.osId).toBeUndefined()
  } finally { service.clearLocalCoreTargetClient() }
})

test('完整窗口的选择、并行 await、事件和关闭相互隔离，后台默认保持兼容', async () => {
  const { runCoreWindow, registerCoreWindow, unregisterCoreWindow } = await import('./core-window-scope')
  network.set(A, 'core-one')
  network.set(C, 'core-other')
  await service.selectCoreTarget('local')
  const one = service.listCoreTargets().targets.find(target => target.coreId === 'core-one')!
  const other = service.listCoreTargets().targets.find(target => target.coreId === 'core-other')!
  const second = new BrowserWindow({ show: false })
  second.webContents.isDestroyed = () => false
  const original = BrowserWindow.getAllWindows
  BrowserWindow.getAllWindows = () => [previewWindow, second]
  const received: string[] = []
  second.webContents.send = channel => { received.push(channel) }
  Object.defineProperty(second.webContents, "id", { value: 8032, configurable: true })
  const id = second.webContents.id
  registerCoreWindow(id)
  try {
    await service.initializeWindowCore(id)
    const localBefore = service.getActiveCoreClient()
    const [remote, local] = await Promise.all([
      runCoreWindow(id, async () => {
        await service.selectCoreTarget(one.id)
        const client = service.getActiveCoreClient()
        const generation = service.getCoreTargetGeneration()
        await Bun.sleep(10)
        expect(service.getActiveCoreClient()).toBe(client)
        expect(service.getCoreTargetGeneration()).toBe(generation)
        return service.getCurrentCoreTargetId()
      }),
      (async () => { await Bun.sleep(2); expect(service.getCurrentCoreTargetId()).toBe('local'); return service.getActiveCoreClient() })(),
    ])
    expect(remote).toBe(one.id)
    expect(local).toBe(localBefore)
    const before = received.length
    await service.selectCoreTarget(other.id)
    expect(received.length).toBe(before)
    expect(runCoreWindow(id, () => service.getCurrentCoreTargetId())).toBe(one.id)
    // 外部连接回调在默认调用栈触发，也不能串到默认上下文。
    const secondaryClient = runCoreWindow(id, () => service.getActiveCoreClient()) as unknown as FixtureCoreClient
    secondaryClient.disconnect()
    expect(runCoreWindow(id, () => service.listCoreTargets()).targets.find(value => value.id === one.id)?.status).toBe('error')
    expect(service.listCoreTargets().targets.find(value => value.id === other.id)?.status).toBe('connected')
    await runCoreWindow(id, () => service.selectCoreTarget('local'))
    expect(service.getCurrentCoreTargetId()).toBe(other.id)
    // 真实 IPC 注册入口必须把 scope 传进异步业务路由，而非只隔离状态查询。
    const { installCoreIpcScope } = await import('./core-ipc-scope')
    let handler: ((event: unknown) => unknown) | undefined
    const ipc = {
      handle: (_channel: string, listener: (event: unknown) => unknown) => { handler = listener },
      on: () => ipc,
    }
    installCoreIpcScope(ipc as unknown as Parameters<typeof installCoreIpcScope>[0])
    ipc.handle('test:core-window-route', async () => {
      await Bun.sleep(1)
      return service.getCurrentCoreTargetId()
    })
    expect(await handler!({ sender: second.webContents })).toBe('local')
    expect(await handler!({ sender: { id: -999 } })).toBe(other.id)
    const stale = runCoreWindow(id, async () => {
      await Bun.sleep(2)
      return service.getCurrentCoreTargetId()
    })
    const background = service.getActiveCoreClient()
    service.disposeWindowCore(id)
    await expect(stale).rejects.toThrow('Core 窗口已关闭')
    expect(service.getActiveCoreClient()).toBe(background)
    expect(service.getCurrentCoreTargetId()).toBe(other.id)
    expect(received).toContain('core-target:changed')
  } finally {
    service.disposeWindowCore(id)
    unregisterCoreWindow(id)
    BrowserWindow.getAllWindows = original
    await service.selectCoreTarget('local')
  }
})


test('延迟远端握手不阻塞 Renderer 加载，首份快照已继承目标', async () => {
  const { runCoreWindow } = await import('./core-window-scope')
  network.set(A, 'core-one')
  const target = service.listCoreTargets().targets.find(value => value.coreId === 'core-one')!
  await service.selectCoreTarget(target.id)
  let release!: () => void
  identityGate = new Promise<void>(resolve => { release = resolve })
  const id = 8040
  let settled = false
  const coreReady = service.initializeWindowCore(id).finally(() => { settled = true })
  try {
    expect(runCoreWindow(id, service.listCoreTargets)).toMatchObject({ currentId: target.id, startup: 'restoring' })
    expect(runCoreWindow(id, service.getActiveCoreClient)).toBeNull()
    // 执行生产建窗函数最后的加载片段，不靠计时阈值推断并行。
    const source = readFileSync(new URL('./main-app-windows.ts', import.meta.url), 'utf8')
    const start = source.indexOf('  void coreReady.then')
    const end = source.indexOf('  console.log(`[窗口] 已创建会话窗口', start)
    expect(start).toBeGreaterThan(0)
    let loaded = false
    new Function('coreReady', 'record', 'win', 'loadRenderer', 'logWindowPhase', 'handoffId', source.slice(start, end))(
      coreReady, { completeBootstrap: () => {} }, {}, () => { loaded = true }, () => {}, "test",
    )
    await Bun.sleep(2)
    expect(loaded).toBe(true)
    expect(settled).toBe(false)
    release()
    await coreReady
    expect(runCoreWindow(id, service.listCoreTargets)).toMatchObject({ currentId: target.id, startup: undefined })
    expect(runCoreWindow(id, service.getActiveCoreClient)).not.toBe(service.getActiveCoreClient())
  } finally {
    release(); identityGate = undefined
    await coreReady.catch(() => {})
    service.disposeWindowCore(id)
    await service.selectCoreTarget('local')
  }
})


test('同远端 Core 的独立连接只提示本人窗口、仅一个流接收者；本机及退役连接不收到活动或完成', async () => {
  const { runCoreWindow } = await import('./core-window-scope')
  const { sessionWebContents } = await import('./agent-window-delivery')
  const original = BrowserWindow.getAllWindows
  const make = (id: number) => {
    const frames: Array<[string, unknown]> = []
    const win = { isDestroyed: () => false, webContents: { id, isDestroyed: () => false, send: (channel: string, value: unknown) => frames.push([channel, value]) } } as unknown as import('electron').BrowserWindow
    return { id, frames, win }
  }
  const primary = make(8050), owner = make(8051), local = make(8052), extra = make(8053)
  const all = [primary, owner, local, extra]
  BrowserWindow.getAllWindows = () => all.map(w => w.win)
  const remote = service.listCoreTargets().targets.find(t => t.coreId === 'core-one')!
  const id = service.namespaceCoreSessionId('same', 'core-one')
  try {
    await service.initializeWindowCore(primary.id, undefined, true)
    await service.selectCoreTarget(remote.id)
    await service.initializeWindowCore(owner.id, primary.id)
    await service.initializeWindowCore(local.id, primary.id)
    await runCoreWindow(local.id, () => service.selectCoreTarget('local'))
    sessionWebContents.set(id, owner.win.webContents)
    all.forEach(w => w.frames.length = 0)
    const client = service.getActiveCoreClient() as unknown as FixtureCoreClient
    const second = runCoreWindow(owner.id, service.getActiveCoreClient) as unknown as FixtureCoreClient
    for (const c of [client, second]) {
      c.agent({ kind: 'agent_event', sessionId: 'same', payload: { kind: 'profer_event', event: { type: 'runtime_started' } } })
      c.agent({ kind: 'agent_event', sessionId: 'same', payload: { kind: 'sdk_message', message: { text: 'token' } } })
      c.agent({ kind: 'agent_event', sessionId: 'same', payload: { kind: 'profer_event', event: { type: 'run_completed' } } })
    }
    expect(primary.frames).toEqual(Array(2).fill([C_CHANNEL.SESSION_ACTIVITY_INVALIDATED, { sessionId: id }]))
    expect(owner.frames.filter(([c]) => c === C_CHANNEL.STREAM_COMPLETE)).toHaveLength(1)
    expect(owner.frames.filter(([c]) => c === C_CHANNEL.STREAM_EVENT)).toHaveLength(3)
    expect(local.frames).toBeEmpty(); expect(extra.frames).toBeEmpty()
    const final = { kind: 'agent_event', sessionId: 'same', eventId: 'epoch:99', payload: { kind: 'profer_event', event: { type: 'run_completed' } } }
    second.agent(final)
    sessionWebContents.set(id, primary.win.webContents)
    client.agent(final) // 同一个网络帧晚于移窗；新 owner 不应再发通知或标记完成。
    expect(primary.frames.filter(([c]) => c === C_CHANNEL.STREAM_COMPLETE)).toBeEmpty()
    await runCoreWindow(owner.id, () => service.selectCoreTarget('local'))
    owner.frames.length = 0
    second.agent({ kind: 'agent_event', sessionId: 'same', payload: { kind: 'profer_event', event: { type: 'run_completed' } } })
    expect(owner.frames).toBeEmpty()
  } finally {
    sessionWebContents.delete(id)
    all.forEach(w => service.disposeWindowCore(w.id))
    BrowserWindow.getAllWindows = original
    await service.selectCoreTarget('local')
  }
})


describe('Main snapshot execution ownership and connection epoch', () => {
  const asClient = (client: FixtureCoreClient) => client as unknown as Parameters<typeof service.setLocalCoreClient>[0]
  test('本机目标固定为桌面直跑：本机客户端与状态不再改变对外摘要', async () => {
    const { updateLocalCoreStatus } = await import('./core-local-service')
    try {
      await service.selectCoreTarget('local')
      service.clearLocalCoreTargetClient()
      updateLocalCoreStatus('starting')
      const starting = service.listCoreTargets()
      expect(starting).toMatchObject({ currentId: 'local' })
      expect(starting.startup).toBeUndefined()
      expect(starting.targets[0]).toMatchObject({ id: 'local', name: 'Desktop', kind: 'local', executionOwner: 'legacy', status: 'connected' })
      expect(starting.targets[0]?.coreId).toBeUndefined()
      expect(starting.targets[0]?.capabilities).toBeUndefined()
      const client = asClient(new FixtureCoreClient({ baseUrl: 'http://local-epoch.test' }))
      updateLocalCoreStatus('running')
      service.setLocalCoreClient(client, { coreId: 'local-core', protocolVersion: 1, version: 'fixture', capabilities: ['sessions.read'] })
      expect(service.listCoreTargets().targets[0]).toMatchObject({ executionOwner: 'legacy', status: 'connected' })
      expect(service.listCoreTargets().targets[0]?.coreId).toBeUndefined()
      service.clearLocalCoreTargetClient()
      const cleared = service.listCoreTargets().targets[0]!
      expect(cleared).toMatchObject({ executionOwner: 'legacy', status: 'connected' })
      expect(cleared.coreId).toBeUndefined()
      expect(cleared.capabilities).toBeUndefined()
      expect(published.filter(item => item.channel === 'core-target:changed').at(-1)?.data).toEqual(service.listCoreTargets())
    } finally {
      service.clearLocalCoreTargetClient(); updateLocalCoreStatus('starting')
    }
  })

  test('同target同endpoint显式重连与原位凭据更新只在commit后推进；目录/latency和失败不推进', async () => {
    network.set(A, 'core-one'); network.set(B, 'core-one')
    const target = service.listCoreTargets().targets.find(value => value.coreId === 'core-one')!
    await service.selectCoreTarget(target.id)
    try {
      const before = service.listCoreTargets()
      const { captureCoreMaintenanceScope } = await import('./core-maintenance-scope')
      const { captureCoreNativeRoute } = await import('./core-native-routing')
      const scope = { __proferCoreResourceScope: { targetId: target.id, generation: before.generation } }
      const pendingMaintenance = captureCoreMaintenanceScope([scope])
      const pendingNative = captureCoreNativeRoute(service.namespaceCoreSessionId('s', 'core-one'))!
      const old = service.getActiveCoreClient()
      let release!: () => void
      identityGate = new Promise<void>(resolve => { release = resolve })
      const pending = service.selectCoreTarget(target.id, { reconnect: true })
      await Bun.sleep(1)
      expect(service.getActiveCoreClient()).toBe(old)
      expect(service.getCoreTargetGeneration()).toBe(before.generation)
      release(); identityGate = undefined
      const connected = await pending
      expect(connected).toMatchObject({ currentId: target.id, generation: before.generation + 1 })
      expect(service.getActiveCoreClient()).not.toBe(old)
      expect(pendingMaintenance.assertCurrent).toThrow('Core 已切换')
      expect(pendingNative.assertCurrent).toThrow('Core 已切换')
      expect(() => captureCoreMaintenanceScope([scope])).toThrow('Core 已切换')
      expect(published.filter(item => item.channel === 'core-target:changed').at(-1)?.data).toMatchObject({ currentId: target.id, generation: connected.generation })
      expect(connected.targets.find(value => value.id === target.id)?.selectedEndpointId).toBe(before.targets.find(value => value.id === target.id)?.selectedEndpointId)
      const current = connected.targets.find(value => value.id === target.id)!
      const edited = await service.saveCoreEndpoint(target.id, { endpointId: current.selectedEndpointId, baseUrl: current.baseUrl!, token: 'replacement-fixture' })
      expect(edited.generation).toBe(connected.generation + 1)
      const stable = service.getCoreTargetGeneration()
      const stableClient = service.getActiveCoreClient()
      await service.updateCoreTarget(target.id, { name: 'catalog-only' })
      await Bun.sleep(1) // allow latency observation to publish independently
      service.publishCoreTargetsSnapshot()
      expect(service.getCoreTargetGeneration()).toBe(stable)
      const uncommitted = service.listCoreTargets()
      rejectedEndpoints.add(A); rejectedEndpoints.add(B)
      await expect(service.selectCoreTarget(target.id, { reconnect: true })).rejects.toThrow('unauthorized')
      expect(service.getActiveCoreClient()).toBe(stableClient)
      expect(service.listCoreTargets()).toEqual(uncommitted)
    } finally {
      identityGate = undefined; rejectedEndpoints.delete(A); rejectedEndpoints.delete(B)
      await service.selectCoreTarget('local')
    }
  })

  test('active本机替换/清除推进；同实例设置、重复清除、非active本机变化不推进', async () => {
    await service.selectCoreTarget('local'); service.clearLocalCoreTargetClient()
    const first = asClient(new FixtureCoreClient({ baseUrl: 'http://local-first.test' }))
    const second = asClient(new FixtureCoreClient({ baseUrl: 'http://local-second.test' }))
    let generation = service.getCoreTargetGeneration()
    service.setLocalCoreClient(first)
    expect(service.getCoreTargetGeneration()).toBe(++generation)
    service.setLocalCoreClient(first)
    expect(service.getCoreTargetGeneration()).toBe(generation)
    service.setLocalCoreClient(second)
    expect(service.getCoreTargetGeneration()).toBe(++generation)
    service.clearLocalCoreTargetClient()
    expect(service.getCoreTargetGeneration()).toBe(++generation)
    service.clearLocalCoreTargetClient()
    await service.selectCoreTarget('local')
    expect(service.getCoreTargetGeneration()).toBe(generation)
    const remote = service.listCoreTargets().targets.find(value => value.coreId === 'core-one')!
    await service.selectCoreTarget(remote.id)
    const remoteClient = service.getActiveCoreClient()
    generation = service.getCoreTargetGeneration()
    service.setLocalCoreClient(first); service.setLocalCoreClient(second); service.clearLocalCoreTargetClient()
    expect(service.getCoreTargetGeneration()).toBe(generation)
    expect(service.getActiveCoreClient()).toBe(remoteClient)
    await service.selectCoreTarget('local')
  })

  test('窗口同target重连只推进所属窗口epoch，默认连接和epoch不变', async () => {
    const { runCoreWindow } = await import('./core-window-scope')
    const id = 8069
    const remote = service.listCoreTargets().targets.find(value => value.coreId === 'core-one')!
    await service.selectCoreTarget(remote.id)
    const background = service.getActiveCoreClient(), epoch = service.getCoreTargetGeneration()
    try {
      await service.initializeWindowCore(id)
      const before = runCoreWindow(id, service.listCoreTargets)
      const changed = await runCoreWindow(id, () => service.selectCoreTarget(remote.id, { reconnect: true }))
      expect(changed.generation).toBe(before.generation + 1)
      expect(service.getActiveCoreClient()).toBe(background)
      expect(service.getCoreTargetGeneration()).toBe(epoch)
    } finally { service.disposeWindowCore(id); await service.selectCoreTarget('local') }
  })

  test('active同client的底层WebSocket重连open推进epoch，重复open不推进', async () => {
    const remote = service.listCoreTargets().targets.find(value => value.coreId === 'core-one')!
    await service.selectCoreTarget(remote.id)
    try {
      const client = service.getActiveCoreClient() as unknown as FixtureCoreClient
      const epoch = service.getCoreTargetGeneration()
      client.disconnect()
      expect(service.getCoreTargetGeneration()).toBe(epoch)
      client.reopen()
      expect(service.getCoreTargetGeneration()).toBe(epoch + 1)
      client.reopen()
      expect(service.getCoreTargetGeneration()).toBe(epoch + 1)
    } finally { await service.selectCoreTarget('local') }
  })
})


test('active本机client替换/清除为每个本机窗口广播其各自新generation', async () => {
  const { runCoreWindow } = await import('./core-window-scope')
  const id = 8071
  await service.selectCoreTarget('local'); service.clearLocalCoreTargetClient()
  const { BrowserWindow } = await import('electron')
  const allWindows = spyOn(BrowserWindow, 'getAllWindows')
  const window = new BrowserWindow()
  allWindows.mockReturnValue([window])
  Object.defineProperty(window.webContents, 'id', { value: id, configurable: true })
  const emissions: unknown[] = []
  const send = window.webContents.send
  window.webContents.send = (channel, payload) => { if (channel === 'core-target:changed') emissions.push(payload) }
  try {
    await service.initializeWindowCore(id)
    const mainEpoch = service.getCoreTargetGeneration()
    const windowEpoch = runCoreWindow(id, service.getCoreTargetGeneration)
    const client = new FixtureCoreClient({ baseUrl: 'http://local-windows.test' }) as unknown as Parameters<typeof service.setLocalCoreClient>[0]
    service.setLocalCoreClient(client)
    expect(service.getCoreTargetGeneration()).toBe(mainEpoch + 1)
    expect(runCoreWindow(id, service.getCoreTargetGeneration)).toBe(windowEpoch + 1)
    expect(emissions.at(-1)).toMatchObject({ currentId: 'local', generation: windowEpoch + 1 })
    expect(runCoreWindow(id, service.listCoreTargets).targets[0]).toMatchObject({ executionOwner: 'legacy', status: 'connected' })
    service.clearLocalCoreTargetClient()
    expect(service.getCoreTargetGeneration()).toBe(mainEpoch + 2)
    expect(runCoreWindow(id, service.getCoreTargetGeneration)).toBe(windowEpoch + 2)
    expect(emissions.at(-1)).toMatchObject({ currentId: 'local', generation: windowEpoch + 2 })
  } finally { window.webContents.send = send; service.disposeWindowCore(id); window.destroy(); allWindows.mockRestore(); service.clearLocalCoreTargetClient() }
})

import * as React from 'react'
import { createStore } from 'jotai'
import { coreTargetsAtom } from '../../renderer/atoms/core-target-atoms'
import { applyAgentEvent, agentStreamingStatesAtom, type AgentStreamState } from '../../renderer/atoms/agent-atoms'
import type { CoreTargetsSnapshot } from '../../types/settings'
import type { AgentContextUsageSnapshot } from '@profer/shared'
import { useSessionContextUsage } from '../../renderer/components/agent/use-session-context-usage'


// 执行真实 React hook 和 Jotai；仅手动调度 hook，不冒充 React DOM。
function harness<T>(renderHook: () => T, store: ReturnType<typeof createStore>, onStateWrite?: () => void) {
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
      const [value, dispatch] = useReducer((previous, action) => typeof action === 'function' ? action(previous) : action, initial, previous => typeof previous === 'function' ? previous() : previous)
      return [value, (action: unknown) => { onStateWrite?.(); (dispatch as (action: unknown) => void)(action) }]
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


// 父集成：真实 Main service/listCoreTargets -> 真实 hook/Jotai；IPC 读取和 CoreClient 仍为 fixture double。
const bridgeTick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
function bridgeUsage(coreId: string, inputTokens = 42) { return { coreId, sessionId: 's', runId: 'r', startedAt: 100, inputTokens, usageUpdatedAt: 150, contextWindow: 200000 } }
function bridgeFixture(sessionId: string, live?: Partial<AgentStreamState>) {
  const store = createStore(); store.set(coreTargetsAtom, service.listCoreTargets())
  store.set(agentStreamingStatesAtom, new Map([[sessionId, { content: '', toolActivities: [], running: false, ...live }]]))
  const requestIds: string[] = []; let stateWrites = 0
  let read: () => Promise<AgentContextUsageSnapshot | null> = async () => null
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: { getAgentContextUsageSnapshot: (id: string) => { requestIds.push(id); return read() } } } })
  const hook = harness(() => useSessionContextUsage(sessionId, store.get(agentStreamingStatesAtom).get(sessionId)), store, () => { stateWrites++ })
  return { store, hook, requestIds, get stateWrites() { return stateWrites }, get calls() { return requestIds.length }, setRead(next: typeof read) { read = next },
    // 直接使用生产者发布的对象，不手造 Main 字段。
    sync() { const last = published.filter(item => item.channel === 'core-target:changed').at(-1)?.data; expect(last).toEqual(service.listCoreTargets()); store.set(coreTargetsAtom, last as CoreTargetsSnapshot) },
    cleanup() { hook.unmount(); if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') },
  }
}

test('parent bridge: local desktop usage is always served; local client injection no longer gates it', async () => {
  await service.selectCoreTarget('local'); service.clearLocalCoreTargetClient(); service.publishCoreTargetsSnapshot()
  const f = bridgeFixture('s', { inputTokens: 808 })
  try {
    f.setRead(async () => bridgeUsage('local-core'))
    f.sync(); expect(f.hook.render()?.inputTokens).toBe(808); await bridgeTick(); expect(f.calls).toBe(0)
    const client = new FixtureCoreClient({ baseUrl: 'http://local-parent.test' }) as unknown as Parameters<typeof service.setLocalCoreClient>[0]
    service.setLocalCoreClient(client, { coreId: 'local-core', protocolVersion: 1, version: 'fixture', capabilities: ['sessions.read'] })
    f.sync(); expect(f.hook.render()?.inputTokens).toBe(808); await bridgeTick(); expect(f.calls).toBe(0)
    service.clearLocalCoreTargetClient(); f.sync(); expect(f.hook.render()?.inputTokens).toBe(808); await bridgeTick(); expect(f.calls).toBe(0)
  } finally { f.cleanup(); service.clearLocalCoreTargetClient() }
})

test('parent bridge: actual same-Core endpoint commit advances generation and refreshes saved reading; catalog-only publication does not', async () => {
  network.set(A, 'core-one'); network.set(B, 'core-one')
  const target = service.listCoreTargets().targets.find(t => t.coreId === 'core-one')!
  await service.selectCoreTarget(target.id)
  const before = service.listCoreTargets()
  const f = bridgeFixture(service.namespaceCoreSessionId('s', 'core-one'))
  try {
    f.setRead(async () => bridgeUsage('core-one')); f.hook.render(); await bridgeTick(); expect(f.hook.render()?.inputTokens).toBe(42)
    const selected = before.targets.find(t => t.id === target.id)!
    const alternate = selected.endpoints!.find(e => e.id !== selected.selectedEndpointId)!
    f.setRead(async () => bridgeUsage('core-one', 80))
    await service.selectCoreEndpoint(target.id, alternate.id)
    expect(service.listCoreTargets().generation).toBe(before.generation + 1)
    f.sync(); expect(f.hook.render()).toBeNull(); await bridgeTick(); expect(f.hook.render()?.inputTokens).toBe(80); expect(f.calls).toBe(2); expect(f.requestIds).toEqual(Array(2).fill(service.namespaceCoreSessionId('s', 'core-one')))
    await service.updateCoreTarget(target.id, { name: 'parent catalog only' }); f.sync(); expect(f.hook.render()?.inputTokens).toBe(80); await bridgeTick(); expect(f.calls).toBe(2)
  } finally { f.cleanup(); await service.selectCoreTarget('local') }
})

test('parent bridge: actual Main target snapshot plus reducer compact ABA rejects pending publication before render and rereads', async () => {
  const target = service.listCoreTargets().targets.find(t => t.coreId === 'core-one')!
  await service.selectCoreTarget(target.id)
  const id = service.namespaceCoreSessionId('s', 'core-one')
  const f = bridgeFixture(id, { running: true, runId: 'r', startedAt: 100, isCompacting: false })
  let resolve!: (usage: AgentContextUsageSnapshot) => void
  const old = new Promise<AgentContextUsageSnapshot>(done => { resolve = done })
  try {
    f.setRead(() => old); expect(f.hook.render()).toBeNull()
    const dispatch = (type: 'compacting' | 'compact_complete') => f.store.set(agentStreamingStatesAtom, previous => new Map(previous).set(id, applyAgentEvent(previous.get(id)!, { type })))
    dispatch('compacting'); dispatch('compact_complete')
    const before = f.stateWrites
    resolve(bridgeUsage('core-one')); await bridgeTick()
    // 尚未再次render，单独固定回调提前拒绝；不能只靠新request隐藏旧saved。
    expect(f.stateWrites).toBe(before)
    f.setRead(async () => bridgeUsage('core-one', 80)); expect(f.hook.render()).toBeNull(); await bridgeTick(); expect(f.hook.render()?.inputTokens).toBe(80); expect(f.calls).toBe(2); expect(f.stateWrites).toBe(before + 1)
  } finally { resolve(bridgeUsage('core-one')); f.cleanup(); await service.selectCoreTarget('local') }
})


test('local status subscriptions: active windows reopen once; inactive remote, retired, cleared and disposed callbacks are inert', async () => {
  const { runCoreWindow } = await import('./core-window-scope')
  const localWindowId = 8091, remoteWindowId = 8092
  const { updateLocalCoreStatus } = await import('./core-local-service')
  updateLocalCoreStatus('running')
  await service.selectCoreTarget('local'); service.clearLocalCoreTargetClient()
  const first = new FixtureCoreClient({ baseUrl: 'http://local-status-first.test' })
  const second = new FixtureCoreClient({ baseUrl: 'http://local-status-second.test' })
  const asClient = (value: FixtureCoreClient) => value as unknown as Parameters<typeof service.setLocalCoreClient>[0]
  const remoteTarget = service.listCoreTargets().targets.find(target => target.kind === 'remote' && target.coreId === 'core-one')!
  const firstCallbacks: Array<(status: import('./core-client').CoreConnectionStatus) => void> = []
  const localWindow = new BrowserWindow({ show: false }), remoteWindow = new BrowserWindow({ show: false })
  Object.defineProperty(localWindow.webContents, 'id', { value: localWindowId, configurable: true })
  Object.defineProperty(remoteWindow.webContents, 'id', { value: remoteWindowId, configurable: true })
  localWindow.webContents.isDestroyed = () => false; remoteWindow.webContents.isDestroyed = () => false
  const remoteEmissions: unknown[] = [], localEmissions: unknown[] = []
  localWindow.webContents.send = (channel, payload) => { if (channel === 'core-target:changed') localEmissions.push(payload) }
  remoteWindow.webContents.send = (channel, payload) => { if (channel === 'core-target:changed') remoteEmissions.push(payload) }
  const windows = spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([previewWindow, localWindow, remoteWindow])
  try {
    service.setLocalCoreClient(asClient(first))
    const initial = service.getCoreTargetGeneration()
    service.setLocalCoreClient(asClient(first))
    expect(service.getCoreTargetGeneration()).toBe(initial)
    expect(first.statusCallbacks()).toHaveLength(1)
    await service.initializeWindowCore(localWindowId)
    await service.initializeWindowCore(remoteWindowId)
    await runCoreWindow(remoteWindowId, () => service.selectCoreTarget(remoteTarget.id))
    await bridgeTick()
    const remoteBefore = runCoreWindow(remoteWindowId, service.listCoreTargets)
    const remoteCount = remoteEmissions.length
    const localBefore = runCoreWindow(localWindowId, service.getCoreTargetGeneration)
    firstCallbacks.push(...first.statusCallbacks())
    expect(firstCallbacks).toHaveLength(3)
    first.emitStatus('error')
    expect(service.getCoreTargetGeneration()).toBe(initial)
    expect(service.listCoreTargets().targets[0]?.status).toBe('connected')
    expect(runCoreWindow(localWindowId, service.getCoreTargetGeneration)).toBe(localBefore)
    first.emitStatus('closed'); first.emitStatus('connecting')
    // 本机直跑不随本机客户端状态变化；generation 仍只在恢复完成时推进。
    expect(service.listCoreTargets().targets[0]?.status).toBe('connected')
    expect(service.getCoreTargetGeneration()).toBe(initial)
    first.emitStatus('open')
    expect(service.getCoreTargetGeneration()).toBe(initial + 1)
    expect(runCoreWindow(localWindowId, service.getCoreTargetGeneration)).toBe(localBefore + 1)
    expect(localEmissions.at(-1)).toMatchObject({ currentId: 'local', generation: localBefore + 1 })
    const localCount = localEmissions.length, publishedCount = published.length
    first.emitStatus('open')
    expect(service.getCoreTargetGeneration()).toBe(initial + 1)
    expect(localEmissions).toHaveLength(localCount)
    expect(published).toHaveLength(publishedCount)
    expect(runCoreWindow(remoteWindowId, service.listCoreTargets)).toEqual(remoteBefore)
    expect(remoteEmissions).toHaveLength(remoteCount)
    service.setLocalCoreClient(asClient(second))
    expect(first.statusCallbacks()).toHaveLength(0)
    const replaced = service.listCoreTargets(), afterReplace = published.length
    // Simulate already-dispatched callbacks even after their unsubscription.
    for (const callback of firstCallbacks) { callback('closed'); callback('open') }
    first.emitStatus('error')
    expect(service.listCoreTargets()).toEqual(replaced)
    expect(published).toHaveLength(afterReplace)
    const secondCallbacks = second.statusCallbacks()
    expect(secondCallbacks).toHaveLength(3)
    service.disposeWindowCore(localWindowId); localWindow.destroy()
    expect(second.statusCallbacks()).toHaveLength(2)
    const disposedCount = localEmissions.length
    service.clearLocalCoreTargetClient()
    expect(second.statusCallbacks()).toHaveLength(0)
    const cleared = service.listCoreTargets(), clearedCount = published.length
    for (const callback of secondCallbacks) { callback('closed'); callback('open') }
    second.emitStatus('open')
    expect(service.listCoreTargets()).toEqual(cleared)
    expect(published).toHaveLength(clearedCount)
    expect(localEmissions).toHaveLength(disposedCount)
    expect(runCoreWindow(remoteWindowId, service.getCoreTargetGeneration)).toBe(remoteBefore.generation)
  } finally {
    service.disposeWindowCore(localWindowId); service.disposeWindowCore(remoteWindowId)
    service.clearLocalCoreTargetClient(); windows.mockRestore(); localWindow.destroy(); remoteWindow.destroy(); updateLocalCoreStatus('starting')
  }
})

describe('删除 SSH 环境（真实环境服务、窗口路由和目标存储）', () => {
  const baseUrl = 'http://127.0.0.1:29317'
  const coreId = 'ssh-delete-core'
  network.set(baseUrl, coreId)
  mock.module('./ssh-environment', () => ({
    openSshEnvironment: async () => ({
      endpoint: { baseUrl, coreId, token: 'fixture-only' }, stop() {}, onExit() {},
    }),
  }))

  test('删除唯一 SSH 线路：同步释放两窗引用，重读无临时目标，显式恢复前禁止新任务', async () => {
    const env = await import('./execution-environment-service')
    const { runCoreWindow } = await import('./core-window-scope')
    const { readCoreTargetStore } = await import('./core-target-store')
    const ssh = await env.createEnvironment({ name: '纯 SSH', kind: 'ssh', sshHost: 'fixture' })
    const { targetId } = await env.openEnvironment(ssh.id)
    const endpointId = service.getEnvironmentRoute().endpointId!
    await expect(service.removeCoreEndpoint(targetId, endpointId)).rejects.toThrow('请先选用另一条地址')
    // 建窗握手持有旧文件快照，若删除不等它提交，迟到的写入将复活已删线路。
    let release!: () => void
    identityGate = new Promise<void>(resolve => { release = resolve })
    const ready = service.initializeWindowCore(7091)
    try {
      await Bun.sleep(0)
      const deleting = env.deleteEnvironment(ssh.id)
      await Bun.sleep(0)
      release()
      await ready
      expect((await deleting).currentId).toBeUndefined()
      const saved = readCoreTargetStore(storePath)
      expect(saved.targets.some(t => t.id === targetId)).toBe(false)
      expect(saved.preferredId).not.toBe(targetId)
      for (const win of [undefined, 7091]) {
        runCoreWindow(win, () => {
          expect(service.getEnvironmentRoute().endpointId).toBeUndefined()
          expect(env.listEnvironments().currentId).toBeUndefined()
          expect(() => env.assertExecutionEnvironment()).toThrow('不可用')
        })
      }
      const calls = identityCalls.length
      await runCoreWindow(7091, service.activateSavedCoreTarget)
      expect(identityCalls.slice(calls)).not.toContain(baseUrl)
    } finally {
      release()
      identityGate = undefined
      service.disposeWindowCore(7091)
      await env.openLocalEnvironment()
    }
  })

  test('同机配对和 SSH：只移除 SSH，不接管另一窗口的配对连接，不到网络探活', async () => {
    const env = await import('./execution-environment-service')
    const { runCoreWindow } = await import('./core-window-scope')
    const { readCoreTargetStore } = await import('./core-target-store')
    const lan = 'https://ssh-delete.example.test'
    network.set(lan, coreId)
    const target = await service.savePairedCoreTarget({ name: '配对设备', coreId, endpoints: [lan],
      identityPin: `sha256/${Buffer.alloc(32, 1).toString('base64')}`, bindingId: 'keep', credential: 'fixture' })
    const savedTarget = () => readCoreTargetStore(storePath).targets.find(t => t.id === target.id)!
    const paired = savedTarget().endpoints.find(ep => ep.bindingId === 'keep')!
    const ssh = await env.createEnvironment({ name: '混合 SSH', kind: 'ssh', sshHost: 'fixture' })
    await service.selectCoreTarget(target.id)
    const client = service.getActiveCoreClient()
    await service.initializeWindowCore(7092)
    try {
      await runCoreWindow(7092, () => env.openEnvironment(ssh.id))
      expect(savedTarget().selectedEndpointId).not.toBe(paired.id)
      const calls = identityCalls.length
      await env.deleteEnvironment(ssh.id)
      expect(savedTarget().endpoints).toEqual([paired])
      expect(savedTarget().selectedEndpointId).toBe(paired.id)
      expect(service.getActiveCoreClient()).toBe(client)
      expect(service.currentCorePrincipal()).toBe('paired')
      expect(runCoreWindow(7092, service.getActiveCoreClient)).toBeNull()
      expect(runCoreWindow(7092, service.getEnvironmentRoute).endpointId).toBeUndefined()
      expect(runCoreWindow(7092, env.listEnvironments).currentId).toBeUndefined()
      expect(identityCalls.length).toBe(calls)
    } finally { service.disposeWindowCore(7092); await env.openLocalEnvironment() }
  })
})
