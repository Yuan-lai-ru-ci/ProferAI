import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { ipcMain } from 'electron'
import type { UserProfile } from '../../types'
import { USER_PROFILE_IPC_CHANNELS, type CoreTargetsSnapshot } from '../../types'
import { CoreClient } from './core-client'

/**
 * 档案访问密码真实链路：实际 IPC handler → 域路由 → CoreClient HTTP → Core server。
 * 目标选择用 spy 替代；Core server、CoreClient、密码存储与鉴权都是真实实现。
 */
const root = mkdtempSync(join(tmpdir(), 'profile-access-chain-'))
const targets = await import('./core-target-service')
const { registerUserProfileIpc } = await import('./user-profile-ipc')

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
const registration = spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
  handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => Promise<unknown>)
})
try { registerUserProfileIpc() } finally { registration.mockRestore() }

let state: CoreTargetsSnapshot = { currentId: 'core-owner', generation: 1, targets: [] }
let currentClient: CoreClient | null = null
const getTargets = spyOn(targets, 'listCoreTargets').mockImplementation(() => state)
const getClient = spyOn(targets, 'getActiveCoreClient').mockImplementation(() => currentClient)

// 真实 Core：owner server 与本机/远程一致走 apiKey；paired server 通过 authorizeRequest 授予配对身份。
const runtimePath = new URL('../../../../core/src/runtime.ts', import.meta.url).pathname
const serverPath = new URL('../../../../core/src/server.ts', import.meta.url).pathname
const { createCoreAgentRuntime } = await import(runtimePath) as {
  createCoreAgentRuntime(config: { host: string; port: number; configDir: string; workspaceRoot: string; mockAgent: boolean }): { shutdown(): Promise<void> }
}
const { createCoreServer, listenCoreServer, closeCoreServer } = await import(serverPath) as {
  createCoreServer(options: { version: string; runtime: unknown; apiKey?: string; authorizeRequest?: () => boolean }): Server
  listenCoreServer(server: Server, host: string, port: number): Promise<void>
  closeCoreServer(server: Server): Promise<void>
}

const runtime = createCoreAgentRuntime({ configDir: join(root, 'core'), workspaceRoot: join(root, 'core', 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
const ownerServer = createCoreServer({ version: 'profile-chain', runtime, apiKey: 'owner-fixture' })
const pairedServer = createCoreServer({ version: 'profile-chain', runtime, authorizeRequest: () => true })
await listenCoreServer(ownerServer, '127.0.0.1', 0)
await listenCoreServer(pairedServer, '127.0.0.1', 0)
const ownerClient = new CoreClient({ baseUrl: `http://127.0.0.1:${(ownerServer.address() as AddressInfo).port}`, token: 'owner-fixture' })
const pairedClient = new CoreClient({ baseUrl: `http://127.0.0.1:${(pairedServer.address() as AddressInfo).port}`, token: 'paired-fixture' })

function scope(targetId: string, generation: number): { __proferCoreResourceScope: { targetId: string; generation: number } } {
  return { __proferCoreResourceScope: { targetId, generation } }
}
function select(id: string, client: CoreClient | null, capabilities: string[]): number {
  state = { currentId: id, generation: state.generation + 1, targets: [{ id, name: id, kind: 'remote', status: client ? 'connected' : 'disconnected', coreId: `core-${id}`, capabilities }] }
  currentClient = client
  return state.generation
}
function invoke<T>(channel: string, args: unknown[]): Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`未注册 IPC：${channel}`)
  return handler({}, ...args) as Promise<T>
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

afterEach(() => { /* 每个用例自行切换目标与代次，缓存按代次天然失效 */ })
afterAll(async () => {
  getTargets.mockRestore(); getClient.mockRestore()
  await closeCoreServer(ownerServer); await closeCoreServer(pairedServer)
  await runtime.shutdown()
  rmSync(root, { recursive: true, force: true })
})

test('owner 设密码 → 配对锁定/解锁/读写 → 代次失效 → owner 清除，全链路真实跑通', async () => {
  const ownerCaps = (await ownerClient.identity()).capabilities
  const ownerGeneration = select('core-owner', ownerClient, ownerCaps)

  // owner：状态查询支持管理，设置密码。
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, [scope('core-owner', ownerGeneration)]))
    .toMatchObject({ supported: true, configured: false })
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, ['correct-horse-1', scope('core-owner', ownerGeneration)]))
    .toMatchObject({ configured: true })
  expect(await ownerClient.getProfileAccessState()).toMatchObject({ configured: true, owner: true })

  // 配对：能力刷新后可见档案域操作，但读取必须带密码。
  const pairedCaps = (await pairedClient.identity()).capabilities
  const pairedGeneration = select('core-paired', pairedClient, pairedCaps)
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, [scope('core-paired', pairedGeneration)]))
    .toMatchObject({ supported: false, configured: true, reason: 'restricted' })
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-paired', pairedGeneration)]))
    .rejects.toThrow('PROFILE_ACCESS_REQUIRED')

  // 错误密码解锁 → DENIED；正确密码 → 返回档案并缓存。
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['wrong-password', scope('core-paired', pairedGeneration)]))
    .rejects.toThrow('PROFILE_ACCESS_DENIED')
  const unlocked = await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['correct-horse-1', scope('core-paired', pairedGeneration)])
  expect(unlocked.userName).toBeTruthy()
  expect(await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-paired', pairedGeneration)])).toMatchObject({ userName: unlocked.userName })

  // 缓存密码让更新也直接生效。
  const updated = await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.UPDATE, [{ userName: '配对改名' }, scope('core-paired', pairedGeneration)])
  expect(updated.userName).toBe('配对改名')
  expect(await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-paired', pairedGeneration)])).toMatchObject({ userName: '配对改名' })

  // 重连推进代次：旧解锁失效，需要重新输入。
  const reconnected = select('core-paired', pairedClient, (await pairedClient.identity()).capabilities)
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-paired', reconnected)]))
    .rejects.toThrow('PROFILE_ACCESS_REQUIRED')

  // 配对连接不能设置/清除密码。
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, ['x'.repeat(8), scope('core-paired', reconnected)]))
    .rejects.toThrow('仅 Core owner')

  // owner 清除密码后：配对能力收回，档案重新不可用。
  const cleared = select('core-owner', ownerClient, (await ownerClient.identity()).capabilities)
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, [null, scope('core-owner', cleared)]))
    .toMatchObject({ configured: false })
  const afterClear = select('core-paired', pairedClient, (await pairedClient.identity()).capabilities)
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, [scope('core-paired', afterClear)]))
    .toMatchObject({ supported: false, configured: false })
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-paired', afterClear)]))
    .rejects.toThrow('PROFILE_ACCESS_NOT_CONFIGURED')
  const ownerAfter = select('core-owner', ownerClient, (await ownerClient.identity()).capabilities)
  expect(await invoke<UserProfile>(USER_PROFILE_IPC_CHANNELS.GET, [scope('core-owner', ownerAfter)]))
    .toMatchObject({ userName: '配对改名' })
}, 30_000)

test('密码错误连续触发后锁定：解锁 IPC 返回 PROFILE_ACCESS_LOCKED', async () => {
  const ownerCaps = (await ownerClient.identity()).capabilities
  const ownerGeneration = select('core-owner', ownerClient, ownerCaps)
  await invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, ['correct-horse-1', scope('core-owner', ownerGeneration)])
  const pairedGeneration = select('core-paired', pairedClient, (await pairedClient.identity()).capabilities)
  for (let index = 0; index < 4; index++) {
    await expect(invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['wrong-password', scope('core-paired', pairedGeneration)])).rejects.toThrow('PROFILE_ACCESS_DENIED')
  }
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['wrong-password', scope('core-paired', pairedGeneration)])).rejects.toThrow('PROFILE_ACCESS_LOCKED')
  await expect(invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['correct-horse-1', scope('core-paired', pairedGeneration)])).rejects.toThrow('PROFILE_ACCESS_LOCKED')
  expect(message(await invoke(USER_PROFILE_IPC_CHANNELS.UNLOCK, ['correct-horse-1', scope('core-paired', pairedGeneration)]).catch(error => error))).toContain('PROFILE_ACCESS_LOCKED')
  // 恢复：owner 清除密码（锁定只影响档案域操作）。
  const cleared = select('core-owner', ownerClient, (await ownerClient.identity()).capabilities)
  expect(await invoke(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, [null, scope('core-owner', cleared)])).toMatchObject({ configured: false })
}, 30_000)