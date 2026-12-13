import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { ipcMain } from 'electron'
import { readFileSync } from 'node:fs'
import { AGENT_IPC_CHANNELS, type AgentWorkspace, type GlobalMcpDefinition } from '@profer/shared'
import type { CoreTargetsSnapshot } from '../../types/settings'
import { CoreClient } from './core-client'
import * as targets from './core-target-service'
import * as localBridge from './core-local-bridge'
import * as ownership from './core-business-ownership'
import * as localMode from './core-local-mode'
import * as workspaceStore from './agent-workspace-manager'
import * as globalStore from './global-mcp-store'
import { registerGlobalMcpIpc } from './global-mcp-ipc'
import { captureCoreNativeRoute } from './core-native-routing'

// Keep only Electron transport/target/store dependencies doubled. Execute real
// global MCP registrations plus real resource and native routes; no legacy guard
// function slices that omit the now-supported Core route.
const restores: Array<() => void> = []
function tracked<T extends { mockRestore(): void }>(spy: T): T {
  restores.push(() => spy.mockRestore())
  return spy
}
afterEach(() => { for (const restore of restores.reverse()) restore(); restores.length = 0 })
type Handler = Parameters<typeof ipcMain.handle>[1]
function registeredMcp() {
  const handlers = new Map<string, Handler>()
  const registration = spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, handler) })
  try { registerGlobalMcpIpc() } finally { registration.mockRestore() }
  return async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`Actual MCP handler not registered: ${channel}`)
    return handler({} as Electron.IpcMainInvokeEvent, ...args)
  }
}
function targetState(targetId: string, owned: boolean, client: CoreClient | null, capabilities: string[]) {
  const state: CoreTargetsSnapshot = { currentId: targetId, generation: 4, targets: [{ id: targetId, name: targetId, kind: targetId === 'local' ? 'local' : 'remote', status: client ? 'connected' : 'disconnected', capabilities }] }
  tracked(spyOn(targets, 'listCoreTargets').mockReturnValue(state))
  tracked(spyOn(targets, 'getActiveCoreClient').mockReturnValue(client))
  tracked(spyOn(localBridge, 'getLocalCoreClient').mockReturnValue(client))
  tracked(spyOn(ownership, 'localCoreOwnsBusinessData').mockReturnValue(owned))
  return { __proferCoreResourceScope: { targetId, generation: state.generation } }
}
function forbidDesktopMcp() {
  let accesses = 0
  const forbidden = (): never => { accesses++; throw new Error('禁止本机访问') }
  tracked(spyOn(workspaceStore, 'listAgentWorkspaces').mockImplementation(forbidden))
  tracked(spyOn(workspaceStore, 'listWorkspaceGlobalMcpServers').mockImplementation(forbidden))
  tracked(spyOn(globalStore, 'listGlobalMcpServers').mockImplementation(forbidden))
  tracked(spyOn(globalStore, 'saveGlobalMcpServer').mockImplementation(forbidden))
  tracked(spyOn(globalStore, 'deleteGlobalMcpServer').mockImplementation(forbidden))
  return () => accesses
}
const definition: GlobalMcpDefinition = { name: 'fixture', workspaceIds: ['w'], entry: { type: 'http', url: 'https://fixture.invalid', enabled: false } }
const operations = [
  [AGENT_IPC_CHANNELS.LIST_GLOBAL_MCP, []],
  [AGENT_IPC_CHANNELS.LIST_WORKSPACE_GLOBAL_MCP, ['ws']],
  [AGENT_IPC_CHANNELS.SAVE_GLOBAL_MCP, [definition, 'create']],
  [AGENT_IPC_CHANNELS.DELETE_GLOBAL_MCP, ['fixture']],
] as const

describe('Core资源不可用时fail closed，只有真正legacy访问桌面', () => {
  for (const targetId of ['remote', 'local']) {
    test.each([
      { capabilities: ['resources.manage'], online: true, error: '不支持资源操作' },
      { capabilities: ['resources.manage', 'resources.operations.v1'], online: true, error: '不支持资源操作' },
      { capabilities: ['sessions.read'], online: true, error: 'resources.manage' },
      { capabilities: ['resources.manage'], online: false, error: '未连接' },
    ])(`全局MCP ${targetId} owned不支持/paired/断连拒绝四入口且不访问本机 %j`, async ({ capabilities, online, error }) => {
      let calls = 0
      const client = { resourceOperation: async () => { calls++; return [] } } as unknown as CoreClient
      const scope = targetState(targetId, true, online ? client : null, [...capabilities])
      const accesses = forbidDesktopMcp()
      const invoke = registeredMcp()
      for (const [channel, args] of operations) await expect(invoke(channel, ...args, scope)).rejects.toThrow(error)
      expect(accesses()).toBe(0)
      expect(calls).toBe(0)
    })
  }

  test('已广告的全局MCP经实际handler路由至Core，不能调用桌面fallback', async () => {
    const received: unknown[] = []
    const client = { resourceOperation: async (operation: string, args: unknown[]) => { received.push(operation, args); return ['owned-core'] } } as unknown as CoreClient
    const names = ['listGlobalMcpServers', 'listWorkspaceGlobalMcpServers', 'saveGlobalMcpServer', 'deleteGlobalMcpServer']
    const scope = targetState('remote', true, client, ['resources.manage', 'resources.operations.v1', ...names.map(name => `resource:${name}`)])
    const accesses = forbidDesktopMcp()
    const invoke = registeredMcp()
    for (const [channel, args] of operations) expect(await invoke(channel, ...args, scope)).toEqual(['owned-core'])
    expect(received).toEqual(names.flatMap((name, index) => [name, [...operations[index]![1]]]))
    expect(accesses()).toBe(0)
  })

  test('真正legacy全局MCP成功读写，旧fallback断言保留', async () => {
    targetState('local', false, null, [])
    const writes: string[] = []
    tracked(spyOn(workspaceStore, 'listAgentWorkspaces').mockReturnValue([{ id: 'w', slug: 'ws' } as AgentWorkspace]))
    tracked(spyOn(globalStore, 'listGlobalMcpServers').mockReturnValue([]))
    tracked(spyOn(workspaceStore, 'listWorkspaceGlobalMcpServers').mockReturnValue([{ name: 'shared', enabled: true, shadowed: false }]))
    tracked(spyOn(globalStore, 'saveGlobalMcpServer').mockImplementation(() => { writes.push('save') }))
    tracked(spyOn(globalStore, 'deleteGlobalMcpServer').mockImplementation(() => { writes.push('delete') }))
    const invoke = registeredMcp()
    expect(await invoke(AGENT_IPC_CHANNELS.LIST_GLOBAL_MCP)).toEqual([])
    expect(await invoke(AGENT_IPC_CHANNELS.LIST_WORKSPACE_GLOBAL_MCP, 'ws')).toEqual([{ name: 'shared', enabled: true, shadowed: false }])
    await invoke(AGENT_IPC_CHANNELS.SAVE_GLOBAL_MCP, definition, 'create')
    await invoke(AGENT_IPC_CHANNELS.DELETE_GLOBAL_MCP, definition.name)
    expect(writes).toEqual(['save', 'delete'])
  })
})

/** Only execute the actual current context IPC registration, not a copied branch. */
function contextHandler(desktopRead: (id: string) => Promise<unknown>, channel: 'GET_CONTEXT_USAGE_SNAPSHOT' | 'GET_WORK_POLICY' = 'GET_CONTEXT_USAGE_SNAPSHOT') {
  const source = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  const start = source.indexOf(`  ipcMain.handle(AGENT_IPC_CHANNELS.${channel},`)
  const end = source.indexOf('\n  })', start)
  if (start < 0 || end < start) throw new Error('Actual context IPC registration boundary changed')
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end + 5))
  let handler: Handler | undefined
  const deps = { ipcMain: { handle: (_channel: string, listener: Handler) => { handler = listener } }, AGENT_IPC_CHANNELS, captureCoreNativeRoute, getAgentContextUsageSnapshot: desktopRead, getAgentWorkPolicy: desktopRead }
  new Function(...Object.keys(deps), js)(...Object.values(deps))
  if (!handler) throw new Error('Actual context IPC did not register')
  const invoke = handler
  return (id: string) => Promise.resolve().then(() => invoke({} as Electron.IpcMainInvokeEvent, id))
}
function nativeRoute(targetId: 'local' | 'remote', enabled: boolean, client: CoreClient | null) {
  let generation = 5
  tracked(spyOn(targets, 'getCurrentCoreTargetId').mockReturnValue(targetId))
  tracked(spyOn(targets, 'currentCoreId').mockReturnValue('core-fixture'))
  tracked(spyOn(targets, 'getCoreTargetGeneration').mockImplementation(() => generation))
  tracked(spyOn(targets, 'getActiveCoreClient').mockReturnValue(client))
  tracked(spyOn(localBridge, 'getLocalCoreClient').mockReturnValue(client))
  tracked(spyOn(localMode, 'isLocalCoreEnabled').mockReturnValue(enabled))
  return { id: targetId === 'local' ? 's' : targets.namespaceCoreSessionId('s', 'core-fixture'), switchGeneration: () => { generation++ } }
}

describe('上下文快照执行当前IPC和真实Core native route', () => {
  test.each(['local', 'remote'] as const)('%s连接时从Core读取原session id，不读桌面', async targetId => {
    const ids: string[] = []
    const client = { getContextUsageSnapshot: async (id: string) => { ids.push(id); return { inputTokens: 84 } } } as unknown as CoreClient
    const route = nativeRoute(targetId, true, client)
    let desktopReads = 0
    const invoke = contextHandler(async () => { desktopReads++; return { inputTokens: 42 } })
    expect(await invoke(route.id)).toEqual({ inputTokens: 84 })
    expect(ids).toEqual(['s']); expect(desktopReads).toBe(0)
  })

  test.each(['local', 'remote'] as const)('%s owned断连拒绝，不读桌面', async targetId => {
    const route = nativeRoute(targetId, true, null)
    let reads = 0
    const invoke = contextHandler(async () => { reads++; return { inputTokens: 42 } })
    await expect(invoke(route.id)).rejects.toThrow('未连接')
    expect(reads).toBe(0)
  })

  test('只有明确legacy上下文走桌面fallback', async () => {
    const route = nativeRoute('local', false, null)
    const ids: string[] = []
    const invoke = contextHandler(async id => { ids.push(id); return { inputTokens: 42 } })
    expect(await invoke(route.id)).toEqual({ inputTokens: 42 })
    expect(ids).toEqual(['s'])
  })

  test('Core上下文迟到时真实route检查代次，不能交付前Core结果', async () => {
    let release!: (value: unknown) => void
    const reading = new Promise(resolve => { release = resolve })
    const client = { getContextUsageSnapshot: () => reading } as unknown as CoreClient
    const route = nativeRoute('remote', true, client)
    let reads = 0
    const invoke = contextHandler(async () => { reads++; return { inputTokens: 42 } })
    const pending = invoke(route.id)
    const result = pending.then(() => null, error => error as Error)
    await Promise.resolve()
    route.switchGeneration(); release({ inputTokens: 84 })
    expect((await result)?.message).toContain('Core 已切换')
    expect(reads).toBe(0)
  })
})


describe('会话工作策略 IPC', () => {
  test('桌面会话读取本机策略', async () => {
    const route = nativeRoute('local', false, null)
    const read = contextHandler(async id => ({ id, phase: 'preview' }), 'GET_WORK_POLICY')
    expect(await read(route.id)).toEqual({ id: 's', phase: 'preview' })
  })
  test.each(['local', 'remote'] as const)('%s 使用所属 Core，切换后丢弃结果', async targetId => {
    const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async url => {
      expect(String(url)).toEndWith('/sessions/s/work-policy')
      return Response.json({ phase: 'running' })
    } })
    const route = nativeRoute(targetId, true, client)
    const read = contextHandler(async () => { throw new Error('不应回退到桌面') }, 'GET_WORK_POLICY')
    expect(await read(route.id)).toEqual({ phase: 'running' })
    const pending = read(route.id)
    await Promise.resolve()
    route.switchGeneration()
    await expect(pending).rejects.toThrow('Core 已切换')
  })
})
