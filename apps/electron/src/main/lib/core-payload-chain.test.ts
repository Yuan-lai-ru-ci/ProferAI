import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { AGENT_IPC_CHANNELS, CHAT_IPC_CHANNELS, type AgentSessionMeta, type AgentWorkspace, type CoreMessagePage, type CoreMessagePayload } from '@profer/shared'
import { CORE_RESOURCE_OPERATIONS } from '../../lib/core-resource-channels'
import { CORE_DOMAIN_CHANNELS } from '../../lib/core-domain-channels'
import { CORE_CHAT_CHANNELS } from '../../lib/core-chat-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../../lib/core-maintenance-channels'
import { CORE_PAYLOAD_CHANNELS } from '../../lib/core-payload-channels'
import { CORE_TARGET_IPC_CHANNELS } from '../../types/settings'
import * as targets from './core-target-service'
import * as bridge from './core-local-bridge'
import * as mode from './core-local-mode'
import { CoreClient } from './core-client'
import { captureCorePayloadRoute, readCorePayloadPage } from './core-payload-routing'

// 和既有chain fixture一致：非字面动态import避免将Core app的ws ambient扩入Electron tsc。
interface Runtime {
  workspaces: { createManaged(name: string): AgentWorkspace }
  sessions: { create(input: { workspaceId: string; title: string; runtime: 'pi' }): AgentSessionMeta; appendMessages(id: string, messages: unknown[]): void }
  shutdown(): Promise<void>
}
const runtimePath = new URL('../../../../core/src/runtime.ts', import.meta.url).pathname
const serverPath = new URL('../../../../core/src/server.ts', import.meta.url).pathname
const { createCoreAgentRuntime } = await import(runtimePath) as { createCoreAgentRuntime(input: { host: string; port: number; configDir: string; workspaceRoot: string; mockAgent: boolean }): Runtime }
const { createCoreServer, listenCoreServer, closeCoreServer } = await import(serverPath) as {
  createCoreServer(input: { runtime: Runtime; version: string; apiKey?: string; authorizeRequest?: () => boolean }): Server
  listenCoreServer(server: Server, host: string, port: number): Promise<void>
  closeCoreServer(server: Server): Promise<void>
}

/** 实际preload helper/method/Main callback的source slice，不是完整contextBridge或GUI。
 * target/IPC是double；native namespace选择、CoreClient、HTTP、Runtime、codec及磁盘是真实链。 */
function apiFixture(snapshot: () => { currentId: string; generation: number }) {
  const callbacks = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const legacy: unknown[][] = [], ipcCalls: string[] = []
  const main = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  const start = main.indexOf('  // 获取 Agent 会话 SDKMessage（Phase 4 新格式）')
  const end = main.indexOf('\n  ipcMain.handle(AGENT_IPC_CHANNELS.GET_CONTEXT_USAGE_SNAPSHOT,', start)
  if (start < 0 || end < start) throw new Error('Main payload fixture boundary changed')
  const mainDeps = { ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => callbacks.set(channel, fn) }, AGENT_IPC_CHANNELS,
    captureCorePayloadRoute, readCorePayloadPage, getAgentSessionSDKMessages: (...args: unknown[]) => { legacy.push(args); return [] } }
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  new Function(...Object.keys(mainDeps), transpiler.transformSync(main.slice(start, end)))(...Object.values(mainDeps))
  const preload = readFileSync(new URL('../../preload/index.ts', import.meta.url), 'utf8')
  const helper = preload.slice(preload.indexOf('let resourceTarget:'), preload.indexOf('\nimport type { CustomNotificationSound'))
  const methods = ['getAgentSessionSDKMessages', 'resolveAgentSessionMessagePayload'].map(name => {
    const begin = preload.lastIndexOf(`  ${name}: (`), finish = preload.indexOf('\n  },', begin)
    if (begin < 0 || finish < begin) throw new Error(`Preload payload fixture missing ${name}`)
    return preload.slice(begin, finish + 5)
  }).join('\n')
  let listener: ((_event: unknown, next: ReturnType<typeof snapshot>) => void) | undefined
  const deps = { ipcRenderer: {
    on: (_channel: string, next: typeof listener) => { listener = next },
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === CORE_TARGET_IPC_CHANNELS.LIST) return snapshot()
      ipcCalls.push(channel)
      const fn = callbacks.get(channel)
      if (!fn) throw new Error(`Missing Main callback ${channel}`)
      return fn({}, ...args)
    },
  }, CORE_TARGET_IPC_CHANNELS, CHAT_IPC_CHANNELS, CORE_RESOURCE_OPERATIONS, CORE_DOMAIN_CHANNELS, CORE_CHAT_CHANNELS, CORE_MAINTENANCE_CHANNELS, CORE_PAYLOAD_CHANNELS, AGENT_IPC_CHANNELS }
  const api = new Function(...Object.keys(deps), `${transpiler.transformSync(`${helper}\nconst api = {${methods}}`)}; return api`)(...Object.values(deps)) as {
    getAgentSessionSDKMessages(id: string, input: { tail: number; before?: number }): Promise<CoreMessagePage>
    resolveAgentSessionMessagePayload(id: string, input: { messageUuid: string; expectedRevision: string }): Promise<CoreMessagePayload>
  }
  return { api, legacy, ipcCalls, changed: () => listener?.({}, snapshot()) }
}

for (const principal of ['owner', 'paired'] as const) {
  test(`实际payload chain ${principal}：namespace/分页/全文、断连无fallback与迟到guard`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'core-payload-chain-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true })
    const workspace = runtime.workspaces.createManaged('Payload chain')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'Payload chain', runtime: 'pi' })
    const original = '真实chain正文😀'.repeat(45_000)
    runtime.sessions.appendMessages(session.id, [
      ...Array.from({ length: 420 }, (_, index) => ({ type: 'user', uuid: `small-${index}`, message: { role: 'user', content: `message ${index}` } })),
      { type: 'user', uuid: 'large', message: { role: 'user', content: original } },
    ])
    const server = createCoreServer({ runtime, version: 'payload-chain', ...(principal === 'owner' ? { apiKey: 'fixture-token' } : { authorizeRequest: () => true }) })
    await listenCoreServer(server, '127.0.0.1', 0)
    const requests: string[] = []
    let afterFetch: (() => void) | undefined
    const client = new CoreClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'fixture-token', fetchImpl: async (url, init) => {
      requests.push(new URL(url).pathname + new URL(url).search)
      const response = await fetch(url, init)
      afterFetch?.()
      return response
    } })
    let currentId = 'target-a', generation = 1, coreId = 'core:a', active: CoreClient | null = client
    let local: CoreClient | null = null, localEnabled = true
    const spies = [
      spyOn(targets, 'getCurrentCoreTargetId').mockImplementation(() => currentId),
      spyOn(targets, 'getCoreTargetGeneration').mockImplementation(() => generation),
      spyOn(targets, 'currentCoreId').mockImplementation(() => coreId),
      spyOn(targets, 'getActiveCoreClient').mockImplementation(() => active),
      spyOn(bridge, 'getLocalCoreClient').mockImplementation(() => local),
      spyOn(mode, 'isLocalCoreEnabled').mockImplementation(() => localEnabled),
    ]
    const f = apiFixture(() => ({ currentId, generation }))
    const projected = targets.namespaceCoreSessionId(session.id, coreId)
    try {
      const identity = await client.identity()
      // 资源管理随执行授权对配对开放；桌面宿主 RPC 仍仅 owner。
      expect(identity.capabilities).toContain('resources.manage')
      if (principal === 'paired') expect(identity.capabilities).not.toContain('desktop.host')
      requests.length = 0
      const page = await f.api.getAgentSessionSDKMessages(projected, { tail: 320 })
      expect(page).toMatchObject({ total: 421, startIndex: 101, endIndex: 421, hasMore: true, issues: [], messageIndexes: Array.from({ length: 320 }, (_, index) => index + 101) })
      expect(page.messages).toHaveLength(320)
      expect(requests).toEqual([`/sessions/${session.id}/messages/page?tail=200`, `/sessions/${session.id}/messages/page?tail=120&before=221`])
      const payload = await f.api.resolveAgentSessionMessagePayload(projected, { messageUuid: 'large', expectedRevision: page.revision })
      expect(payload).toMatchObject({ revision: page.revision, issues: [], message: { uuid: 'large', message: { content: original } } })
      const count = requests.length
      for (const wrong of [session.id, targets.namespaceCoreSessionId(session.id, 'foreign')]) {
        await expect(f.api.getAgentSessionSDKMessages(wrong, { tail: 2 })).rejects.toThrow('会话不属于当前 Core')
      }
      expect(requests).toHaveLength(count)
      active = null
      await expect(f.api.getAgentSessionSDKMessages(projected, { tail: 2 })).rejects.toThrow('未连接')
      currentId = 'local'; generation++; f.changed()
      await expect(f.api.getAgentSessionSDKMessages(session.id, { tail: 2 })).rejects.toThrow('未连接')
      await expect(f.api.getAgentSessionSDKMessages(projected, { tail: 2 })).rejects.toThrow('本机 Core')
      expect(requests).toHaveLength(count)
      expect(f.legacy).toEqual([])
      local = client
      expect((await f.api.getAgentSessionSDKMessages(session.id, { tail: 1 })).messages).toHaveLength(1)
      currentId = 'target-a'; active = client; generation++; f.changed()
      afterFetch = () => { generation++; f.changed() }
      await expect(f.api.resolveAgentSessionMessagePayload(projected, { messageUuid: 'large', expectedRevision: page.revision })).rejects.toThrow('Core')
      expect(requests).toHaveLength(count + 2)
      expect(f.legacy).toEqual([])
      afterFetch = undefined
      runtime.sessions.appendMessages(session.id, [{ type: 'user', uuid: 'later', message: { role: 'user', content: 'revision changed' } }])
      await expect(f.api.resolveAgentSessionMessagePayload(projected, { messageUuid: 'large', expectedRevision: page.revision })).rejects.toThrow('PAYLOAD_REVISION_CONFLICT')
    } finally {
      spies.forEach(spy => spy.mockRestore()); client.close()
      await closeCoreServer(server); await runtime.shutdown(); rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
}
