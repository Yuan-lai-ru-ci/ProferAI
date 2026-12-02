import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { CHAT_IPC_CHANNELS } from '@profer/shared'
import { CORE_TARGET_IPC_CHANNELS } from '../../types'

const ipc = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
test('Given Chat业务入口 When 扫描IPC注册 Then 全部经Core归属分发而非裸桌面调用', () => {
  const bare = [...ipc.matchAll(/ipcMain\.handle\(\s*CHAT_IPC_CHANNELS\.([A-Z_]+)/g)].map(match => match[1])
  expect(bare).toEqual([])
  for (const key of ['LIST_CONVERSATIONS', 'CREATE_CONVERSATION', 'SEND_MESSAGE', 'GET_BRANCH', 'SAVE_ATTACHMENT', 'DELETE_CONVERSATION'] as const) {
    expect(ipc.includes(`registerCoreChatHandler(\n    CHAT_IPC_CHANNELS.${key},`)).toBe(true)
    expect(CHAT_IPC_CHANNELS[key]).toStartWith('chat:')
  }
})
test('Given 本机直跑 When 获取模型目录 Then 返回空数组且不触达 Core', async () => {
  const source=readFileSync(new URL('./core-target-ipc.ts',import.meta.url),'utf8')
  const start=source.indexOf('  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.CHANNELS,')
  const end=source.indexOf('\n  ipcMain.handle(',start+5)
  const script=new Bun.Transpiler({loader:'ts'}).transformSync(source.slice(start,end))
  let calls = 0, handler: (() => Promise<unknown>) | undefined
  const client = { listChannels: async () => { calls++; return [{ id: 'from-core' }] } }
  const dependencies = { ipcMain: { handle: (_channel: string, callback: () => Promise<unknown>) => { handler = callback } }, CORE_TARGET_IPC_CHANNELS,
    currentCorePrincipal: () => 'owner',
    listCoreTargets: () => ({ currentId: 'local', generation: 2, targets: [{ id: 'local' }] }),
    getActiveCoreClient: () => client }
  new Function(...Object.keys(dependencies), script)(...Object.values(dependencies))
  if (!handler) throw new Error('未注册目录handler')
  await expect(handler()).resolves.toEqual([])
  expect(calls).toBe(0)
})

test('Given 远程 owner 连接 When 获取模型目录 Then 规范化 DTO 且拒绝旧世代响应', async () => {
  const source=readFileSync(new URL('./core-target-ipc.ts',import.meta.url),'utf8')
  const start=source.indexOf('  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.CHANNELS,')
  const end=source.indexOf('\n  ipcMain.handle(',start+5)
  const script=new Bun.Transpiler({loader:'ts'}).transformSync(source.slice(start,end))
  for (const stale of [false, true]) {
    let generation = 2, handler: (() => Promise<unknown>) | undefined
    const client = { listChannels: async () => {
      if (stale) generation++
      return [{ id: 'from-core' }, { id: 'with-chat-endpoint', baseUrl: '' }]
    } }
    const dependencies = { ipcMain: { handle: (_channel: string, callback: () => Promise<unknown>) => { handler = callback } }, CORE_TARGET_IPC_CHANNELS,
      currentCorePrincipal: () => 'owner',
      listCoreTargets: () => ({ currentId: 'remote', generation, targets: [{ id: 'remote', coreId: 'core' }] }),
      getActiveCoreClient: () => client }
    new Function(...Object.keys(dependencies), script)(...Object.values(dependencies))
    if (!handler) throw new Error('未注册目录handler')
    if (stale) await expect(handler()).rejects.toThrow('忽略旧')
    // owner 线路：没有 baseUrl 是真实配置，不能注入 chatUnavailableReason（否则会短路
    // Core 的 subscription-only 等判定）；只补空串与 models。
    else await expect(handler()).resolves.toEqual([
      { id: 'from-core', baseUrl: '', models: [] },
      { id: 'with-chat-endpoint', baseUrl: '', models: [] },
    ])
  }
})
