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
import { addCoreTarget, listCoreTargets, saveCoreEndpoint, selectCoreEndpoint, selectCoreTarget } from './core-target-service'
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

export function createEnvironment(input: EnvironmentCreateInput): ProferEnvironment {
  const { context } = targetContext()
  const environment = normalizeEnvironmentCreate(input, context)
  const file = loadMigratedFile()
  writeEnvironmentStore(filePath(), { ...file, environments: [...file.environments, environment] })
  return environment
}

export function updateEnvironment(input: EnvironmentUpdateInput): ProferEnvironment {
  const { context } = targetContext()
  const file = loadMigratedFile()
  const current = file.environments.find(environment => environment.id === input.id)
  if (!current) throw new Error('环境不存在')
  const updated = normalizeEnvironmentUpdate(current, input, context)
  writeEnvironmentStore(filePath(), { ...file, environments: file.environments.map(environment => environment.id === input.id ? updated : environment) })
  return updated
}

export function deleteEnvironment(id: string): EnvironmentListSnapshot {
  stopSshEnvironment(id)
  const file = loadMigratedFile()
  if (!file.environments.some(environment => environment.id === id)) throw new Error('环境不存在')
  const environments = file.environments.filter(environment => environment.id !== id)
  // 删掉的就是当前环境：不能再把另一个环境标成「当前」——它并没有被打开过，
  // 实际 Core 目标还停在刚被删环境的线路上。让界面回到「无当前环境」，由用户显式打开。
  const currentId = file.currentId === id ? undefined : file.currentId
  const next: EnvironmentStoreFile = { version: 1, environments, ...(currentId ? { currentId } : {}) }
  writeEnvironmentStore(filePath(), next)
  return { environments, ...(currentId ? { currentId } : {}) }
}

/** 已打开的 SSH 环境转发；关闭/删除环境或应用退出时释放（远端 Core 保持 detached）。 */
const sshHandles = new Map<string, OpenedSshEnvironment>()

/** 打开环境在途去重：SSH 打开可能耗时数十秒，两个窗口并发打开同一环境会泄漏转发。 */
const openOperations = new Map<string, Promise<{ environment: ProferEnvironment; targetId: string }>>()

const targetPorts: SshTargetPorts = {
  list: () => listCoreTargets(),
  addTarget: async input => {
    const target = await addCoreTarget(input)
    return { id: target.id }
  },
  saveEndpoint: (targetId, input) => saveCoreEndpoint(targetId, input),
  selectTarget: targetId => selectCoreTarget(targetId),
  selectEndpoint: (targetId, endpointId) => selectCoreEndpoint(targetId, endpointId),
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
  const inFlight = openOperations.get(id)
  if (inFlight) return inFlight
  const operation = doOpenEnvironment(id).finally(() => openOperations.delete(id))
  openOperations.set(id, operation)
  return operation
}

async function doOpenEnvironment(id: string): Promise<{ environment: ProferEnvironment; targetId: string }> {
  const file = loadMigratedFile()
  const environment = file.environments.find(item => item.id === id)
  if (!environment) throw new Error('环境不存在')
  let targetId: string
  if (environment.kind === 'ssh') {
    if (!environment.sshHost) throw new Error('SSH 环境缺少主机')
    stopSshEnvironment(environment.id)
    const opened = await openSshEnvironment({ host: environment.sshHost })
    try {
      targetId = await attachSshTarget(environment, opened.endpoint, targetPorts)
    } catch (error) {
      opened.stop()
      throw error
    }
    sshHandles.set(environment.id, opened)
  } else {
    if (!environment.targetId) throw new Error('环境缺少关联内核')
    await selectCoreTarget(environment.targetId)
    targetId = environment.targetId
  }
  // 新环境成功接好之后才释放其它 SSH 转发：先拆旧的再失败会让当前内核不可达且无回滚。
  for (const [handleId, handle] of sshHandles) {
    if (handleId === environment.id) continue
    handle.stop()
    sshHandles.delete(handleId)
  }
  // 回写前重读最新文件，只改 currentId：SSH 打开期间其它窗口可能增删过环境，
  // 用打开前的快照整体覆盖会把新建环境抹掉、把已删环境复活。
  const latest = loadMigratedFile()
  writeEnvironmentStore(filePath(), { ...latest, currentId: environment.id })
  return { environment, targetId }
}