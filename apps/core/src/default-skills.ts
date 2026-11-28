/**
 * Core 内置 Skill 播种。
 *
 * 背景：桌面主进程会把随应用打包的 default-skills 播种到 global-skills/builtin，
 * 但无头 Core（Linux 服务器、独立本机 Core）从来没有桌面参与，导致远程连接后
 * Skills 页为空。Core 现在随运行目录携带 default-skills，并在启动时把缺失或
 * 版本变化的内置定义写进 <configDir>/global-skills/builtin，格式与桌面一致。
 */
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readSkillDescriptor } from '@profer/agent-provider-pi/skills/skill-manifest'
import type { CoreConfig } from './config'

interface BuiltinManifest {
  schemaVersion: 1
  skillId: string
  slug: string
  type: 'builtin-meta'
  version: string
  name: string
  description?: string
  createdAt: string
  updatedAt: string
}

function readManifest(path: string): BuiltinManifest | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<BuiltinManifest>
    return value?.schemaVersion === 1 && typeof value.skillId === 'string' && typeof value.version === 'string'
      ? value as BuiltinManifest : undefined
  } catch { return undefined }
}

/** 随包目录优先；也接受同数据根下桌面已播种的 default-skills 作为来源。 */
export function resolveBundledSkillsDir(config: CoreConfig): string | undefined {
  const candidates = [
    process.env.PROFER_DEFAULT_SKILLS_DIR?.trim(),
    join(dirname(process.execPath), 'default-skills'),
    join(import.meta.dir, 'default-skills'),
    join(config.configDir, 'default-skills'),
    // 源码/未打包运行：dist 或 src 两级之上就是仓库的 apps/electron/default-skills。
    join(import.meta.dir, '../../electron/default-skills'),
  ].filter((value): value is string => Boolean(value))
  return candidates.find(path => existsSync(path))
}

function replaceDirectory(source: string, target: string, manifest: BuiltinManifest): void {
  const stage = join(dirname(target), `.stage-${randomUUID()}`)
  const backup = join(dirname(target), `.backup-${randomUUID()}`)
  mkdirSync(dirname(target), { recursive: true })
  try {
    cpSync(source, stage, { recursive: true })
    writeFileSync(join(stage, 'skill-library.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    const hadTarget = existsSync(target)
    if (hadTarget) renameSync(target, backup)
    try { renameSync(stage, target) }
    catch (error) { if (hadTarget) renameSync(backup, target); throw error }
    if (hadTarget) rmSync(backup, { recursive: true, force: true })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** 幂等：缺失即播种；内置版本变化才替换；用户无法直接修改 builtin 定义。 */
export function seedCoreBuiltinGlobalSkills(config: CoreConfig): void {
  const sourceRoot = resolveBundledSkillsDir(config)
  if (!sourceRoot) return
  const targetRoot = join(config.configDir, 'global-skills', 'builtin')
  mkdirSync(targetRoot, { recursive: true })
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const source = join(sourceRoot, entry.name)
    if (!existsSync(join(source, 'SKILL.md'))) continue
    try {
      const descriptor = readSkillDescriptor(source, entry.name).descriptor
      const skillId = `builtin-${entry.name}`
      const target = join(targetRoot, skillId)
      const existing = readManifest(join(target, 'skill-library.json'))
      if (existing && existsSync(join(target, 'SKILL.md')) && existing.version === descriptor.version) continue
      const now = new Date().toISOString()
      replaceDirectory(source, target, {
        schemaVersion: 1,
        skillId,
        slug: descriptor.slug,
        type: 'builtin-meta',
        version: descriptor.version,
        name: descriptor.name,
        ...(descriptor.description ? { description: descriptor.description } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      })
      console.log(`[Core] 已播种内置 Skill: ${entry.name} (${descriptor.version})`)
    } catch (error) {
      console.warn('[Core] 内置 Skill 播种失败:', entry.name, error instanceof Error ? error.message : error)
    }
  }
}