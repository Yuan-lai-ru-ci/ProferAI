import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { CORE_CONNECTION_IPC_CHANNELS } from '../../types/core-connection'
import { CORE_TARGET_IPC_CHANNELS } from '../../types'

const source = readFileSync(new URL('./core-target-ipc.ts', import.meta.url), 'utf8')
const start = source.indexOf('  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.STATE')
const end = source.indexOf('  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.LIST', start)
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end))

describe('Core connection IPC contract', () => {
  test('every management operation validates the sender before accessing credentials or storage', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const calls: unknown[][] = []
    let allowed = false
    const services = Object.fromEntries(['getCoreConnectionState', 'retryLocalCoreConnection', 'setCoreSharing', 'createCoreInvitation', 'pairCoreInvitation', 'pairAndSelectCoreInvitation', 'revokeCoreBinding'].map(name => [name, (...args: unknown[]) => { calls.push([name, ...args]); return name }]))
    const deps = {
      ...services, CORE_CONNECTION_IPC_CHANNELS,
      ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
      authorize: () => { if (!allowed) throw new Error('unauthorized') },
    }
    new Function(...Object.keys(deps), script)(...Object.values(deps))
    expect(handlers.size).toBe(7)
    expect(handlers.has('core-connection:enable-local')).toBe(false)
    for (const handler of handlers.values()) expect(() => handler({ sender: 'untrusted' }, 'payload')).toThrow('unauthorized')
    expect(calls).toEqual([])
    allowed = true
    handlers.get(CORE_CONNECTION_IPC_CHANNELS.SET_SHARING)!({}, true)
    handlers.get(CORE_CONNECTION_IPC_CHANNELS.PAIR)!({}, 'isolated-invitation', 'https://127.0.0.1:17788')
    handlers.get(CORE_CONNECTION_IPC_CHANNELS.REVOKE)!({}, 'device-id')
    handlers.get(CORE_CONNECTION_IPC_CHANNELS.INVITE)!({}, 1800, 900)
    handlers.get(CORE_CONNECTION_IPC_CHANNELS.PAIR_AND_SELECT)!({}, 'new-invitation', 'https://127.0.0.1:17789')
    expect(calls).toEqual([['setCoreSharing', true], ['pairCoreInvitation', 'isolated-invitation', 'https://127.0.0.1:17788'], ['revokeCoreBinding', 'device-id'], ['createCoreInvitation', 1800, 900], ['pairAndSelectCoreInvitation', 'new-invitation', 'https://127.0.0.1:17789']])
  })
})

// 渠道写入必须落到真正持有渠道的 Core：远程 Core 或独立本机 Core；
// 嵌入式本机 Core 的渠道仍由桌面持有并单向同步。
const channelSource = readFileSync(new URL('./core-target-ipc.ts', import.meta.url), 'utf8')
const channelStart = channelSource.indexOf('  const coreChannelClient = () => {')
const channelEnd = channelSource.indexOf('  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.TEST,', channelStart)
if (channelStart < 0 || channelEnd < channelStart) throw new Error('Core 渠道 IPC 边界缺失')
const channelScript = new Bun.Transpiler({ loader: 'ts' }).transformSync(channelSource.slice(channelStart, channelEnd))

interface ChannelClient { calls: Array<[string, ...unknown[]]>; createChannel: (input: unknown) => Promise<unknown>; updateChannel: (id: string, input: unknown) => Promise<unknown>; deleteChannel: (id: string) => Promise<void>; fetchChannelModels: (input: unknown) => Promise<unknown>; testChannel: (input: unknown) => Promise<unknown> }
function channelClient(): ChannelClient {
  const calls: Array<[string, ...unknown[]]> = []
  return {
    calls,
    createChannel: async input => { calls.push(['createChannel', input]); return { id: 'created', input } },
    updateChannel: async (id, input) => { calls.push(['updateChannel', id, input]); return { id, input } },
    deleteChannel: async id => { calls.push(['deleteChannel', id]) },
    fetchChannelModels: async input => { calls.push(['fetchChannelModels', input]); return { models: [] } },
    testChannel: async input => { calls.push(['testChannel', input]); return { success: true } },
  }
}
function channelHarness() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const local = channelClient(), remote = channelClient()
  let state = { currentId: 'local', generation: 2, targets: [{ id: 'local' }] }
  let independent = true
  let localClient: ChannelClient | null = local
  let remoteClient: ChannelClient | null = remote
  const deps = {
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    CORE_TARGET_IPC_CHANNELS, listCoreTargets: () => state,
    isIndependentLocalCore: () => independent,
    getLocalCoreClient: () => localClient, getActiveCoreClient: () => remoteClient,
  }
  new Function(...Object.keys(deps), channelScript)(...Object.values(deps))
  return { handlers, local, remote,
    setState: (next: typeof state) => { state = next }, setIndependent: (value: boolean) => { independent = value },
    setLocalClient: (client: ChannelClient | null) => { localClient = client }, setRemoteClient: (client: ChannelClient | null) => { remoteClient = client } }
}

describe('Core 渠道写入归属', () => {
  test('独立本机 Core：增删改/取模型/测试都写入自持 Core', async () => {
    const h = channelHarness()
    const input = { name: 'Profer', provider: 'anthropic' }
    await expect(h.handlers.get('core-target:create-channel')!({}, input)).resolves.toMatchObject({ id: 'created' })
    await expect(h.handlers.get('core-target:update-channel')!({}, 'ch', { name: 'Renamed' })).resolves.toMatchObject({ id: 'ch' })
    await h.handlers.get('core-target:delete-channel')!({}, 'ch')
    await h.handlers.get('core-target:fetch-models')!({}, { provider: 'anthropic', baseUrl: 'https://mock.invalid', apiKey: 'k' })
    await expect(h.handlers.get('core-target:test-channel')!({}, { provider: 'anthropic', baseUrl: 'https://mock.invalid', apiKey: 'k' })).resolves.toMatchObject({ success: true })
    expect(h.local.calls.map(call => call[0])).toEqual(['createChannel', 'updateChannel', 'deleteChannel', 'fetchChannelModels', 'testChannel'])
    expect(h.remote.calls).toEqual([])
  })
  test('嵌入式本机 Core：渠道由桌面持有，拒绝直写且不触达客户端', async () => {
    const h = channelHarness(); h.setIndependent(false)
    await expect(h.handlers.get('core-target:create-channel')!({}, { name: 'x' })).rejects.toThrow('由桌面管理')
    expect(h.local.calls).toEqual([])
  })
  test('远程 Core：走远程客户端，未连接时明确失败', async () => {
    const h = channelHarness(); h.setState({ currentId: 'remote', generation: 7, targets: [{ id: 'remote' }] })
    await expect(h.handlers.get('core-target:create-channel')!({}, { name: 'x' })).resolves.toMatchObject({ id: 'created' })
    expect(h.remote.calls.map(call => call[0])).toEqual(['createChannel'])
    h.setRemoteClient(null)
    await expect(h.handlers.get('core-target:create-channel')!({}, { name: 'x' })).rejects.toThrow('当前远程内核未连接')
  })
  test('响应返回前切换代际：旧渠道响应被丢弃', async () => {
    const h = channelHarness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.setLocalClient({ ...channelClient(), createChannel: async () => { await gate; return { id: 'late' } } })
    const pending = h.handlers.get('core-target:create-channel')!({}, { name: 'x' })
    h.setState({ currentId: 'local', generation: 3, targets: [{ id: 'local' }] })
    release()
    await expect(pending).rejects.toThrow('已切换')
  })
})
