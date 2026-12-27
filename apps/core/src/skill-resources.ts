import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, lstatSync, copyFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, isAbsolute } from 'node:path'
import type { EffectiveAgentPresetPolicy, RuntimeSkillsProjection } from '@profer/shared'
import { createSkillRoutingSnapshot, buildSkillCatalog, routeSkillsForTask } from '@profer/agent-provider-pi/skills/skill-routing'
import { assertSafeSkillSegment } from '@profer/agent-provider-pi/skills/skill-path-security'
import { resolveCoreSkillSources } from './skill-sources'
import type { CoreConfig } from './config'

const SKIP_ENTRIES = new Set(['node_modules', '.git', '.source.json', 'skill-library.json'])
const PROJECTION_CACHE_LIMIT = 128
const projectionCache = new Map<string, { fingerprint: string; snapshot: Awaited<ReturnType<typeof createSkillRoutingSnapshot>> }>()

function contained(root: string, path: string): boolean {
  const rel = relative(realpathSync(root), realpathSync(path))
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}
function hashSkillTree(source: string, hash: ReturnType<typeof createHash>, root = source, prefix = ''): void {
  if (lstatSync(source).isSymbolicLink() || !contained(root, source)) throw new Error('Skill含不支持的软链或越界路径')
  const st = statSync(source)
  if (st.isFile()) {
    hash.update(`F:${prefix}:${st.size}:${st.mtimeMs}\n`)
    return
  }
  hash.update(`D:${prefix}\n`)
  for (const item of readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_ENTRIES.has(item.name)) continue
    hashSkillTree(join(source, item.name), hash, root, prefix ? `${prefix}/${item.name}` : item.name)
  }
}
function copySkill(source: string, destination: string, root = source): void {
  if (lstatSync(source).isSymbolicLink() || !contained(root, source)) throw new Error('Skill含不支持的软链或越界路径')
  if (statSync(source).isFile()) { copyFileSync(source, destination); return }
  mkdirSync(destination, { recursive: true })
  for (const item of readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_ENTRIES.has(item.name)) continue
    copySkill(join(source, item.name), join(destination, item.name), root)
  }
}
function setProjectionCache(key: string, entry: { fingerprint: string; snapshot: Awaited<ReturnType<typeof createSkillRoutingSnapshot>> }): void {
  if (projectionCache.has(key)) projectionCache.delete(key)
  projectionCache.set(key, entry)
  if (projectionCache.size > PROJECTION_CACHE_LIMIT) {
    const oldest = projectionCache.keys().next().value
    if (oldest !== undefined) projectionCache.delete(oldest)
  }
}

/**
 * 每会话只读 Skill 投影。
 *
 * 投影目录必须按会话稳定复用：`buildSkillCatalog` 会把投影的绝对路径写进
 * system prompt 的 `<skill_root>`。如果路径里带每轮 runId，system prompt 每轮都会变，
 * 服务端 prompt cache 会从系统提示词开始整段失效（表现为每个用户回合首请求 0% 命中）。
 * 同一会话的 Run 由 Core 串行执行，固定目录在当前 Run 开始前清空并重建；
 * 预设/技能集合真正变化时才改变目录内容，属于合理的缓存失效。
 */
export async function prepareCoreWorkspaceSkills(input: {
  config: CoreConfig; workspaceConfigDir?: string; sessionId: string; runId: string; policy: EffectiveAgentPresetPolicy; toolNames: string[]; prompt: string
}): Promise<{ system: string; task: string; loaded: string[] }> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.runId)) throw new Error('Skill资源Run身份无效')
  const selected = input.policy.allowedSkillSlugs === undefined ? undefined : new Set(input.policy.allowedSkillSlugs)
  const empty = () => ({ system: '', task: routeSkillsForTask({ skills: [], allowedSlugs: [] }, { userMessage: input.prompt }).prompt, loaded: [] as string[] })
  // 显式关闭全部Skills时不读取被禁用的任何资源根。
  if (selected?.size === 0) return empty()
  const resolution = resolveCoreSkillSources(input.config, input.workspaceConfigDir)
  const skills = resolution.skills.filter(skill => !selected || selected.has(skill.slug))
  for (const skill of skills) assertSafeSkillSegment(skill.slug, 'Core Skill slug')
  if (selected && [...selected].some(slug => !skills.some(skill => skill.slug === slug))) throw new Error('Core预设所需Skill不存在或不可读')
  if (!skills.length) return empty()
  // 固定会话级路径（不含 runId）：保证 system prompt 的 skill_root 跨轮稳定。
  const projectionPath = join(input.config.configDir, 'core-resources', input.sessionId, 'skill-projection')
  const projectionSkillsPath = join(projectionPath, 'skills')
  const hasher = createHash('sha256')
  hasher.update(JSON.stringify({
    policy: input.policy,
    toolNames: [...input.toolNames].sort(),
  }))
  for (const skill of [...skills].sort((a, b) => a.slug.localeCompare(b.slug))) {
    hasher.update(`\nS:${skill.slug}:${skill.path}\n`)
    hashSkillTree(skill.path, hasher)
  }
  const fingerprint = hasher.digest('hex')
  const cached = projectionCache.get(projectionPath)
  if (cached && cached.fingerprint === fingerprint && existsSync(projectionSkillsPath)) {
    const routed = routeSkillsForTask(cached.snapshot, { userMessage: input.prompt })
    return { system: buildSkillCatalog(cached.snapshot), task: routed.prompt, loaded: [...cached.snapshot.allowedSlugs] }
  }
  const source: RuntimeSkillsProjection = { ...resolution, path: projectionPath, skills }
  const checked = await createSkillRoutingSnapshot({ projection: source, policy: input.policy, toolNames: input.toolNames, useSourcePaths: true })
  if (selected && checked.skills.some(skill => skill.blocked)) throw new Error(`Core所需Skill依赖不可用：${checked.skills.filter(skill => skill.blocked).map(skill => `${skill.slug}:${skill.blocked}`).join(', ')}`)
  const allowed = checked.allowedSlugs
  // 清掉上一轮投影，避免预设缩小后旧 skill 目录残留；本会话的 Run 串行执行。
  rmSync(projectionSkillsPath, { recursive: true, force: true })
  mkdirSync(projectionSkillsPath, { recursive: true })
  const allowedSkills = skills.filter(skill => allowed.includes(skill.slug))
  for (const skill of allowedSkills) copySkill(skill.path, join(projectionSkillsPath, skill.slug))
  const snapshot = await createSkillRoutingSnapshot({ projection: { ...source, path: projectionPath, skills: allowedSkills }, policy: input.policy, toolNames: input.toolNames })
  setProjectionCache(projectionPath, { fingerprint, snapshot })
  const routed = routeSkillsForTask(snapshot, { userMessage: input.prompt })
  return { system: buildSkillCatalog(snapshot), task: routed.prompt, loaded: [...snapshot.allowedSlugs] }
}
