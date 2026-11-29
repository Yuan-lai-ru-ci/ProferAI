import { afterAll, expect, spyOn, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ipcMain } from 'electron'
import { USER_PROFILE_IPC_CHANNELS, type CoreTargetsSnapshot, type ProfileAccessSupport, type UserProfile } from '../../types'
import { CoreClient } from './core-client'

/**
 * 版本矩阵：新版桌面连接「没有档案密码接口」的旧 Core（0.1.17 语义）。
 *
 * 旧 Core 的真实行为：
 * - paired：/profile/access 被旧配对策略整体拒绝（403 owner_only）；档案领域操作返回
 *   FORBIDDEN_DOMAIN_OPERATION。
 * - owner：没有 /profile/access 路由（404）；owner 档案域操作正常。
 * 新桌面必须降级为「unsupported」而不是误报已设置密码，也不能借解锁把旧 Core 打崩。
 */
const targets = await import('./core-target-service')
const { registerUserProfileIpc } = await import('./user-profile-ipc')
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
const registration = spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
  handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => Promise<unknown>)
})
try { registerUserProfileIpc() } finally { registration.mockRestore() }

let state: CoreTargetsSnapshot = { currentId: 'old', generation: 1, targets: [] }
let currentClient: CoreClient | null = null
const getTargets = spyOn(targets, 'listCoreTargets').mockImplementation(() => state)
const getClient = spyOn(targets, 'getActiveCoreClient').mockImplementation(() => currentClient)

const OLD_PROFILE: UserProfile = { userName: '旧核用户', avatar: '🧑‍💻' }
interface OldCore { server: Server; client: CoreClient; capabilities: string[]; close(): Promise<void> }

async function oldCore(mode: 'owner' | 'paired'): Promise<OldCore> {
  const capabilities = mode === 'owner'
    ? ['sessions.read', 'sessions.write', 'workspaces.read', 'workspaces.write', 'resources.manage', 'resources.operations.v1', 'chat', 'domain.archivedCounts.v1']
    : ['sessions.read', 'sessions.write', 'workspaces.read', 'agent.pi', 'agent.claude', 'chat', 'domain.archivedCounts.v1']
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const json = (status: number, body: unknown): void => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    const drain = (): Promise<void> => new Promise(resolve => { request.on('data', () => {}); request.on('end', () => resolve()) })
    void (async () => {
      if (request.method === 'GET' && url.pathname === '/identity') return json(200, { protocolVersion: 1, coreId: `old-${mode}`, version: '0.1.17', capabilities, platform: 'linux' })
      if (url.pathname === '/profile/access') {
        if (mode === 'owner') return json(404, { error: 'not_found' })
        return json(403, { error: 'owner_only' })
      }
      if (request.method === 'POST' && url.pathname === '/domain/operations') {
        await drain()
        if (mode === 'owner') return json(200, { result: OLD_PROFILE })
        return json(403, { code: 'FORBIDDEN_DOMAIN_OPERATION', error: '无权执行此 Core 领域操作' })
      }
      return json(404, { error: 'not_found' })
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new CoreClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'old-fixture' })
  return {
    server, client, capabilities,
    close: async () => { client.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) },
  }
}

function select(id: string, old: OldCore): number {
  state = { currentId: id, generation: state.generation + 1, targets: [{ id, name: id, kind: 'remote', status: 'connected', coreId: id, capabilities: old.capabilities }] }
  currentClient = old.client
  return state.generation
}
const scope = (targetId: string, generation: number) => ({ __proferCoreResourceScope: { targetId, generation } })
async function invoke<T>(channel: string, args: unknown[]): Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`未注册 IPC：${channel}`)
  return handler({}, ...args) as Promise<T>
}

let paired: OldCore | undefined, owner: OldCore | undefined
afterAll(async () => {
  getTargets.mockRestore(); getClient.mockRestore()
  await paired?.close(); await owner?.close()
})

test('新桌面 × 旧配对 Core：状态/读取/解锁都降级为 unsupported，不误报已设密码', async () => {
  paired = await oldCore('paired')
  const generation = select('old-paired', paired)
  expect(await invoke<ProfileAccessSupport>(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, [scope('old-paired', generation)]))
    .toEqual({ supported: false, configured: false, reason: 'unsupported' })
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.GET, [scope('old-paired', generation)]))
    .rejects.toThrow('PROFILE_ACCESS_UNSUPPORTED')
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['anything-123', scope('old-paired', generation)]))
    .rejects.toThrow('PROFILE_ACCESS_UNSUPPORTED')
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, ['anything-123', scope('old-paired', generation)]))
    .rejects.toThrow('仅 Core owner')
}, 20_000)

test('新桌面 × 旧 owner Core：owner 档案照常读写，密码入口标为不支持', async () => {
  owner = await oldCore('owner')
  const generation = select('old-owner', owner)
  expect(await invoke<ProfileAccessSupport>(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, [scope('old-owner', generation)]))
    .toEqual({ supported: false, configured: false, reason: 'unsupported' })
  // owner 不受档案密码门禁影响：旧 Core 直接返回档案。
  expect(await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.GET, [scope('old-owner', generation)])).toEqual(OLD_PROFILE)
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, ['anything-123', scope('old-owner', generation)]))
    .rejects.toThrow('当前 Core 版本不支持用户档案访问密码')
}, 20_000)