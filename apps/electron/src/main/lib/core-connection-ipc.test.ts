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

// 渠道写入必须落到真正持有渠道的 Core：只有远程/独立 Core；本机直跑的渠道由桌面自己管理。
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
  const remote = channelClient()
  let state = { currentId: 'remote', generation: 2, targets: [{ id: 'remote' }] }
  let remoteClient: ChannelClient | null = remote
  const deps = {
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    CORE_TARGET_IPC_CHANNELS, listCoreTargets: () => state,
    getActiveCoreClient: () => remoteClient,
  }
  new Function(...Object.keys(deps), channelScript)(...Object.values(deps))
  return { handlers, remote,
    setState: (next: typeof state) => { state = next },
    setRemoteClient: (client: ChannelClient | null) => { remoteClient = client } }
}

describe('Core 渠道写入归属', () => {
  test('本机直跑：渠道由桌面持有，拒绝直写且不触达 Core', async () => {
    const h = channelHarness(); h.setState({ currentId: 'local', generation: 2, targets: [{ id: 'local' }] })
    await expect(h.handlers.get('core-target:create-channel')!({}, { name: 'x' })).rejects.toThrow('由桌面管理')
    expect(h.remote.calls).toEqual([])
  })
  test('远程 Core：增删改/取模型/测试都写入所属 Core', async () => {
    const h = channelHarness()
    const input = { name: 'Profer', provider: 'anthropic' }
    await expect(h.handlers.get('core-target:create-channel')!({}, input)).resolves.toMatchObject({ id: 'created' })
    await expect(h.handlers.get('core-target:update-channel')!({}, 'ch', { name: 'Renamed' })).resolves.toMatchObject({ id: 'ch' })
    await h.handlers.get('core-target:delete-channel')!({}, 'ch')
    await h.handlers.get('core-target:fetch-models')!({}, { provider: 'anthropic', baseUrl: 'https://mock.invalid', apiKey: 'k' })
    await expect(h.handlers.get('core-target:test-channel')!({}, { provider: 'anthropic', baseUrl: 'https://mock.invalid', apiKey: 'k' })).resolves.toMatchObject({ success: true })
    expect(h.remote.calls.map(call => call[0])).toEqual(['createChannel', 'updateChannel', 'deleteChannel', 'fetchChannelModels', 'testChannel'])
  })
  test('远程 Core 未连接时明确失败', async () => {
    const h = channelHarness(); h.setRemoteClient(null)
    await expect(h.handlers.get('core-target:create-channel')!({}, { name: 'x' })).rejects.toThrow('当前远程内核未连接')
  })
  test('响应返回前切换代际：旧渠道响应被丢弃', async () => {
    const h = channelHarness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.setRemoteClient({ ...channelClient(), createChannel: async () => { await gate; return { id: 'late' } } })
    const pending = h.handlers.get('core-target:create-channel')!({}, { name: 'x' })
    h.setState({ currentId: 'remote', generation: 3, targets: [{ id: 'remote' }] })
    release()
    await expect(pending).rejects.toThrow('已切换')
  })
})
