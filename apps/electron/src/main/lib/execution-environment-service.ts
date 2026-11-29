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
import { listCoreTargets, selectCoreTarget } from './core-target-service'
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
  const file = loadMigratedFile()
  if (!file.environments.some(environment => environment.id === id)) throw new Error('环境不存在')
  const environments = file.environments.filter(environment => environment.id !== id)
  const currentId = file.currentId === id ? environments[0]?.id : file.currentId
  const next: EnvironmentStoreFile = { version: 1, environments, ...(currentId ? { currentId } : {}) }
  writeEnvironmentStore(filePath(), next)
  return { environments, ...(currentId ? { currentId } : {}) }
}

/** 打开环境：local/paired 切换其关联内核并记为当前环境；ssh 待传输接入。 */
export async function openEnvironment(id: string): Promise<{ environment: ProferEnvironment; targetId: string }> {
  const file = loadMigratedFile()
  const environment = file.environments.find(item => item.id === id)
  if (!environment) throw new Error('环境不存在')
  if (environment.kind === 'ssh') throw new Error('SSH 环境连接尚未启用')
  if (!environment.targetId) throw new Error('环境缺少关联内核')
  await selectCoreTarget(environment.targetId)
  writeEnvironmentStore(filePath(), { ...file, currentId: environment.id })
  return { environment, targetId: environment.targetId }
}