import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXECUTION_ENVIRONMENT_IPC_CHANNELS } from '@profer/shared'

const ipcSource = readFileSync(resolve(import.meta.dir, 'execution-environment-ipc.ts'), 'utf8')
const preloadSource = readFileSync(resolve(import.meta.dir, '..', '..', 'preload', 'index.ts'), 'utf8')

/** 用真实源码注册入口装配假 ipcMain：记录 handler 并按通道调用。 */
function loadIpc() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const calls: Array<{ target: string; args: unknown[] }> = []
  const record = (target: string) => (...args: unknown[]) => { calls.push({ target, args }); return `${target}:result` }
  const services = {
    listEnvironments: record('listEnvironments'),
    createEnvironment: record('createEnvironment'),
    updateEnvironment: record('updateEnvironment'),
    deleteEnvironment: record('deleteEnvironment'),
    openEnvironment: record('openEnvironment'),
    openLocalEnvironment: record('openLocalEnvironment'),
  }
  const start = ipcSource.indexOf('export function registerExecutionEnvironmentIpc')
  if (start < 0) throw new Error('未找到 registerExecutionEnvironmentIpc')
  const body = ipcSource.slice(start).replace(/^export /, '')
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(body)
  const deps = {
    ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    EXECUTION_ENVIRONMENT_IPC_CHANNELS,
    ...services,
  }
  new Function(...Object.keys(deps), `${script}\nreturn registerExecutionEnvironmentIpc`)(...Object.values(deps))((event: unknown) => { if (event === 'untrusted') throw new Error('unauthorized') })
  return { handlers, calls }
}

describe('执行环境 IPC 注册', () => {
  test('注册 LIST/CREATE/UPDATE/DELETE/OPEN/OPEN_LOCAL 六个通道', () => {
    const { handlers } = loadIpc()
    expect([...handlers.keys()].sort()).toEqual([
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.CREATE,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.DELETE,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.LIST,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN_LOCAL,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.UPDATE,
    ].sort())
    expect(EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN_LOCAL).toBe('execution-environment:open-local')
  })

  test('每个通道先鉴权再访问服务：未授权请求不触达服务', () => {
    const { handlers, calls } = loadIpc()
    for (const handler of handlers.values()) expect(() => handler('untrusted', 'arg')).toThrow('unauthorized')
    expect(calls).toEqual([])
  })

  test('LIST/DELETE 直接透传服务返回的快照，OPEN_LOCAL 不接收参数', async () => {
    const { handlers, calls } = loadIpc()
    const busy = { sender: { id: 1 } }
    expect(handlers.get(EXECUTION_ENVIRONMENT_IPC_CHANNELS.LIST)!(busy)).toBe('listEnvironments:result')
    expect(handlers.get(EXECUTION_ENVIRONMENT_IPC_CHANNELS.DELETE)!(busy, 'env-1')).toBe('deleteEnvironment:result')
    expect(handlers.get(EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN_LOCAL)!(busy)).toBe('openLocalEnvironment:result')
    expect(calls).toEqual([
      { target: 'listEnvironments', args: [] },
      { target: 'deleteEnvironment', args: ['env-1'] },
      { target: 'openLocalEnvironment', args: [] },
    ])
  })
})

describe('preload 执行环境桥接', () => {
  /** 从真实 preload/index.ts 截取执行环境相关方法，装配假 ipcRenderer 验证通道与监听。 */
  function loadPreloadMethods() {
    const start = preloadSource.indexOf('  listEnvironments: () => ipcRenderer.invoke(')
    const end = preloadSource.indexOf('  removeCoreTarget:', start)
    if (start < 0 || end < start) throw new Error('未找到 preload 执行环境方法')
    const methods = preloadSource.slice(start, end)
    const invocations: Array<{ channel: string; args: unknown[] }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const ipcRenderer = {
      invoke: (channel: string, ...args: unknown[]) => { invocations.push({ channel, args }); return Promise.resolve('ok') },
      on: (channel: string, listener: (...args: unknown[]) => void) => { listeners.set(channel, [...(listeners.get(channel) ?? []), listener]) },
      removeListener: (channel: string, listener: (...args: unknown[]) => void) => { listeners.set(channel, (listeners.get(channel) ?? []).filter(item => item !== listener)) },
    }
    const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`const api = {\n${methods}\n}`)
    const api = new Function('ipcRenderer', 'EXECUTION_ENVIRONMENT_IPC_CHANNELS', 'CORE_TARGET_IPC_CHANNELS', `${script}\nreturn api`)(
      ipcRenderer, EXECUTION_ENVIRONMENT_IPC_CHANNELS, { REMOVE: 'core-target:remove' },
    ) as Record<string, (...args: unknown[]) => unknown>
    return { api, invocations, listeners }
  }

  test('invoke 方法映射到对应通道：LIST/DELETE/OPEN/OPEN_LOCAL', async () => {
    const { api, invocations } = loadPreloadMethods()
    await api.listEnvironments!()
    await api.deleteEnvironment!('env-1')
    await api.openEnvironment!('env-2')
    await api.openLocalEnvironment!()
    expect(invocations).toEqual([
      { channel: EXECUTION_ENVIRONMENT_IPC_CHANNELS.LIST, args: [] },
      { channel: EXECUTION_ENVIRONMENT_IPC_CHANNELS.DELETE, args: ['env-1'] },
      { channel: EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN, args: ['env-2'] },
      { channel: EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN_LOCAL, args: [] },
    ])
  })

  test('onEnvironmentsChanged 只转发失效通知（不携带载荷），释放时移除监听', () => {
    const { api, listeners } = loadPreloadMethods()
    const fired: unknown[][] = []
    const release = api.onEnvironmentsChanged!((...args: unknown[]) => { fired.push(args) }) as () => void
    const registered = listeners.get(EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED) ?? []
    expect(registered).toHaveLength(1)
    // 主进程只发通道名；即使误带载荷也不透传给回调。
    registered[0]!({}, { environments: [], currentId: 'other-window' })
    expect(fired).toEqual([[]])
    release()
    expect(listeners.get(EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED) ?? []).toHaveLength(0)
  })

  test('接口声明：list/delete 返回 EnvironmentListSnapshot，并声明 OPEN_LOCAL 与 CHANGED 订阅', () => {
    expect(preloadSource).toContain('listEnvironments: () => Promise<import(\'@profer/shared\').EnvironmentListSnapshot>')
    expect(preloadSource).toContain('deleteEnvironment: (id: string) => Promise<import(\'@profer/shared\').EnvironmentListSnapshot>')
    expect(preloadSource).toContain('openLocalEnvironment: () => Promise<{ environment: import(\'@profer/shared\').ProferEnvironment; targetId: string }>')
    expect(preloadSource).toContain('onEnvironmentsChanged: (callback: () => void) => () => void')
  })
})
