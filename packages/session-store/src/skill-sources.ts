import { assertResourcePath } from './resource-paths'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { GlobalSkillManifest, ResolvedSkillMeta, WorkspaceSkillOverridesFile, WorkspaceSkillSource } from '@profer/shared'

/** 只读取来源元数据。目录名规则由宿主提供；SDK 在预设筛选后才读取正文。 */
interface SkillSourceReader {
  assertSegment(value: string, field: string): string
  describe?(path: string, slug: string): { name: string; version?: string }
}

function read(path: string): Record<string, unknown> | undefined {
  assertResourcePath(path)
  if (!existsSync(path)) return undefined
  let value: unknown
  try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('Skill 来源配置不是有效 JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Skill来源配置格式错误')
  return value as Record<string, unknown>
}

/** 只读全局定义；不执行旧账本改名或修复。 */
export function readGlobalSkillDefinitions(configDir: string, assertSafeSkillSegment: SkillSourceReader['assertSegment']) {
  const globals: Array<GlobalSkillManifest & { path: string }> = []
  for (const [directory, type] of [['builtin', 'builtin-meta'], ['user', 'user-global']] as const) {
    const root = join(configDir, 'global-skills', directory)
    assertResourcePath(root)
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      assertSafeSkillSegment(entry.name, 'global skillId')
      if (entry.isSymbolicLink()) throw new Error('不支持软链全局Skill来源')
      if (!entry.isDirectory()) continue
      const path = join(root, entry.name)
      const value = read(join(path, 'skill-library.json')) ?? read(join(path, 'skill.manifest.json'))
      if (!value || value.schemaVersion !== 1 || value.skillId !== entry.name || value.type !== type || typeof value.slug !== 'string' || typeof value.name !== 'string' || typeof value.version !== 'string') throw new Error('全局Skill账本无效，不按同名猜测来源')
      assertSafeSkillSegment(value.slug, 'global Skill slug')
      assertResourcePath(join(path, 'SKILL.md'))
      assertResourcePath(join(path, 'SKILL.json'))
      assertResourcePath(join(path, 'profer-routing.json'))
      if (!existsSync(join(path, 'SKILL.md'))) throw new Error('全局Skill正文缺失')
      globals.push({ ...(value as unknown as GlobalSkillManifest), path })
    }
  }
  if (new Set(globals.map(g => g.skillId)).size !== globals.length) throw new Error('全局 Skill 身份重复')
  return globals
}

/** 只读来源；不执行旧账本改名/修复/UUID回填，不写入用户Skill库。 */
export function readSkillSourceFiles(configDir: string, workspaceConfigDir: string | undefined, reader: SkillSourceReader) {
  const assertSafeSkillSegment = reader.assertSegment
  const globals = readGlobalSkillDefinitions(configDir, assertSafeSkillSegment)
  const raw = workspaceConfigDir ? read(join(workspaceConfigDir, 'skill-overrides.json')) : undefined
  if (raw && (raw.schemaVersion !== 1 || !raw.globalSkills || typeof raw.globalSkills !== 'object' || Array.isArray(raw.globalSkills))) throw new Error('Skill覆盖配置格式错误')
  const overrides = (raw ?? { schemaVersion: 1, globalSkills: {} }) as unknown as WorkspaceSkillOverridesFile
  for (const override of Object.values(overrides.globalSkills)) {
    if (!override || typeof override.enabled !== 'boolean' || override.replacementWorkspaceSkillId !== undefined && typeof override.replacementWorkspaceSkillId !== 'string' || override.replacementWorkspaceSkillSlug !== undefined && typeof override.replacementWorkspaceSkillSlug !== 'string') throw new Error('Skill覆盖条目无效')
  }
  const local: ResolvedSkillMeta[] = [], localAll: ResolvedSkillMeta[] = []
  if (workspaceConfigDir) for (const [directory, enabled] of [['skills', true], ['skills-inactive', false]] as const) {
    const root = join(workspaceConfigDir, directory)
    assertResourcePath(root)
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      assertSafeSkillSegment(entry.name, 'workspace Skill slug')
      if (entry.isSymbolicLink()) throw new Error('不支持软链工作区Skill来源')
      const path = join(root, entry.name)
      if (!entry.isDirectory() || !existsSync(assertResourcePath(join(path, 'SKILL.md')))) continue
      const source = read(join(path, '.source.json')) as WorkspaceSkillSource | undefined
      assertResourcePath(join(path, 'SKILL.json'))
      assertResourcePath(join(path, 'skill-library.json'))
      assertResourcePath(join(path, 'profer-routing.json'))
      const descriptor = reader.describe?.(path, entry.name)
      const meta: ResolvedSkillMeta = { ...source, slug: entry.name, name: descriptor?.name ?? entry.name, version: descriptor?.version, path, scope: 'workspace', actualSource: 'workspace' }
      localAll.push(meta)
      if (enabled) local.push(meta)
    }
  }
  return { overrides, globals, local, localAll }
}
