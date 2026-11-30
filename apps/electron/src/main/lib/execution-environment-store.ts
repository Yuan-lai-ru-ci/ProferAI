/**
 * 桌面 Environment 持久化（~/.config 级 userData/environments.json）。
 *
 * 与环境服务分离，便于纯函数测试；损坏文件不静默覆盖，读取失败明确报错。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { EnvironmentKind, EnvironmentLifecycle, ProferEnvironment } from '@profer/shared'

export interface EnvironmentStoreFile {
  version: 1
  environments: ProferEnvironment[]
  currentId?: string
  /**
   * 首次迁移已完成标记。
   *
   * 只看 `environments.length` 会把「用户删光了所有环境」误判成首次启动，于是下一次读取
   * 又把默认环境迁回来（删除静默失效）。凡本模块写出的文件都带该标记，
   * 迁移因此只发生在文件仍缺标记（真正的首次运行）时。
   */
  initialized?: boolean
}

function isEnvironment(value: unknown): value is ProferEnvironment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<ProferEnvironment>
  return typeof candidate.id === 'string' && candidate.id.length > 0
    && typeof candidate.name === 'string'
    && (candidate.kind === 'local' || candidate.kind === 'paired' || candidate.kind === 'ssh')
    && (candidate.lifecycle === 'app' || candidate.lifecycle === 'detached')
    && Array.isArray(candidate.folders) && candidate.folders.every(folder => typeof folder === 'string')
    && Boolean(candidate.envVars) && typeof candidate.envVars === 'object' && !Array.isArray(candidate.envVars)
    && typeof candidate.createdAt === 'number' && typeof candidate.updatedAt === 'number'
}

export function readEnvironmentStore(path: string): EnvironmentStoreFile {
  if (!existsSync(path)) return { version: 1, environments: [] }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')) }
  catch (error) { throw new Error(`环境配置损坏，已阻止覆盖: ${path}`, { cause: error }) }
  const file = parsed as Partial<EnvironmentStoreFile> | null
  if (!file || file.version !== 1 || !Array.isArray(file.environments)) throw new Error(`环境配置格式或版本不支持: ${path}`)
  return {
    version: 1,
    environments: file.environments.filter(isEnvironment),
    ...(typeof file.currentId === 'string' ? { currentId: file.currentId } : {}),
    ...(file.initialized === true ? { initialized: true } : {}),
  }
}

export function writeEnvironmentStore(path: string, file: EnvironmentStoreFile): void {
  mkdirSync(dirname(path), { recursive: true })
  const pending = `${path}.tmp`
  // 所有走本函数的写入都意味着迁移已经发生过：带上 initialized，删除全部环境后不再重新迁移。
  writeFileSync(pending, JSON.stringify({ ...file, initialized: true }, null, 2), 'utf8')
  renameSync(pending, path)
}

export interface KnownTarget {
  id: string
  name: string
  kind: 'local' | 'remote'
  /** 本机独立常驻 Core：生命周期按 detached 迁移。 */
  detached?: boolean
}

/** 首次启动：把现有 Core target 迁移为默认环境（本机固定一个 local，远程一对一枚举）。 */
export function migrateEnvironmentStore(
  file: EnvironmentStoreFile,
  targets: readonly KnownTarget[],
  preferredTargetId: string | undefined,
  now = Date.now(),
): { file: EnvironmentStoreFile; changed: boolean } {
  if (file.environments.length > 0) return { file, changed: false }
  // 已迁移过但当前一个环境都不剩 = 用户主动删光，不能再把默认环境迁回来。
  if (file.initialized === true) return { file, changed: false }
  const environments: ProferEnvironment[] = []
  const make = (name: string, kind: EnvironmentKind, targetId: string | undefined, lifecycle: EnvironmentLifecycle): ProferEnvironment => ({
    id: `env-${randomUUID()}`,
    name,
    kind,
    ...(targetId ? { targetId } : {}),
    folders: [],
    envVars: {},
    lifecycle,
    createdAt: now,
    updatedAt: now,
  })
  for (const target of targets) {
    if (target.kind === 'local') environments.push(make('这台电脑', 'local', target.id, target.detached ? 'detached' : 'app'))
    else environments.push(make(target.name, 'paired', target.id, 'detached'))
  }
  const current = environments.find(environment => environment.targetId === preferredTargetId) ?? environments[0]
  return { file: { version: 1, environments, ...(current ? { currentId: current.id } : {}) }, changed: true }
}