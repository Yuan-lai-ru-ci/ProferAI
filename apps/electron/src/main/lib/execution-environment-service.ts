/**
 * 桌面 Environment 服务：唯一用户可见的执行目标对象。
 *
 * 规则（P4）：kind=local/paired/ssh；名称、文件夹、worktree 默认、环境变量在主进程校验；
 * 打开环境只切换其关联内核（paired/local），传输与凭据完全不出现在这一层。
 * ssh 档的连接由 SSH 传输接入后启用（P5）。
 */
import { join } from 'node:path'
import { app } from 'electron'
import type {
  EnvironmentCreateInput, EnvironmentUpdateInput, ProferEnvironment,
} from '@profer/shared'
import { addCoreTarget, listCoreTargets, removeCoreEndpoint, saveCoreEndpoint, selectCoreEndpoint, selectCoreTarget } from './core-target-service'
import { openSshEnvironment, type OpenedSshEnvironment } from './ssh-environment'
import { attachSshTarget, type SshTargetPorts } from './ssh-target-binding'
import {
  migrateEnvironmentStore, readEnvironmentStore, writeEnvironmentStore,
  type EnvironmentStoreFile, type KnownTarget,
} from './execution-environment-store'
import {
  normalizeEnvironmentCreate, normalizeEnvironmentUpdate, type EnvironmentTargetContext,
} from './execution-environment-rules'

export interface EnvironmentListSnapshot {
  environments: ProferEnvironment[]
  currentId?: string
}

function filePath(): string {
  return join(app.getPath('userData'), 'environments.json')
}

function targetContext(): { context: EnvironmentTargetContext; targets: KnownTarget[] } {
  const snapshot = listCoreTargets()
  const targets: KnownTarget[] = snapshot.targets.map(target => ({
    id: target.id,
    name: target.name,
    kind: target.kind === 'local' ? 'local' : 'remote',
    ...(target.kind === 'local' && target.independent ? { detached: true } : {}),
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

export function listEnvironments(): EnvironmentListSnapshot {
  const file = loadMigratedFile()
  return { environments: file.environments, ...(file.currentId ? { currentId: file.currentId } : {}) }
}

export function createEnvironment(input: EnvironmentCreateInput): Promise<ProferEnvironment> {
  return runExclusive(() => {
    const { context } = targetContext()
    const environment = normalizeEnvironmentCreate(input, context)
    const file = loadMigratedFile()
    writeEnvironmentStore(filePath(), { ...file, environments: [...file.environments, environment] })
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
    writeEnvironmentStore(filePath(), { ...file, environments: file.environments.map(environment => environment.id === input.id ? updated : environment) })
    return updated
  })
}

export function deleteEnvironment(id: string): Promise<EnvironmentListSnapshot> {
  return runExclusive(async () => {
    const file = loadMigratedFile()
    if (!file.environments.some(environment => environment.id === id)) throw new Error('环境不存在')
    stopSshEnvironment(id)
    await releaseSshEndpoint(id)
    const environments = file.environments.filter(environment => environment.id !== id)
    // 删掉的就是当前环境：不能再把另一个环境标成「当前」——它并没有被打开过，
    // 实际 Core 目标还停在刚被删环境的线路上。让界面回到「无当前环境」，由用户显式打开。
    const currentId = file.currentId === id ? undefined : file.currentId
    const next: EnvironmentStoreFile = { version: 1, environments, ...(currentId ? { currentId } : {}) }
    writeEnvironmentStore(filePath(), next)
    return { environments, ...(currentId ? { currentId } : {}) }
  })
}

/** 删除环境时清理它在 target 上的 `ssh:` 临时线路：死 loopback 端口不能留在设备列表，
 * 也不能因为 baseUrl 唯一性挡住之后复用同一端口的打开。 */
async function releaseSshEndpoint(environmentId: string): Promise<void> {
  const label = `ssh:${environmentId}`
  const snapshot = listCoreTargets()
  for (const target of snapshot.targets) {
    const endpoint = target.endpoints?.find(item => item.label === label)
    if (!endpoint) continue
    try { await removeCoreEndpoint(target.id, endpoint.id) }
    catch (error) { console.warn('[Environment] 清理 SSH 线路失败：', error instanceof Error ? error.message : error) }
  }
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
}

export function stopSshEnvironment(environmentId: string): void {
  const handle = sshHandles.get(environmentId)
  if (!handle) return
  sshHandles.delete(environmentId)
  handle.stop()
}

export function stopAllSshEnvironments(): void {
  for (const handle of sshHandles.values()) handle.stop()
  sshHandles.clear()
}

/** 打开环境：local/paired 切换其关联内核；ssh 部署/连接远端 Core 并绑定为内核线路。 */
export function openEnvironment(id: string): Promise<{ environment: ProferEnvironment; targetId: string }> {
  return runExclusive(() => doOpenEnvironment(id))
}

async function doOpenEnvironment(id: string): Promise<{ environment: ProferEnvironment; targetId: string }> {
  const file = loadMigratedFile()
  const environment = file.environments.find(item => item.id === id)
  if (!environment) throw new Error('环境不存在')
  let targetId: string
  if (environment.kind === 'ssh') {
    if (!environment.sshHost) throw new Error('SSH 环境缺少主机')
    const previous = sshHandles.get(environment.id)
    const opened = await openSshEnvironment({ host: environment.sshHost })
    try {
      targetId = await attachSshTarget(environment, opened.endpoint, targetPorts)
    } catch (error) {
      // 新部署失败时保留原有转发：先拆旧的再失败会让当前内核直接不可达。
      opened.stop()
      throw error
    }
    sshHandles.set(environment.id, opened)
    previous?.stop()
  } else {
    if (!environment.targetId) throw new Error('环境缺少关联内核')
    await selectCoreTarget(environment.targetId)
    targetId = environment.targetId
    const target = listCoreTargets().targets.find(item => item.id === targetId)
    // 本机 Core 启动失败时 activateLocal 也返回快照；这里不能把「未就绪」报成打开成功。
    if (target?.kind === 'local' && target.status !== 'connected') throw new Error('本机内核尚未就绪，请稍后重试')
  }
  // 串行队列保证此刻没有并发打开；释放其它环境的旧转发。
  for (const [handleId, handle] of sshHandles) {
    if (handleId === environment.id) continue
    handle.stop()
    sshHandles.delete(handleId)
  }
  // 回写前重读最新文件，只改 currentId；若环境已在等待期间被删除则回滚本次转发。
  const latest = loadMigratedFile()
  if (!latest.environments.some(item => item.id === environment.id)) {
    stopSshEnvironment(environment.id)
    throw new Error('环境已被删除')
  }
  writeEnvironmentStore(filePath(), { ...latest, currentId: environment.id })
  return { environment, targetId }
}