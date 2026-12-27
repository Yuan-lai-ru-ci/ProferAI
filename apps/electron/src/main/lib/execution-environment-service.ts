/** 环境配置共享，当前选择与任务路由按窗口隔离。 */
import { join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { EXECUTION_ENVIRONMENT_IPC_CHANNELS } from '@profer/shared'
import type {
  EnvironmentConnectionState, EnvironmentCreateInput, EnvironmentListSnapshot,
  EnvironmentUpdateInput, ProferEnvironment,
} from '@profer/shared'
import type { CoreTargetSummary } from '../../types'
import { addCoreTarget, getCurrentCoreTargetId, getEnvironmentRoute, environmentInUse, releaseSshEndpoints, removeCoreTarget, listCoreTargets, removeCoreEndpoint, saveCoreEndpoint, selectCoreEndpoint, selectCoreTarget } from './core-target-service'
import { openSshEnvironment, type OpenedSshEnvironment } from './ssh-environment'
import { attachSshTarget, type SshTargetPorts } from './ssh-target-binding'
import {
  migrateEnvironmentStore, readEnvironmentStore, writeEnvironmentStore,
  type EnvironmentStoreFile, type KnownTarget,
} from './execution-environment-store'
import {
  normalizeEnvironmentCreate, normalizeEnvironmentUpdate, type EnvironmentTargetContext,
} from './execution-environment-rules'

/**
 * 快照版本号（主进程唯一权威）：每次环境配置/打开状态变化都单调递增，
 * Renderer 据此丢弃迟到快照。
 */
let snapshotRevision = 0
/** 主进程当前正在打开的环境（全局唯一：串行队列保证同时只有一个打开在途）。 */
let openingId: string | undefined
/** 最近一次打开失败的展示文案（不含线路/凭据），成功后清除。 */
function failures(): Map<string, string> { return getEnvironmentRoute().failures ??= new Map() }
/** SSH 环境的运行期 target 关联：SSH 不持久化 targetId，只在本次运行内有意义。 */
const sshTargetIds = new Map<string, string>()

function bumpRevision(): void {
  snapshotRevision += 1
}

/** 向所有窗口广播失效通知：不带快照载荷，各窗口自行重拉属于自己的路由快照。 */
function notifyEnvironmentsChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed?.()) continue
    window.webContents.send(EXECUTION_ENVIRONMENT_IPC_CHANNELS.CHANGED)
  }
}

function displayableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return /https?:\/\/|bearer |token[=:]|invitation[=:]/i.test(message) ? '连接失败，请检查设备授权和网络后重试' : message
}

function filePath(): string {
  return join(app.getPath('userData'), 'environments.json')
}

function targetContext(): { context: EnvironmentTargetContext; targets: KnownTarget[] } {
  const snapshot = listCoreTargets()
  const targets: KnownTarget[] = snapshot.targets.filter(target => target.kind === 'local' || !target.endpoints?.length || target.endpoints.some(ep => !ep.label?.startsWith('ssh:'))).map(target => ({
    id: target.id,
    name: target.name,
    kind: target.kind === 'local' ? 'local' : 'remote',
  }))
  const local = targets.find(target => target.kind === 'local')
  return {
    targets,
    context: {
      localTargetId: local?.id ?? 'local',
      targetIds: new Set(targets.map(target => target.id)),
    },
  }
}

/** 读取并在首次启动时完成 target→environment 迁移。 */
function loadMigratedFile(): EnvironmentStoreFile {
  const snapshot = listCoreTargets()
  const { targets } = targetContext()
  const migrated = migrateEnvironmentStore(readEnvironmentStore(filePath()), targets, snapshot.currentId)
  if (migrated.changed) writeEnvironmentStore(filePath(), migrated.file)
  return migrated.file
}

/** 环境对应的执行目标：local/paired 绑定 targetId；SSH 仅在本次运行期按临时 target 关联。 */
function targetForEnvironment(environment: ProferEnvironment, targets: readonly CoreTargetSummary[]): CoreTargetSummary | undefined {
  if (environment.kind === 'local') {
    return targets.find(target => target.id === environment.targetId) ?? targets.find(target => target.kind === 'local')
  }
  if (environment.kind === 'paired') {
    return environment.targetId ? targets.find(target => target.id === environment.targetId) : undefined
  }
  const runtimeTargetId = sshTargetIds.get(environment.id)
  return targets.find(target => target.id === runtimeTargetId)
}

function resolveCurrentId(file: EnvironmentStoreFile, targets: readonly CoreTargetSummary[], currentTargetId: string): string | undefined {
  const route = getEnvironmentRoute()
  const selected = route.selection
  // 配置被删除时不让同设备的另一种授权方式冒充当前选择。
  if (selected?.targetId === currentTargetId) {
    return file.environments.find(e => e.id === selected.id && targetForEnvironment(e, targets)?.id === currentTargetId)?.id
  }
  // 冷启动不会恢复临时转发。旧的 preferredId 即使是本机，也不代表用户选择了本机。
  const last = file.environments.find(e => e.id === file.currentId)
  if (!selected && last?.kind === 'ssh' && !sshTargetIds.has(last.id)) return undefined
  const target = targets.find(t => t.id === currentTargetId)
  const endpoint = target?.endpoints?.find(ep => ep.id === (route.endpointId ?? target.selectedEndpointId))
  if (endpoint?.label?.startsWith('ssh:')) return undefined
  const matches = file.environments.filter(e => e.kind !== 'ssh' && e.targetId === currentTargetId)
  return matches.find(e => e.id === file.currentId)?.id ?? matches[0]?.id
}

/** 连接状态：只投影可展示状态与文案，不携带线路、Token 或凭据。 */
function connectionStateFor(environment: ProferEnvironment, targets: readonly CoreTargetSummary[], failure: string | undefined): EnvironmentConnectionState | undefined {
  // 最近一次打开失败优先展示（如 SSH 重试失败）；下次成功打开时清除。
  if (failure) return { status: 'error', error: failure }
  const target = targetForEnvironment(environment, targets)
  if (!target) return undefined
  if (environment.kind === 'ssh' && !sshHandles.has(environment.id)) return { status: 'error', error: 'SSH 转发已断开，请重试连接' }
  if (target.status === 'connected') return { status: 'connected' }
  if (target.status === 'connecting' || target.status === 'starting') return { status: 'connecting' }
  if (target.status === 'error') return { status: 'error', error: displayableError(target.lastError ?? '连接失败') }
  return { status: 'disconnected' }
}

/**
 * 构造列表快照：currentId 以调用方的窗口路由为准（IPC 已经 runCoreSender 注入 scope），
 * 不把持久化的全局 currentId 直接发给所有窗口。
 */
function buildSnapshot(file: EnvironmentStoreFile): EnvironmentListSnapshot {
  const targetSnapshot = listCoreTargets()
  const targets = targetSnapshot.targets
  const currentTargetId = getCurrentCoreTargetId()
  const currentId = resolveCurrentId(file, targets, currentTargetId)
  // 初次读取后记住本窗的选择；另一窗口写回同一目标的不同环境时不改变本窗。
  const route = getEnvironmentRoute()
  if (!route.selection && !openingId && currentId) route.selection = { id: currentId, targetId: currentTargetId }
  const states: Record<string, EnvironmentConnectionState> = {}
  for (const environment of file.environments) {
    const otherRoute = environment.id !== currentId && environment.kind !== 'local'
      && targetForEnvironment(environment, targets)?.id === currentTargetId
    const failure = failures().get(environment.id)
    const state = otherRoute && !failure ? { status: 'disconnected' as const } : connectionStateFor(environment, targets, failure)
    if (state) states[environment.id] = state
  }
  return {
    environments: file.environments,
    ...(currentId ? { currentId } : {}),
    revision: snapshotRevision,
    states,
    ...(openingId ? { openingId } : {}),
  }
}

export function listEnvironments(): EnvironmentListSnapshot {
  return buildSnapshot(loadMigratedFile())
}

export function createEnvironment(input: EnvironmentCreateInput): Promise<ProferEnvironment> {
  return runExclusive(() => {
    const { context } = targetContext()
    const environment = normalizeEnvironmentCreate(input, context)
    const file = loadMigratedFile()
    writeEnvironmentStore(filePath(), { ...file, environments: [...file.environments, environment] })
    bumpRevision()
    notifyEnvironmentsChanged()
    return environment
  })
}

export function updateEnvironment(input: EnvironmentUpdateInput): Promise<ProferEnvironment> {
  return runExclusive(() => {
    const { context } = targetContext()
    const file = loadMigratedFile()
    const current = file.environments.find(environment => environment.id === input.id)
    if (!current) throw new Error('环境不存在')
    const updated = normalizeEnvironmentUpdate(current, input, context)
    if ((current.targetId !== updated.targetId || current.sshHost !== updated.sshHost) && (environmentInUse(current.id) || buildSnapshot(file).currentId === current.id)) {
      throw new Error('该环境正在使用，请先切换到其他环境再修改关联设备或主机')
    }
    writeEnvironmentStore(filePath(), { ...file, environments: file.environments.map(environment => environment.id === input.id ? updated : environment) })
    bumpRevision()
    notifyEnvironmentsChanged()
    return updated
  })
}

export function deleteEnvironment(id: string): Promise<EnvironmentListSnapshot> {
  return runExclusive(async () => {
    const file = loadMigratedFile()
    const environment = file.environments.find(item => item.id === id)
    if (!environment) throw new Error('环境不存在')
    const wasCurrent = buildSnapshot(file).currentId === id
    const environments = file.environments.filter(environment => environment.id !== id)
    // 删除当前环境后由用户显式重新选择，不自动勾选同设备的另一种授权。
    const currentId = file.currentId === id ? undefined : file.currentId
    const next: EnvironmentStoreFile = { version: 1, environments, ...(currentId ? { currentId } : {}) }
    writeEnvironmentStore(filePath(), next)
    if (environment.kind === 'ssh') {
      try { await releaseSshEndpoints(id) }
      catch (error) {
        // 目标文件未能写入时保留环境和原转发，以便重试。
        writeEnvironmentStore(filePath(), file)
        throw error
      }
      stopSshEnvironment(id)
    }
    if (wasCurrent) getEnvironmentRoute().selection = { id: null, targetId: getCurrentCoreTargetId() }
    failures().delete(id)
    bumpRevision()
    notifyEnvironmentsChanged()
    return buildSnapshot(next)
  })
}

/** 已打开的 SSH 环境转发；关闭/删除环境或应用退出时释放（远端 Core 保持 detached）。 */
const sshHandles = new Map<string, OpenedSshEnvironment>()

/**
 * 环境操作的串行队列。
 *
 * 打开 SSH 环境可能耗时数十秒；期间另一窗口增删环境、或并发打开第二个环境，
 * 会导致转发被互杀、currentId 指向已删环境、旧快照覆盖新列表。所有写操作走同一队列。
 */
let environmentQueue: Promise<unknown> = Promise.resolve()
function runExclusive<T>(task: () => Promise<T> | T): Promise<T> {
  const next = environmentQueue.then(task, task)
  environmentQueue = next.catch(() => undefined)
  return next
}

const targetPorts: SshTargetPorts = {
  list: () => listCoreTargets(),
  addTarget: async input => {
    const target = await addCoreTarget(input)
    return { id: target.id }
  },
  saveEndpoint: (targetId, input) => saveCoreEndpoint(targetId, input),
  selectTarget: (targetId, options) => selectCoreTarget(targetId, options),
  selectEndpoint: (targetId, endpointId) => selectCoreEndpoint(targetId, endpointId),
  removeEndpoint: (targetId, endpointId) => removeCoreEndpoint(targetId, endpointId),
  removeTarget: id => removeCoreTarget(id),
}

export function stopSshEnvironment(environmentId: string): void {
  sshTargetIds.delete(environmentId)
  const handle = sshHandles.get(environmentId)
  if (!handle) return
  sshHandles.delete(environmentId)
  handle.stop()
}

export function stopAllSshEnvironments(): void {
  const handles = [...sshHandles.values()]
  sshHandles.clear()
  sshTargetIds.clear()
  for (const handle of handles) handle.stop()
}

/** 打开环境：local/paired 切换其关联内核；ssh 部署/连接远端 Core 并绑定为内核线路。 */
export function openEnvironment(id: string): Promise<{ environment: ProferEnvironment; targetId: string }> {
  return runExclusive(() => doOpenEnvironment(id))
}

/** 打开期间对外暴露 openingId，结束时清除并广播失效；失败原因记录为可展示状态。 */
async function withOpening<T>(id: string, task: () => Promise<T>): Promise<T> {
  openingId = id
  bumpRevision()
  notifyEnvironmentsChanged()
  try {
    const result = await task()
    failures().delete(id)
    return result
  } catch (error) {
    failures().set(id, displayableError(error))
    throw error
  } finally {
    openingId = undefined
    bumpRevision()
    notifyEnvironmentsChanged()
  }
}

async function doOpenEnvironment(id: string, reconnect = false): Promise<{ environment: ProferEnvironment; targetId: string }> {
  const file = loadMigratedFile()
  const environment = file.environments.find(item => item.id === id)
  if (!environment) throw new Error('环境不存在')
  return withOpening(id, async () => {
    const route = getEnvironmentRoute()
    const before = listCoreTargets()
    const previousId = resolveCurrentId(file, before.targets, before.currentId)
    const previousEndpoint = route.endpointId ?? before.targets.find(t => t.id === before.currentId)?.selectedEndpointId
    const previousHandle = sshHandles.get(id)
    let opened: OpenedSshEnvironment | undefined
    let targetId: string
    try {
      if (environment.kind === 'ssh') {
        if (!environment.sshHost) throw new Error('SSH 环境缺少主机')
        opened = previousHandle ?? await openSshEnvironment({ host: environment.sshHost })
        targetId = await attachSshTarget(environment, opened.endpoint, targetPorts)
      } else {
        if (!environment.targetId) throw new Error('环境缺少关联设备')
        targetId = environment.targetId
        const target = before.targets.find(t => t.id === targetId)
        const endpoints = target?.endpoints ?? []
        const normal = endpoints.filter(ep => !ep.label?.startsWith('ssh:'))
        const endpoint = normal.find(ep => ep.id === target?.selectedEndpointId) ?? normal[0]
        if (endpoints.length && !endpoint) throw new Error('已配对线路不可用，请重新配对')
        await selectCoreTarget(targetId, { reconnect, endpointId: endpoint?.id })
      }
      const actual = listCoreTargets()
      if (actual.currentId !== targetId || actual.targets.find(t => t.id === targetId)?.status !== 'connected') throw new Error('执行环境尚未连接，请重试')
      writeEnvironmentStore(filePath(), { ...file, currentId: id })
    } catch (error) {
      const changed = getCurrentCoreTargetId() !== before.currentId || (route.endpointId && route.endpointId !== previousEndpoint)
      try {
        if (changed) await selectCoreTarget(before.currentId, { reconnect: true, endpointId: previousEndpoint, remember: !previousId || !sshHandles.has(previousId) })
      } catch {
        route.selection = { id: null, targetId: getCurrentCoreTargetId() }
        throw new Error('切换未保存且原环境无法恢复，请重新选择执行环境')
      } finally { if (opened && opened !== previousHandle) opened.stop() }
      throw error
    }
    route.selection = { id, targetId }
    if (opened && opened !== previousHandle) {
      sshHandles.set(id, opened)
      sshTargetIds.set(id, targetId)
      opened.onExit(() => {
        if (sshHandles.get(id) !== opened) return
        sshHandles.delete(id)
        bumpRevision()
        notifyEnvironmentsChanged()
      })
    }
    if (previousId && previousId !== id && !environmentInUse(previousId)) stopSshEnvironment(previousId)
    return { environment, targetId }
  })
}

/** 配对/手动添加后增量同步；普通读取不会复活已删环境。 */
export function syncPairedEnvironment(targetId: string, select: boolean) {
  return runExclusive(async () => {
    const file = loadMigratedFile()
    const { context, targets } = targetContext()
    const target = targets.find(t => t.id === targetId && t.kind === 'remote')
    if (!target) throw new Error('找不到可用的远程设备，请重新配对')
    let environment = file.environments.find(e => e.kind === 'paired' && e.targetId === targetId)
    if (!environment) {
      environment = normalizeEnvironmentCreate({ kind: 'paired', name: target.name, targetId }, context)
      writeEnvironmentStore(filePath(), { ...file, environments: [...file.environments, environment] })
    }
    bumpRevision()
    notifyEnvironmentsChanged()
    if (select) await doOpenEnvironment(environment.id, true)
    return listCoreTargets()
  })
}

export async function selectEnvironmentTarget(targetId: string) {
  if (targetId !== 'local') return syncPairedEnvironment(targetId, true)
  await openLocalEnvironment()
  return listCoreTargets()
}

/** 历史仍可读取，但不允许新任务沿用已删除或失效的路由。 */
export function assertExecutionEnvironment(): void {
  const snapshot = listEnvironments()
  if (snapshot.openingId) throw new Error('正在切换执行环境，请稍后重试')
  if (!snapshot.currentId || snapshot.states[snapshot.currentId]?.status !== 'connected') {
    throw new Error('当前执行环境不可用，请重新连接或明确切换到这台电脑')
  }
}

export function openLocalEnvironment() {
  return runExclusive(async () => {
    const file = loadMigratedFile()
    let local = file.environments.find(e => e.kind === 'local')
    if (!local) {
      local = normalizeEnvironmentCreate({ name: '这台电脑', kind: 'local' }, targetContext().context)
      writeEnvironmentStore(filePath(), { ...file, environments: [...file.environments, local] })
    }
    return doOpenEnvironment(local.id)
  })
}
