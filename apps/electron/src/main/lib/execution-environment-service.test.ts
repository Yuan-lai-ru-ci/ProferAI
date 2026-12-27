import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import { EXECUTION_ENVIRONMENT_IPC_CHANNELS, type EnvironmentListSnapshot, type ProferEnvironment } from '@profer/shared'
import type { CoreTargetSummary } from '../../types'

const root = mkdtempSync(join(tmpdir(), 'profer-env-service-'))
const originalGetPath = app.getPath
app.getPath = (() => root) as typeof app.getPath

const { currentCoreWindow, runCoreWindow } = await import('./core-window-scope')
const { writeEnvironmentStore } = await import('./execution-environment-store')

/** 假 Core 目标层：状态与每窗口路由模拟真实 core-target-service 的多窗口语义。 */
const core = {
  targets: [] as CoreTargetSummary[],
  defaultTarget: 'local',
  windowTargets: new Map<number, string>(),
  failTarget: undefined as string | undefined,
  selectCalls: [] as Array<{ id: string; window: number | undefined }>,
}

function routedTarget(): string {
  const windowId = currentCoreWindow()
  return (windowId === undefined ? undefined : core.windowTargets.get(windowId)) ?? core.defaultTarget
}

const routes = new Map<number, { selection?: { id: string | null; targetId: string } }>()
function route() {
  const key = currentCoreWindow() ?? 0
  if (!routes.has(key)) routes.set(key, {})
  return routes.get(key)!
}
const releaseSshEndpoints = mock(async (_id: string) => {})
mock.module('./core-target-service', () => ({
  releaseSshEndpoints,
  listCoreTargets: () => ({ currentId: routedTarget(), generation: 1, revision: 1, targets: core.targets }),
  getCurrentCoreTargetId: () => routedTarget(),
  getEnvironmentRoute: route,
  environmentInUse: (id: string) => [...routes.values()].some(r => r.selection?.id === id),
  selectCoreTarget: async (id: string) => {
    if (core.failTarget === id) throw new Error('Core 连接超时或已被取消')
    if (!core.targets.some(target => target.id === id)) throw new Error('找不到指定的 Core 内核')
    core.selectCalls.push({ id, window: currentCoreWindow() })
    const windowId = currentCoreWindow()
    if (windowId === undefined) core.defaultTarget = id
    else core.windowTargets.set(windowId, id)
    return { currentId: routedTarget(), generation: 1, revision: 1, targets: core.targets }
  },
  addCoreTarget: async () => ({ id: 'target-added' }),
  saveCoreEndpoint: async () => undefined,
  selectCoreEndpoint: async () => undefined,
  removeCoreEndpoint: async () => undefined,
  removeCoreTarget: async () => undefined,
}))

const service = await import('./execution-environment-service')

// SSH 传输属 B 包；服务测试只验证打开/失败/路由语义，不启动真实 ssh。
const ssh = { failMessage: undefined as string | undefined, opened: [] as Array<{ host: string; stopped: boolean; exit?: () => void }> }
mock.module('./ssh-environment', () => ({
  openSshEnvironment: async ({ host }: { host: string }) => {
    if (ssh.failMessage) throw new Error(ssh.failMessage)
    const handle: typeof ssh.opened[number] = { host, stopped: false }
    ssh.opened.push(handle)
    return {
      host,
      endpoint: { baseUrl: 'http://127.0.0.1:17801', token: 'fixture-token', coreId: 'core-wsl', remotePort: 17792, pid: 42 },
      stop: () => { handle.stopped = true },
      onExit: (fn: () => void) => { handle.exit = fn; return () => { handle.exit = undefined } },
    }
  },
}))

interface FakeWindow {
  isDestroyed(): boolean
  webContents: { id: number; send: (channel: string, ...args: unknown[]) => void }
}

function makeWindow(id: number, messages: Array<{ id: number; channel: string; args: unknown[] }>): FakeWindow {
  return {
    isDestroyed: () => false,
    webContents: { id, send: (channel, ...args) => { messages.push({ id, channel, args }) } },
  }
}

const messages: Array<{ id: number; channel: string; args: unknown[] }> = []
let windows: FakeWindow[] = []
const { BrowserWindow } = await import('electron')
const originalGetAllWindows = BrowserWindow.getAllWindows
BrowserWindow.getAllWindows = (() => windows) as unknown as typeof BrowserWindow.getAllWindows

const localEnv: ProferEnvironment = {
  id: 'env-local', name: '这台电脑', kind: 'local', targetId: 'local', folders: [], envVars: {}, lifecycle: 'app', createdAt: 1, updatedAt: 1,
}
const pairedEnv: ProferEnvironment = {
  id: 'env-paired', name: '公司工作站', kind: 'paired', targetId: 'target-paired', folders: [], envVars: {}, lifecycle: 'detached', createdAt: 2, updatedAt: 2,
}
const sshEnv: ProferEnvironment = {
  id: 'env-wsl', name: 'Windows 开发机（WSL）', kind: 'ssh', sshHost: 'windows-wsl', folders: [], envVars: {}, lifecycle: 'detached', createdAt: 3, updatedAt: 3,
}

function seed(environments: ProferEnvironment[], currentId?: string): void {
  writeEnvironmentStore(join(root, 'environments.json'), { version: 1, environments, ...(currentId ? { currentId } : {}) })
}

function readStored(): { currentId?: string; environments: ProferEnvironment[] } {
  return JSON.parse(readFileSync(join(root, 'environments.json'), 'utf8'))
}

beforeEach(() => {
  routes.clear()
  service.stopAllSshEnvironments()
  messages.length = 0
  windows = [makeWindow(7001, messages), makeWindow(7002, messages)]
  core.targets = [
    { id: 'local', name: 'Desktop', kind: 'local', status: 'connected', executionOwner: 'legacy' },
    { id: 'target-paired', name: '公司工作站', kind: 'remote', status: 'connected', endpoints: [{ id: 'ep-1', label: '默认地址', baseUrl: 'http://127.0.0.1:17792' }], selectedEndpointId: 'ep-1' },
  ]
  core.defaultTarget = 'local'
  core.windowTargets.clear()
  core.failTarget = undefined
  core.selectCalls.length = 0
  seed([localEnv, pairedEnv], localEnv.id)
})

afterAll(() => {
  BrowserWindow.getAllWindows = originalGetAllWindows
  app.getPath = originalGetPath
  rmSync(root, { recursive: true, force: true })
})

function snapshotIsStructured(snapshot: EnvironmentListSnapshot): void {
  expect(Array.isArray(snapshot.environments)).toBe(true)
  expect(typeof snapshot.revision).toBe('number')
  expect(typeof snapshot.states).toBe('object')
  expect(JSON.stringify(snapshot)).not.toContain('http://')
}

describe('执行环境服务：list/delete 返回 EnvironmentListSnapshot', () => {
  test('list 返回完整快照（revision/states/currentId），不含线路与凭据', () => {
    const snapshot = service.listEnvironments()
    snapshotIsStructured(snapshot)
    expect(snapshot.environments.map(environment => environment.id)).toEqual(['env-local', 'env-paired'])
    expect(snapshot.currentId).toBe('env-local')
    expect(snapshot.states).toEqual({
      'env-local': { status: 'connected' },
      'env-paired': { status: 'connected' },
    })
    expect(snapshot.openingId).toBeUndefined()
  })

  test('currentId 以实际窗口路由为准：两窗不同路由得到各自的当前环境', () => {
    core.windowTargets.set(7001, 'target-paired')
    core.windowTargets.set(7002, 'local')
    const pairedEnvInA = runCoreWindow(7001, () => service.listEnvironments())
    const localEnvInB = runCoreWindow(7002, () => service.listEnvironments())
    expect(pairedEnvInA.currentId).toBe('env-paired')
    expect(localEnvInB.currentId).toBe('env-local')
    // 文件里的持久化 currentId 不直接投影给所有窗口。
    expect(readStored().currentId).toBe('env-local')
  })

  test('delete 返回该窗口视角的快照并推进 revision；删掉非当前环境不改变当前路由', async () => {
    core.windowTargets.set(7001, 'target-paired')
    core.windowTargets.set(7002, 'local')
    const before = runCoreWindow(7001, () => service.listEnvironments())
    const after = await runCoreWindow(7001, () => service.deleteEnvironment('env-local'))
    snapshotIsStructured(after)
    expect(after.revision).toBeGreaterThan(before.revision)
    expect(after.environments.map(environment => environment.id)).toEqual(['env-paired'])
    // 窗口 A 路由在 env-paired 上，删除 env-local 不影响它的当前环境。
    expect(after.currentId).toBe('env-paired')
    // 窗口 B 仍在 local 路由，但对应环境已删除：没有当前环境，也不把 env-paired 强塞给它。
    const inB = runCoreWindow(7002, () => service.listEnvironments())
    expect(inB.currentId).toBeUndefined()
  })

  test('删除当前环境：快照回到无当前环境，不把另一个环境标成当前', async () => {
    runCoreWindow(7001, () => { core.windowTargets.set(7001, 'target-paired') })
    const after = await runCoreWindow(7001, () => service.deleteEnvironment('env-paired'))
    expect(after.currentId).toBeUndefined()
    expect(after.environments.map(environment => environment.id)).toEqual(['env-local'])
    // 实际路由仍是 target-paired：另一个窗口在 local 路由上仍显示 env-local。
    expect(runCoreWindow(7002, () => service.listEnvironments()).currentId).toBe('env-local')
  })
})

describe('执行环境服务：变更只广播失效通知', () => {
  test('create/update/delete 向每个存活窗口广播 CHANGED，且不带快照载荷', async () => {
    const created = await service.createEnvironment({ name: '新环境', kind: 'paired', targetId: 'target-paired' })
    expect(messages.map(message => message.channel)).toEqual([
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED,
    ])
    expect(messages.every(message => message.args.length === 0)).toBe(true)
    expect(messages.map(message => message.id)).toEqual([7001, 7002])
    messages.length = 0

    await service.updateEnvironment({ id: created.id, name: '改名' })
    expect(messages.map(message => message.channel)).toEqual([
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED,
      EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED,
    ])
    messages.length = 0

    await service.deleteEnvironment(created.id)
    expect(messages).toHaveLength(2)
    expect(messages.every(message => message.channel === EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED && message.args.length === 0)).toBe(true)
  })

  test('已销毁的窗口不接收通知', async () => {
    windows.push({ isDestroyed: () => true, webContents: { id: 7003, send: channel => { messages.push({ id: 7003, channel, args: [] }) } } })
    await service.deleteEnvironment('env-paired')
    expect(messages.map(message => message.id)).toEqual([7001, 7002])
  })
})

describe('执行环境服务：打开与显式回到本机', () => {
  test('打开环境后该窗口路由切换并广播失效通知', async () => {
    await runCoreWindow(7001, () => service.openEnvironment('env-paired'))
    expect(core.selectCalls).toContainEqual({ id: 'target-paired', window: 7001 })
    expect(runCoreWindow(7001, () => service.listEnvironments()).currentId).toBe('env-paired')
    expect(runCoreWindow(7002, () => service.listEnvironments()).currentId).toBe('env-local')
    expect(messages.some(message => message.channel === EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED)).toBe(true)
    expect(messages.every(message => message.args.length === 0)).toBe(true)
  })

  test('打开失败：拒绝原始错误并记录可展示状态，保持原路由与当前环境', async () => {
    core.failTarget = 'target-paired'
    await expect(runCoreWindow(7001, () => service.openEnvironment('env-paired'))).rejects.toThrow('Core 连接超时')
    const snapshot = runCoreWindow(7001, () => service.listEnvironments())
    expect(snapshot.currentId).toBe('env-local')
    expect(snapshot.states['env-paired']).toEqual({ status: 'error', error: 'Core 连接超时或已被取消' })
    expect(snapshot.openingId).toBeUndefined()
  })

  test('删光环境后 OPEN_LOCAL 显式恢复本机环境与路由', async () => {
    await service.deleteEnvironment('env-local')
    await service.deleteEnvironment('env-paired')
    runCoreWindow(7001, () => { core.windowTargets.set(7001, 'target-paired') })
    const empty = runCoreWindow(7001, () => service.listEnvironments())
    expect(empty.environments).toEqual([])
    expect(empty.currentId).toBeUndefined()
    messages.length = 0

    const opened = await runCoreWindow(7001, () => service.openLocalEnvironment())
    expect(opened.environment.kind).toBe('local')
    expect(opened.environment.targetId).toBe('local')
    expect(opened.targetId).toBe('local')
    expect(readStored().currentId).toBe(opened.environment.id)

    const restored = runCoreWindow(7001, () => service.listEnvironments())
    expect(restored.environments.map(environment => environment.id)).toEqual([opened.environment.id])
    expect(restored.currentId).toBe(opened.environment.id)
    expect(restored.states[opened.environment.id]).toEqual({ status: 'connected' })
    // 仅恢复本机，不复活已删除的远端环境。
    expect(restored.environments.some(environment => environment.kind !== 'local')).toBe(false)
    expect(messages.every(message => message.channel === EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED)).toBe(true)
  })

  test('已有本机环境时 OPEN_LOCAL 直接切回，不重复创建', async () => {
    const before = service.listEnvironments().revision
    const opened = await runCoreWindow(7001, () => service.openLocalEnvironment())
    expect(opened.environment.id).toBe('env-local')
    expect(service.listEnvironments().environments.map(environment => environment.id)).toEqual(['env-local', 'env-paired'])
    expect(readStored().currentId).toBe('env-local')
    expect(service.listEnvironments().revision).toBeGreaterThan(before)
  })
})

describe('执行环境服务：SSH 环境的运行期关联与失败状态', () => {
  test('从未关联的 SSH 环境不出现在 states；打开后按运行期 target 解析当前环境', async () => {
    seed([localEnv, sshEnv], localEnv.id)
    // 同 coreId 的配对 target 已存在：SSH 线路只在本次打开时绑定到它，之前没有任何 ssh: 标签。
    core.targets.push({ id: 'target-ssh', name: '配对设备', kind: 'remote', status: 'connected', coreId: 'core-wsl', endpoints: [{ id: 'ep-paired', label: '默认地址', baseUrl: 'http://127.0.0.1:17792' }], selectedEndpointId: 'ep-paired' })

    const beforeOpen = runCoreWindow(7001, () => service.listEnvironments())
    expect(beforeOpen.states['env-wsl']).toBeUndefined()
    expect(beforeOpen.currentId).toBe('env-local')

    const opened = await runCoreWindow(7001, () => service.openEnvironment('env-wsl'))
    expect(opened.targetId).toBe('target-ssh')
    const afterOpen = runCoreWindow(7001, () => service.listEnvironments())
    expect(afterOpen.currentId).toBe('env-wsl')
    expect(afterOpen.states['env-wsl']).toEqual({ status: 'connected' })
    expect(afterOpen.openingId).toBeUndefined()
    // 另一窗路由仍是本机，不会被 SSH 当前环境覆盖。
    expect(runCoreWindow(7002, () => service.listEnvironments()).currentId).toBe('env-local')
    expect(readStored().currentId).toBe('env-wsl')
  })

  test('SSH 线路写盘失败保留配置与原转发，重试删除成功后才停止转发', async () => {
    seed([localEnv, sshEnv], localEnv.id)
    core.targets[1]!.coreId = 'core-wsl'
    await service.openEnvironment(sshEnv.id)
    const handle = ssh.opened.at(-1)!
    releaseSshEndpoints.mockRejectedValueOnce(new Error('线路保存失败'))
    await expect(service.deleteEnvironment(sshEnv.id)).rejects.toThrow('线路保存失败')
    expect(readStored().currentId).toBe(sshEnv.id)
    expect(handle.stopped).toBe(false)
    service.assertExecutionEnvironment()
    expect((await service.deleteEnvironment(sshEnv.id)).currentId).toBeUndefined()
    expect(handle.stopped).toBe(true)
  })

  test('SSH 打开失败：错误分类文案进入 states.error，不把失败标为当前环境', async () => {
    seed([localEnv, sshEnv], localEnv.id)
    ssh.failMessage = 'SSH 连接未完成：远端转发端口不可用'
    try {
      await expect(runCoreWindow(7001, () => service.openEnvironment('env-wsl'))).rejects.toThrow('远端转发端口不可用')
    } finally { ssh.failMessage = undefined }
    const snapshot = runCoreWindow(7001, () => service.listEnvironments())
    expect(snapshot.currentId).toBe('env-local')
    expect(snapshot.openingId).toBeUndefined()
    expect(snapshot.states['env-wsl']).toEqual({ status: 'error', error: 'SSH 连接未完成：远端转发端口不可用' })
    // 失败文案不含凭据。
    expect(JSON.stringify(snapshot)).not.toContain('fixture-token')
  })
})

describe('执行环境路由一致性', () => {
  test('迁移后新增配对：仅保存不切换，重复配对复用；显式使用才切换', async () => {
    seed([localEnv, sshEnv], localEnv.id)
    await service.syncPairedEnvironment('target-paired', false)
    expect(service.listEnvironments().currentId).toBe(localEnv.id)
    await service.syncPairedEnvironment('target-paired', true)
    const paired = service.listEnvironments().environments.filter(e => e.kind === 'paired')
    expect(paired).toHaveLength(1)
    expect(service.listEnvironments().currentId).toBe(paired[0]!.id)
  })
  test('两窗串行：先失败后成功，选择与错误按窗口隔离', async () => {
    seed([localEnv, pairedEnv, sshEnv], localEnv.id)
    ssh.failMessage = 'SSH 连接失败'
    try {
      const a = runCoreWindow(7001, () => service.openEnvironment(sshEnv.id))
      const b = runCoreWindow(7002, () => service.openEnvironment(pairedEnv.id))
      await expect(a).rejects.toThrow('SSH 连接失败')
      await b
      expect(runCoreWindow(7001, service.listEnvironments).currentId).toBe(localEnv.id)
      expect(runCoreWindow(7002, service.listEnvironments).currentId).toBe(pairedEnv.id)
      expect(runCoreWindow(7002, service.listEnvironments).states[sshEnv.id]?.status).not.toBe('error')
    } finally { ssh.failMessage = undefined }
  })
  test('重启仅有旧 SSH 标签：不认为在线，不允许继续派发', () => {
    seed([localEnv, sshEnv], sshEnv.id)
    core.targets[1]!.endpoints![0]!.label = `ssh:${sshEnv.id}`
    core.defaultTarget = 'target-paired'
    expect(service.listEnvironments().states[sshEnv.id]?.status).not.toBe('connected')
    expect(() => service.assertExecutionEnvironment()).toThrow()
  })
  test('删除所选环境后即使设备存在同名副本也拒绝派发，显式回本机才恢复', async () => {
    await service.createEnvironment({ name: pairedEnv.name, kind: 'paired', targetId: 'target-paired' })
    await service.openEnvironment(pairedEnv.id)
    await service.deleteEnvironment(pairedEnv.id)
    expect(service.listEnvironments().currentId).toBeUndefined()
    expect(() => service.assertExecutionEnvironment()).toThrow()
    await service.openLocalEnvironment()
    service.assertExecutionEnvironment()
  })
  test('回写失败回滚到旧目标，不把已切换的机器当作原环境', async () => {
    const tmp = join(root, 'environments.json.tmp')
    mkdirSync(tmp)
    try { await expect(service.openEnvironment(pairedEnv.id)).rejects.toThrow() }
    finally { rmSync(tmp, { recursive: true }) }
    expect(routedTarget()).toBe('local')
    expect(service.listEnvironments().currentId).toBe(localEnv.id)
  })
  test('旧转发退出不污染新连接，当前转发退出禁止派发，另一窗口切回本机不误杀', async () => {
    seed([localEnv, sshEnv], localEnv.id)
    core.targets[1]!.coreId = 'core-wsl'
    await runCoreWindow(7001, () => service.openEnvironment(sshEnv.id))
    const old = ssh.opened.at(-1)!
    const late = old.exit
    old.exit!()
    await runCoreWindow(7001, () => service.openEnvironment(sshEnv.id))
    const active = ssh.opened.at(-1)!
    late!()
    await runCoreWindow(7002, service.openLocalEnvironment)
    expect(active.stopped).toBe(false)
    expect(runCoreWindow(7001, service.listEnvironments).states[sshEnv.id]?.status).toBe('connected')
    active.exit!()
    expect(runCoreWindow(7001, service.listEnvironments).states[sshEnv.id]?.status).toBe('error')
    expect(() => runCoreWindow(7001, service.assertExecutionEnvironment)).toThrow()
  })
})

test('重启时上次使用 SSH、底层默认回到本机：必须明确恢复后才能派发', async () => {
  seed([localEnv, sshEnv], sshEnv.id)
  expect(service.listEnvironments().currentId).toBeUndefined()
  expect(() => service.assertExecutionEnvironment()).toThrow('不可用')
  await service.openLocalEnvironment()
  service.assertExecutionEnvironment()
})

test('同一设备的 SSH 和配对线路不互相冒充在线，编辑活动主机必须先切走', async () => {
  seed([localEnv, pairedEnv, sshEnv], localEnv.id)
  core.targets[1]!.coreId = 'core-wsl'
  await service.openEnvironment(sshEnv.id)
  expect(service.listEnvironments().states[pairedEnv.id]?.status).toBe('disconnected')
  await expect(service.updateEnvironment({ id: sshEnv.id, sshHost: 'other' })).rejects.toThrow('正在使用')
  await service.openEnvironment(pairedEnv.id)
  expect(service.listEnvironments().currentId).toBe(pairedEnv.id)
  expect(ssh.opened.at(-1)?.stopped).toBe(true)
})
