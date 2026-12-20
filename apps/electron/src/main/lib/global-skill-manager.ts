import { resolveSkillSources } from '@profer/agent-provider-pi/skills/skill-resolution'
/**
 * 全局 Skill 管理器：全局定义、工作区覆盖和运行时有效投影的唯一入口。
 *
 * 全局定义与工作区副本永远分开存储；运行时只消费 resolve/prepare 产出的有效投影，
 * 不直接把全局目录和工作区目录同时交给 Claude/Pi，避免重复发现。
 */
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, mkdirSync, rmSync, renameSync, writeFileSync, unlinkSync, copyFileSync, statSync, lstatSync, readlinkSync, symlinkSync, cpSync } from 'node:fs'
import { join, dirname, relative, resolve, basename, sep } from 'node:path'
import { assertSafeSkillSegment, canonicalSkillSegmentKey, safeSkillPath, assertSafeSkillRootChild } from './skill-path-security'
import {
  getBuiltinGlobalSkillsDir,
  getDefaultSkillsDir,
  getGlobalSkillsIndexPath,
  getConfigDir,
  getUserGlobalSkillsDir,
  getWorkspaceRuntimeSkillsDir,
  getWorkspaceSkillOverridesPath,
  getSkillSystemMigrationPath,
  getWorkspaceSkillsDir,
  getInactiveSkillsDir,
  getAgentWorkspacePath,
  getAgentWorkspacesDir,
  getAgentWorkspacesIndexPath,
  parseSkillVersion,
} from './config-paths'
import { writeJsonFileAtomic, readJsonFileSafe } from './safe-file'
import { normalizeDefaultSkillSlug } from './default-skill-slugs'
import { ensureSkillCard, hasSkillCard, readSkillCardDismissals, readSkillDescriptor, readSkillManifest, writeSkillManifest, skillCardDismissalKey, SKILL_MANIFEST_FILENAME } from './skill-manifest'
import { migrateRoutingSidecar } from './skill-sidecar-migration'
import type {
  GlobalSkillManifest,
  GlobalSkillMeta,
  GlobalSkillDeleteBlockers,
  GlobalSkillWorkspaceReference,
  GlobalSkillSource,
  GlobalSkillType,
  ResolvedSkillMeta,
  RuntimeSkillsProjection,
  SkillManifestPatch,
  WorkspaceSkillCardState,
  WorkspaceGlobalSkillOverride,
  WorkspaceSkillCopyResult,
  WorkspaceSkillOverridesFile,
  WorkspaceSkillSource,
} from '@profer/shared'

interface GlobalSkillIndex {
  schemaVersion: 1
  skills: Record<string, Pick<GlobalSkillManifest, 'skillId' | 'slug' | 'type' | 'version'>>
}

interface SkillRootsOverride {
  globalRoot: string
  workspacesRoot: string
}

interface LegacyMasterSource {
  sourceKind?: 'master' | 'workspace'
  masterSlug?: string
  sourceVersion?: string
  baselineVersion?: string
  sourceWorkspaceSlug?: string
  sourceWorkspaceName?: string
  importedAt?: string
}

interface SkillSystemMigrationState {
  schemaVersion: 1 | 2 | 3
  status: 'in-progress' | 'failed' | 'completed'
  startedAt: string
  completedAt?: string
  completedWorkspaces: string[]
  migratedLegacyMasters: string[]
  failedEntries: string[]
}

let rootsOverride: SkillRootsOverride | null = null
let bundledSkillsRoot: string | null = null
let globalSkillSystemInitialized = false

// ============================================================
// 同步扫盘缓存（性能 P0-5b）
//
// prepareRuntimeSkills / resolveEffectiveSkills 每次工具装配都会走 allGlobalManifests()
// 与 skillDirectoryHash()，后者对每个已解析 Skill 递归读取并 sha256 所有文件；
// 工作区扫描还逐个读 descriptor / .source.json。用「目录条目列表 + 文件 mtime/size」
// 组成签名做结果缓存：外部修改（writeFileSync / writeManifest / 删除 / 改名）后签名变化，
// 结果自动刷新；签名不变时零文件读取。
//
// 缓存值只作为不可变数据保存，调用方拿到的是拷贝，避免修改污染缓存。
// ============================================================

/** 文件签名：mtimeMs + size + ino（ino 兜住同尺寸快速重写导致的 mtime 撞车）。缺失返回 missing。 */
function fileStatSignature(filePath: string): string {
  try {
    const stat = statSync(filePath)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch {
    return 'missing'
  }
}

/** 目录条目签名：仅排序后的名字列表（目录 mtime 变化不可靠，名字列表才可靠）。 */
function directoryEntrySignature(dir: string): string {
  try {
    return readdirSync(dir).sort().join('\0')
  } catch {
    return 'missing'
  }
}

function cloneManifest(manifest: GlobalSkillManifest): GlobalSkillManifest {
  return JSON.parse(JSON.stringify(manifest)) as GlobalSkillManifest
}

function cloneResolvedSkill(skill: ResolvedSkillMeta): ResolvedSkillMeta {
  return { ...skill }
}

/** 全局 manifest 列表缓存：键为 manifest 路径，值为文件签名 + 解析结果。 */
const manifestCache = new Map<string, { signature: string; manifest: GlobalSkillManifest | null }>()
let manifestScanSignatureCache: string | null = null
let manifestScanCache: GlobalSkillManifest[] | null = null

/** 目录内容 hash 缓存：键为目录路径，值为条目签名 + hash。 */
const directoryHashCache = new Map<string, { signature: string; hash: string }>()

/** 工作区 Skill 扫描缓存：键为扫描根，值为（文件签名集合 + 解析结果列表）。 */
const workspaceScanCache = new Map<string, { signature: string; skills: ResolvedSkillMeta[] }>()

/** 清空全部扫盘缓存（测试切换根目录 / 进程内重置时使用）。 */
function clearGlobalSkillScanCaches(): void {
  manifestCache.clear()
  manifestScanSignatureCache = null
  manifestScanCache = null
  directoryHashCache.clear()
  workspaceScanCache.clear()
}

/** 运行时资源路径由主进程在注册 IPC 前注入；测试可注入临时 bundle。 */
export function configureGlobalSkillSystem(bundleRoot: string): void {
  bundledSkillsRoot = resolve(bundleRoot)
  globalSkillSystemInitialized = false
}

/**
 * 在 Agent 可启动之前初始化全局 Skill；可安全重复调用。
 * seed 与迁移都具备重入能力，因此首次 Agent run 也会在此兜底。
 */
export function ensureGlobalSkillSystemReady(): void {
  if (globalSkillSystemInitialized) return
  if (!bundledSkillsRoot) return
  // 技能系统是**增强能力**，不是会话可用性的前提：seed / 迁移 / 旧路由侧车任何一步失败
  // 都只记日志并保持「未就绪」，由下一次 run 重试。
  // 反过来（让错误穿出去）会让一个坏掉的工作区把**所有**工作区的 run 全部打断，
  // 这正是「拔掉一个外接项目 → 其他项目发不出消息」的根因之一。
  let seedFailed = false
  try {
    seedBuiltinGlobalSkills(bundledSkillsRoot)
  } catch (error) {
    seedFailed = true
    console.warn('[全局 Skill] 内置 Skill 播种失败，本轮降级继续:', error instanceof Error ? error.message : error)
  }
  let migrationFailed = true
  try {
    const migration = migrateLegacyWorkspaceSkills(bundledSkillsRoot)
    migrationFailed = migration.failed.length > 0
  } catch (error) {
    console.warn('[全局 Skill] Skill 迁移失败，下一轮重试:', error instanceof Error ? error.message : error)
  }
  try {
    migrateRoutingSidecars()
  } catch (error) {
    console.warn('[全局 Skill] 路由侧车迁移失败，下一轮重试:', error instanceof Error ? error.message : error)
  }
  // 有失败项时下一个 Agent run 仍会重试；成功后才缓存本进程就绪状态。
  globalSkillSystemInitialized = !seedFailed && !migrationFailed
}

/**
 * 跑 run 前的技能投影（失败降级）。
 *
 * 调用方全部是「给模型补充 Skill 清单/插件路径」的增强路径：投影拿不到时本轮应当
 * 没有 skill、但对话必须能继续。只有真正的会话前提（cwd / 存储 / 权限）才该拦下本轮。
 */
export function prepareRuntimeSkillsSafe(workspaceSlug: string | undefined): RuntimeSkillsProjection | undefined {
  if (!workspaceSlug) return undefined
  try {
    return prepareRuntimeSkills(workspaceSlug)
  } catch (error) {
    console.warn(`[全局 Skill] 工作区 ${workspaceSlug} 的 Skill 投影不可用，本轮不加载 Skill:`, error instanceof Error ? error.message : error)
    return undefined
  }
}

/** 测试用目录替身；生产代码不调用。 */
export function __setGlobalSkillRoots(globalRoot: string, workspacesRoot: string): void {
  rootsOverride = { globalRoot, workspacesRoot }
  mkdirSync(globalRoot, { recursive: true })
  mkdirSync(workspacesRoot, { recursive: true })
  clearGlobalSkillScanCaches()
}

export function __resetGlobalSkillRoots(): void {
  rootsOverride = null
  bundledSkillsRoot = null
  globalSkillSystemInitialized = false
  clearGlobalSkillScanCaches()
}

function globalRoot(): string {
  return rootsOverride?.globalRoot ?? getBuiltinGlobalSkillsDir().replace(/[\\/]builtin$/, '')
}
function builtinRoot(): string {
  return rootsOverride ? join(globalRoot(), 'builtin') : getBuiltinGlobalSkillsDir()
}
function userRoot(): string {
  if (rootsOverride) return join(globalRoot(), 'user')
  return getUserGlobalSkillsDir()
}
function workspaceRoot(slug: string): string {
  assertSafeSkillSegment(slug, 'workspaceSlug')
  return rootsOverride ? safeSkillPath(rootsOverride.workspacesRoot, slug, 'workspaceSlug') : getAgentWorkspacePath(slug)
}
function workspaceSkillsRoot(slug: string): string {
  assertSafeSkillSegment(slug, 'workspaceSlug')
  return rootsOverride ? safeSkillPath(workspaceRoot(slug), 'skills', 'workspace skills root') : getWorkspaceSkillsDir(slug)
}
function workspaceInactiveRoot(slug: string): string {
  assertSafeSkillSegment(slug, 'workspaceSlug')
  return rootsOverride ? safeSkillPath(workspaceRoot(slug), 'skills-inactive', 'workspace inactive skills root') : getInactiveSkillsDir(slug)
}
function overridesPath(slug: string): string {
  assertSafeSkillSegment(slug, 'workspaceSlug')
  return rootsOverride ? safeSkillPath(workspaceRoot(slug), 'skill-overrides.json', 'workspace overrides path') : getWorkspaceSkillOverridesPath(slug)
}
function runtimeRoot(slug: string): string {
  assertSafeSkillSegment(slug, 'workspaceSlug')
  const root = rootsOverride ? join(workspaceRoot(slug), '.runtime', 'skills') : getWorkspaceRuntimeSkillsDir(slug)
  return assertSafeSkillRootChild(workspaceRoot(slug), root, 'runtime root')
}
function migrationPath(): string {
  return rootsOverride ? join(globalRoot(), 'skill-system-migration.json') : getSkillSystemMigrationPath()
}
function legacyDefaultSkillsRoot(): string {
  // 测试根将旧 master 放在独立目录，生产环境沿用历史 default-skills 位置作为只读迁移来源。
  return rootsOverride ? join(globalRoot(), 'legacy-default-skills') : getDefaultSkillsDir()
}
function readMigrationState(): SkillSystemMigrationState {
  const stored = readJsonFileSafe<Partial<SkillSystemMigrationState>>(migrationPath())
  const status = stored?.status === 'completed' || stored?.status === 'failed' ? stored.status : 'in-progress'
  return {
    // schema 3 重新盘点 schema 1/2 已完成的工作区：旧实现曾把正常元 Skill
    // 副本提前标为 unknown-legacy 或直接跳过，必须允许本次规则升级重入修正。
    schemaVersion: stored?.schemaVersion === 3 ? 3 : 1,
    status,
    startedAt: stored?.startedAt ?? new Date().toISOString(),
    ...(stored?.completedAt ? { completedAt: stored.completedAt } : {}),
    completedWorkspaces: stored?.schemaVersion === 3 && Array.isArray(stored?.completedWorkspaces) ? stored.completedWorkspaces : [],
    migratedLegacyMasters: Array.isArray(stored?.migratedLegacyMasters) ? stored.migratedLegacyMasters : [],
    failedEntries: Array.isArray(stored?.failedEntries) ? stored.failedEntries : [],
  }
}
function writeMigrationState(state: SkillSystemMigrationState): void {
  mkdirSync(dirname(migrationPath()), { recursive: true })
  writeJsonFileAtomic(migrationPath(), state)
}

function globalIndex(): GlobalSkillIndex {
  const stored = readJsonFileSafe<GlobalSkillIndex>(getGlobalSkillsIndexPathForRoot())
  const skills: GlobalSkillIndex['skills'] = {}
  // manifest 是定义本身，索引只是加速/展示数据；每次读取都从 manifest
  // 重建有效条目，避免索引缺失、损坏或残留条目导致全局 Skill 丢失。
  for (const manifest of allGlobalManifests()) {
    skills[manifest.skillId] = {
      skillId: manifest.skillId,
      slug: manifest.slug,
      type: manifest.type,
      version: manifest.version,
    }
  }
  if (stored?.schemaVersion === 1 && stored.skills) {
    // 保留尚未被本次目录扫描发现的条目只会掩盖损坏，因此不合并 stale index。
    // 读取 stored 仅用于兼容旧文件格式和后续迁移诊断。
    void stored
  }
  return { schemaVersion: 1, skills }
}
function getGlobalSkillsIndexPathForRoot(): string {
  return rootsOverride ? join(globalRoot(), 'index.json') : getGlobalSkillsIndexPath()
}
function saveGlobalIndex(index: GlobalSkillIndex): void {
  mkdirSync(dirname(getGlobalSkillsIndexPathForRoot()), { recursive: true })
  writeJsonFileAtomic(getGlobalSkillsIndexPathForRoot(), index)
}

/** 库账本：全局库对每个技能的私有记录，不属于技能本体；名字刻意与模块清单 SKILL.json 区分。 */
const LEDGER_FILENAME = 'skill-library.json'
/** 旧名账本：首次读取时就地改名；旧版本遗留在工作区副本里的旧名文件同样不得复制或计入指纹。 */
const LEGACY_LEDGER_FILENAME = 'skill.manifest.json'
export const LEDGER_FILENAMES: readonly string[] = [LEDGER_FILENAME, LEGACY_LEDGER_FILENAME]

function manifestPath(skillId: string, type: GlobalSkillType): string {
  const root = type === 'builtin-meta' ? builtinRoot() : userRoot()
  return join(safeSkillPath(root, skillId, 'global skillId'), LEDGER_FILENAME)
}
function skillPath(skillId: string, type: GlobalSkillType): string {
  return dirname(manifestPath(skillId, type))
}
function sourcePath(skill: GlobalSkillManifest): string {
  return skillPath(skill.skillId, skill.type)
}
function readManifest(skillId: string, type: GlobalSkillType): GlobalSkillManifest | null {
  const path = manifestPath(skillId, type)
  const legacyPath = join(dirname(path), LEGACY_LEDGER_FILENAME)
  if (!existsSync(path) && existsSync(legacyPath)) {
    try {
      renameSync(legacyPath, path)
    } catch (error) {
      console.warn(`[全局 Skill] 旧名账本改名失败，本次按旧名读取: ${skillId}`, error)
      return parseManifest(legacyPath, skillId, type)
    }
  }
  return parseManifest(path, skillId, type)
}
function parseManifest(path: string, skillId: string, type: GlobalSkillType): GlobalSkillManifest | null {
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf-8')) as GlobalSkillManifest
    if (value.schemaVersion !== 1 || value.skillId !== skillId || value.type !== type) return null
    assertSafeSkillSegment(value.skillId, 'global skillId')
    assertSafeSkillSegment(value.slug, 'global Skill slug')
    return value
  } catch {
    return null
  }
}

/**
 * 读取单个全局 manifest（带文件签名缓存）：文件未变时不再读盘 / JSON.parse。
 * 返回拷贝，调用方修改不会污染缓存。
 */
function readManifestCached(skillId: string, type: GlobalSkillType): GlobalSkillManifest | null {
  const path = manifestPath(skillId, type)
  // 旧名账本首次读取会就地改名：改名后再次按当前路径读取，避免直接用改名前的签名。
  const legacyPath = join(dirname(path), LEGACY_LEDGER_FILENAME)
  if (!existsSync(path) && existsSync(legacyPath)) return readManifest(skillId, type)

  const signature = fileStatSignature(path)
  const cached = manifestCache.get(path)
  if (cached && cached.signature === signature) return cached.manifest ? cloneManifest(cached.manifest) : null

  const manifest = parseManifest(path, skillId, type)
  manifestCache.set(path, { signature, manifest: manifest ? cloneManifest(manifest) : null })
  return manifest ? cloneManifest(manifest) : null
}

/** 扫描签名：根列表 + 每个 manifest 文件签名 + 目录条目名单（钉住新增 / 删除 / 修改）。 */
function manifestScanSignature(): string {
  const parts: string[] = []
  for (const [type, root] of [['builtin-meta', builtinRoot()], ['user-global', userRoot()]] as const) {
    if (!existsSync(root)) {
      parts.push(`${type}:<missing>`)
      continue
    }
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const dirPath = join(root, entry.name)
      parts.push(`${type}/${entry.name}@${fileStatSignature(join(dirPath, LEDGER_FILENAME))}:${fileStatSignature(join(dirPath, LEGACY_LEDGER_FILENAME))}`)
    }
  }
  return parts.join('\n')
}

function allGlobalManifests(): GlobalSkillManifest[] {
  const scanSignature = manifestScanSignature()
  if (manifestScanSignatureCache === scanSignature && manifestScanCache) {
    return manifestScanCache.map(cloneManifest)
  }

  const result: GlobalSkillManifest[] = []
  const seenManifestPaths = new Set<string>()
  for (const [type, root] of [['builtin-meta', builtinRoot()], ['user-global', userRoot()]] as const) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifest = readManifestCached(entry.name, type)
      const path = join(root, entry.name, LEDGER_FILENAME)
      seenManifestPaths.add(path)
      if (manifest) result.push(manifest)
    }
  }
  // 清理已删除目录的 manifest 缓存条目，避免长期增长。
  for (const cachedPath of [...manifestCache.keys()]) {
    if (cachedPath.startsWith(globalRoot()) && !seenManifestPaths.has(cachedPath)) manifestCache.delete(cachedPath)
  }

  manifestScanSignatureCache = scanSignature
  manifestScanCache = result.map(cloneManifest)
  return result
}

interface ParsedSkillMeta {
  slug: string
  name: string
  description?: string
}

function parseMeta(content: string, fallbackSlug: string): ParsedSkillMeta {
  const fields: Record<string, string> = {}
  const match = content.replace(/^\uFEFF/, '').match(/^---\s*\n([\s\S]*?)\n---/)
  for (const line of match?.[1]?.split('\n') ?? []) {
    const index = line.indexOf(':')
    if (index < 0 || /^\s/.test(line)) continue
    const key = line.slice(0, index).trim()
    if (!['name', 'description'].includes(key)) continue
    fields[key] = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  return { slug: fallbackSlug, name: fields.name || fallbackSlug, ...(fields.description ? { description: fields.description } : {}) }
}

function readSkillManifestFromDir(dir: string, skillId: string, type: GlobalSkillType, source?: GlobalSkillSource): GlobalSkillManifest {
  // 保留原有硬约束：没有 SKILL.md 的目录不是 Skill。
  readFileSync(join(dir, 'SKILL.md'), 'utf-8')
  // 名称 / 描述 / 版本统一按「模块清单优先、frontmatter 回退」解析，避免与路由各算一套。
  const descriptor = readSkillDescriptor(dir).descriptor
  const now = new Date().toISOString()
  assertSafeSkillSegment(descriptor.slug, 'global Skill slug')
  return {
    schemaVersion: 1,
    skillId,
    slug: descriptor.slug,
    type,
    version: descriptor.version,
    name: descriptor.name,
    ...(descriptor.description ? { description: descriptor.description } : {}),
    createdAt: now,
    updatedAt: now,
    ...(source ? { source } : {}),
  }
}

/** 清理某目录下的 manifest 缓存条目（删除 / 写入 / 改名后立即失效）。 */
function invalidateManifestCacheForPath(dirPath: string): void {
  const prefix = `${dirPath}${sep}`
  for (const cachedPath of [...manifestCache.keys()]) {
    if (cachedPath === dirPath || cachedPath.startsWith(prefix)) manifestCache.delete(cachedPath)
  }
}

/** 工作区 Skill 写操作后的缓存失效：扫描缓存按根前缀删除（key 含 includeInactive 后缀），目录内容 hash 整体清空。 */
function invalidateWorkspaceSkillCaches(workspaceSlug: string): void {
  for (const root of [workspaceSkillsRoot(workspaceSlug), workspaceInactiveRoot(workspaceSlug)]) {
    const prefix = `${root}\0`
    for (const key of [...workspaceScanCache.keys()]) {
      if (key === root || key.startsWith(prefix)) workspaceScanCache.delete(key)
    }
  }
  directoryHashCache.clear()
}

interface DirectoryReplaceOperations {
  rename: typeof renameSync
  remove: typeof rmSync
}

const directoryReplaceOperations: DirectoryReplaceOperations = {
  rename: renameSync,
  remove: rmSync,
}

/**
 * 将已准备好的目录切换到 target。
 * target 已存在时先改名为 backup，绝不先删除；新目录切换失败则恢复 backup。
 */
function replaceStagedDirectory(staged: string, target: string, ops = directoryReplaceOperations, afterReplace?: () => void): void {
  const backup = `${target}.${randomUUID()}.backup`
  let backedUp = false
  try {
    if (existsSync(target)) {
      ops.rename(target, backup)
      backedUp = true
    }
    try {
      ops.rename(staged, target)
      afterReplace?.()
    } catch (error) {
      if (existsSync(target)) {
        try { ops.remove(target, { recursive: true, force: true }) } catch { /* 保留原始错误 */ }
      }
      if (backedUp && existsSync(backup) && !existsSync(target)) {
        ops.rename(backup, target)
        backedUp = false
      }
      throw error
    }
    if (backedUp && existsSync(backup)) {
      try { ops.remove(backup, { recursive: true, force: true }) } catch (error) {
        // 新目录已经可读；保留 backup 供后续人工恢复，不能反向破坏新源。
        console.warn(`[全局 Skill] 清理旧目录备份失败，已保留: ${backup}`, error)
      }
    }
  } catch (error) {
    if (existsSync(staged)) {
      try { ops.remove(staged, { recursive: true, force: true }) } catch { /* 保留原始错误 */ }
    }
    if (backedUp && existsSync(backup) && !existsSync(target)) {
      try { ops.rename(backup, target) } catch { /* 保留原始错误 */ }
    }
    throw error
  }
}

/** 不应进入用户 Skill 副本或 Agent runtime 的工程/缓存目录。 */
const SKILL_COPY_BLOCKLIST = new Set(['.git', '.hg', '.svn', 'node_modules', 'dist', 'build', '.next', '.cache', 'coverage', '__pycache__'])
const RUNTIME_PROJECTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function shouldCopySkillEntry(name: string): boolean {
  return !SKILL_COPY_BLOCKLIST.has(name)
}

/**
 * 只复制普通目录与普通文件：不跟随 symlink，且统一忽略工程产物。
 * 这避免全局/工作区复制与 runtime projection 因符号链接或 node_modules 越过 Skill 根。
 *
 * `exclude` 用于剥掉不属于技能本体的文件：库账本（`LEDGER_FILENAMES`）与工作区来源 `.source.json`
 * 只属于“当前安装的管理层”，跟到工作区副本或运行时投影里只会变成没人读的旧数据。
 */
export function copySkillDirectorySafely(source: string, target: string, options: { exclude?: readonly string[] } = {}): void {
  const sourceStat = statSync(source)
  if (!sourceStat.isDirectory()) throw new Error(`Skill 来源不是目录: ${source}`)
  const exclude = options.exclude ? new Set(options.exclude) : undefined
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!shouldCopySkillEntry(entry.name) || entry.isSymbolicLink() || exclude?.has(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) copySkillDirectorySafely(from, to, options)
    else if (entry.isFile()) copyFileSync(from, to)
  }
}

function copyDirectoryAtomic(source: string, target: string, prepare?: (staged: string) => void, afterReplace?: () => void): void {
  const temporary = `${target}.${randomUUID()}.tmp`
  mkdirSync(dirname(target), { recursive: true })
  try {
    copySkillDirectorySafely(source, temporary)
    prepare?.(temporary)
    replaceStagedDirectory(temporary, target, directoryReplaceOperations, afterReplace)
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
    throw error
  }
}

/** 仅供 BDD 验证目录切换失败恢复；生产路径使用 copyDirectoryAtomic。 */
export function __replaceStagedDirectoryForTest(staged: string, target: string, failAfterBackup = false): void {
  replaceStagedDirectory(staged, target, {
    rename: ((source: string, destination: string) => {
      if (failAfterBackup && source === staged) throw new Error('模拟新目录切换失败')
      renameSync(source, destination)
    }) as typeof renameSync,
    remove: rmSync,
  })
}

function writeManifest(manifest: GlobalSkillManifest): void {
  writeJsonFileAtomic(manifestPath(manifest.skillId, manifest.type), manifest)
  invalidateManifestCacheForPath(skillPath(manifest.skillId, manifest.type))
}

function skillSlugsEqual(left: string, right: string): boolean {
  return canonicalSkillSegmentKey(left) === canonicalSkillSegmentKey(right)
}

function globalSkillSlugExists(slug: string, excludedSkillId?: string): boolean {
  const key = canonicalSkillSegmentKey(slug)
  return allGlobalManifests().some((skill) => skill.skillId !== excludedSkillId && canonicalSkillSegmentKey(skill.slug) === key)
}

/** 在大小写敏感宿主上也按 Windows 目录语义定位现有 Skill。 */
function findWorkspaceSkillPath(root: string, slug: string): string | undefined {
  if (!existsSync(root)) return undefined
  const key = canonicalSkillSegmentKey(slug)
  const entry = readdirSync(root, { withFileTypes: true })
    .find((candidate) => candidate.isDirectory()
      && !candidate.isSymbolicLink()
      && canonicalSkillSegmentKey(candidate.name) === key)
  if (!entry) return undefined
  assertSafeSkillSegment(entry.name, 'workspace Skill slug')
  return safeSkillPath(root, entry.name, 'workspace Skill slug')
}

export function listGlobalSkills(workspaceSlug?: string): GlobalSkillMeta[] {
  if (workspaceSlug !== undefined) assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  const overrides = workspaceSlug !== undefined ? readWorkspaceSkillOverrides(workspaceSlug) : { schemaVersion: 1 as const, globalSkills: {} }
  const workspaceSkills = workspaceSlug === undefined ? [] : scanWorkspaceSkills(workspaceSlug)
  const dismissed = workspaceSlug === undefined ? readSkillCardDismissals(getConfigDir()) : undefined
  const result: GlobalSkillMeta[] = allGlobalManifests().map((manifest) => {
    const override = overrides.globalSkills[manifest.skillId]
    const replaced = Boolean(override?.replacementWorkspaceSkillId ?? override?.replacementWorkspaceSkillSlug)
    const replacementSkill = override?.replacementWorkspaceSkillId
      ? workspaceSkills.find((skill) => skill.workspaceSkillId === override.replacementWorkspaceSkillId)
      : undefined
    const replacementPath = workspaceSlug && override?.replacementWorkspaceSkillSlug
      ? findWorkspaceSkillPath(workspaceSkillsRoot(workspaceSlug), override.replacementWorkspaceSkillSlug)
      : undefined
    const replacementSource = replacementSkill
      ? readSource(replacementSkill.path)
      : replacementPath && existsSync(join(replacementPath, 'SKILL.md')) ? readSource(replacementPath) : undefined
    const replacementActive = Boolean(override?.replacementWorkspaceSkillId
      ? replacementSkill?.workspaceSkillId === override.replacementWorkspaceSkillId
      : replacementSource?.sourceSkillId === manifest.skillId)
    // actualSource 只描述该全局定义的实际来源。未关联的同名 workspace Skill
    // 仍由 resolver 按 workspace 优先级处理，但不能把全局定义伪装成 workspace 来源。
    return {
      ...manifest,
      ...(dismissed && manifest.type === 'user-global' && !hasSkillCard(sourcePath(manifest))
        && !dismissed.has(skillCardDismissalKey('global', manifest.skillId)) ? { needsCardReminder: true } : {}),
      enabledInWorkspace: override?.enabled ?? true,
      replacedInWorkspace: replaced,
      sourceStatus: (replacementSkill?.sourceStatus ?? replacementSource?.sourceStatus ?? 'available') as GlobalSkillMeta['sourceStatus'],
      actualSource: replacementActive ? 'workspace' as const : (override?.enabled === false ? 'none' as const : 'global' as const),
      ...(replacementSkill?.workspaceSkillId ? { workspaceSkillId: replacementSkill.workspaceSkillId } : {}),
      ...(manifest.source ? {
        sourceSkillId: manifest.source.sourceSkillId,
        sourceSkillType: manifest.source.sourceSkillType,
        sourceVersion: manifest.source.sourceVersion,
        copiedAt: manifest.source.copiedAt,
      } : {}),
      ...(override?.replacementWorkspaceSkillSlug ? { replacementForSkillId: manifest.skillId } : {}),
    }
  })

  return result
}

export function getGlobalSkill(skillId: string): GlobalSkillManifest {
  assertSafeSkillSegment(skillId, 'global skillId')
  const found = allGlobalManifests().find((skill) => skill.skillId === skillId)
  if (!found) throw new Error(`全局 Skill 不存在: ${skillId}`)
  return found
}

/** 以全局 skillId 读取指定工作区的全局定义状态。 */
export function getGlobalSkillForWorkspace(skillId: string, workspaceSlug: string): GlobalSkillMeta {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  const skill = listGlobalSkills(workspaceSlug).find((item) => item.skillId === skillId)
  if (!skill) throw new Error(`全局 Skill 不存在: ${skillId}`)
  return skill
}

/** 复制全局定义为用户全局 Skill；builtin 与 user-global 均可作为源。 */
export function copyGlobalSkillToUserGlobalWithSource(skillId: string, slug?: string): GlobalSkillManifest {
  return copyGlobalSkillToUserGlobal(skillId, slug)
}

/** 创建用户全局 Skill；创建本身不自动绑定任何工作区，范围由详情页单独管理。 */
export function createUserGlobalSkill(slug: string, name: string, description: string, content: string, options: { importMarkdown?: boolean; fromWorkspaceDir?: string } = {}): GlobalSkillManifest {
  assertSafeSkillSegment(slug, 'global Skill slug')
  const normalizedSlug = slug.trim()
  const normalizedName = name.trim()
  assertSafeSkillSegment(normalizedSlug, 'global Skill slug')
  if (!normalizedSlug) throw new Error('全局 Skill slug 不能为空')
  if (!normalizedName) throw new Error('全局 Skill 名称不能为空')
  if (globalSkillSlugExists(normalizedSlug)) throw new Error(`全局 Skill slug 已存在: ${normalizedSlug}`)
  const skillId = randomUUID()
  const now = new Date().toISOString()
  const manifest: GlobalSkillManifest = {
    schemaVersion: 1,
    skillId,
    slug: normalizedSlug,
    type: 'user-global',
    version: '1.0.0',
    name: normalizedName,
    ...(description.trim() ? { description: description.trim() } : {}),
    createdAt: now,
    updatedAt: now,
  }
  const source = content.trim() || `# ${normalizedName}\n\n`
  const withFrontmatter = updateFrontmatterField(updateFrontmatterField(source, 'name', normalizedName), 'description', description.trim())
  const target = skillPath(skillId, 'user-global')
  const index = globalIndex()
  index.skills[skillId] = { skillId, slug: normalizedSlug, type: 'user-global', version: manifest.version }
  const temporarySource = `${target}.${randomUUID()}.source`
  mkdirSync(temporarySource, { recursive: true })
  copyDirectoryAtomic(temporarySource, target, (staged) => {
    writeFileSync(join(staged, 'SKILL.md'), updateFrontmatterVersion(withFrontmatter, manifest.version), 'utf-8')
    const sourceCard = options.fromWorkspaceDir ? join(options.fromWorkspaceDir, SKILL_MANIFEST_FILENAME) : undefined
    if (sourceCard && lstatSync(sourceCard, { throwIfNoEntry: false })?.isFile()) {
      copyFileSync(sourceCard, join(staged, SKILL_MANIFEST_FILENAME))
    } else if (!options.importMarkdown) {
      ensureSkillCard(staged)
    }
    writeJsonFileAtomic(join(staged, LEDGER_FILENAME), manifest)
  }, () => saveGlobalIndex(index))
  rmSync(temporarySource, { recursive: true, force: true })
  return manifest
}

/** 编辑用户全局 Skill 的显式入口；scope 未明确时由调用方无法绕过作用域提示。 */
export function editGlobalSkill(
  skillId: string,
  workspaceSlug: string | undefined,
  scope: 'global' | 'workspace',
  content: string,
): GlobalSkillManifest | WorkspaceSkillCopyResult {
  const skill = getGlobalSkill(skillId)
  if (scope === 'global') return saveGlobalSkillContent(skillId, content)

  // 先创建临时副本并写入最终内容，再一次性提交目录和 override，避免留下半成品。
  const targetSlug = skill.slug
  if (!workspaceSlug) throw new Error('workspaceSlug 不能为空')
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  assertSafeSkillSegment(targetSlug, 'workspace Skill slug')
  const requestedTarget = safeSkillPath(workspaceSkillsRoot(workspaceSlug), targetSlug, 'workspace Skill slug')
  const existingTarget = findWorkspaceSkillPath(workspaceSkillsRoot(workspaceSlug), targetSlug)
  const existingInactive = findWorkspaceSkillPath(workspaceInactiveRoot(workspaceSlug), targetSlug)
  const target = existingTarget ?? requestedTarget
  const existingSource = existingTarget ? readSource(existingTarget)
    : existingInactive ? readSource(existingInactive)
      : undefined
  const overrides = readWorkspaceSkillOverrides(workspaceSlug)
  const previousOverride = overrides.globalSkills[skillId]
  const copiedAt = new Date().toISOString()

  // “复制到工作区”完成后，详情编辑器会再次提交同一 scope；允许只更新刚创建的同源 active 副本。
  if (existingTarget && existingSource?.sourceSkillId === skillId) {
    const temporaryFile = join(target, `SKILL.md.${randomUUID()}.tmp`)
    const originalFile = join(target, 'SKILL.md')
    const backupFile = join(target, `SKILL.md.${randomUUID()}.old`)
    try {
      writeFileSync(temporaryFile, content, 'utf-8')
      renameSync(originalFile, backupFile)
      try { renameSync(temporaryFile, originalFile) } catch (error) { renameSync(backupFile, originalFile); throw error }
      const workspaceSkillId = ensureWorkspaceSkillId(target, existingSource)
      const override = overrides.globalSkills[skillId] ?? {
        enabled: false,
        replacementWorkspaceSkillSlug: targetSlug,
        replacementWorkspaceSkillId: workspaceSkillId,
        disabledReason: 'replaced-by-workspace-copy' as const,
        updatedAt: copiedAt,
      }
      overrides.globalSkills[skillId] = { ...override, enabled: false, replacementWorkspaceSkillSlug: targetSlug, replacementWorkspaceSkillId: workspaceSkillId }
      try {
        writeWorkspaceSkillOverrides(workspaceSlug, overrides)
      } catch (error) {
        rmSync(originalFile, { force: true })
        renameSync(backupFile, originalFile)
        throw error
      }
      rmSync(backupFile, { force: true })
      return {
        skill: { ...skill, enabledInWorkspace: false, replacedInWorkspace: true, sourceStatus: 'available', actualSource: 'workspace' },
        workspaceSlug,
        workspaceSkillSlug: targetSlug,
        workspaceSkillId,
        override: overrides.globalSkills[skillId]!,
      }
    } catch (error) {
      if (existsSync(temporaryFile)) rmSync(temporaryFile, { force: true })
      if (existsSync(backupFile) && !existsSync(originalFile)) renameSync(backupFile, originalFile)
      throw error
    }
  }
  if (existingTarget || existingInactive) throw new Error(`当前工作区已存在同名 Skill: ${targetSlug}`)
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(temporary), { recursive: true })
    copySkillDirectorySafely(sourcePath(skill), temporary, { exclude: LEDGER_FILENAMES })
    writeFileSync(join(temporary, 'SKILL.md'), content, 'utf-8')
    const workspaceSkillId = randomUUID()
    writeSource(temporary, {
      workspaceSkillId,
      sourceSkillId: skill.skillId,
      sourceSkillType: skill.type,
      sourceVersion: skill.version,
      copiedAt,
      scope: 'workspace',
      replacementForSkillId: skill.skillId,
      overrideReason: 'replaced-by-workspace-copy',
    })
    renameSync(temporary, target)
    overrides.globalSkills[skillId] = {
      enabled: false,
      replacementWorkspaceSkillSlug: targetSlug,
      replacementWorkspaceSkillId: workspaceSkillId,
      disabledReason: 'replaced-by-workspace-copy',
      updatedAt: copiedAt,
    }
    writeWorkspaceSkillOverrides(workspaceSlug, overrides)
    return {
      skill: { ...skill, enabledInWorkspace: false, replacedInWorkspace: true, sourceStatus: 'available', actualSource: 'workspace' },
      workspaceSlug,
      workspaceSkillSlug: targetSlug,
      workspaceSkillId,
      override: overrides.globalSkills[skillId]!,
    }
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    if (previousOverride) overrides.globalSkills[skillId] = previousOverride
    else delete overrides.globalSkills[skillId]
    try { writeWorkspaceSkillOverrides(workspaceSlug, overrides) } catch { /* 保留原始错误 */ }
    throw error
  }
}

function bumpPatchVersion(version: string): string {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!match) return version
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}

function updateFrontmatterField(content: string, field: string, value: string): string {
  const match = content.match(/^(---\s*\n)([\s\S]*?)(\n---)/)
  if (!match) return `---\n${field}: ${value}\n---\n\n${content}`
  const body = match[2]!
  const escapedValue = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const replacement = `${field}: "${escapedValue}"`
  const updated = new RegExp(`^${field}\\s*:.*$`, 'm').test(body)
    ? body.replace(new RegExp(`^${field}\\s*:.*$`, 'm'), replacement)
    : `${body}\n${replacement}`
  return `${match[1]}${updated}${match[3]}${content.slice(match[0].length)}`
}

function updateFrontmatterVersion(content: string, version: string): string {
  const match = content.match(/^(---\s*\n)([\s\S]*?)(\n---)/)
  if (!match) return `---\nversion: ${version}\n---\n\n${content}`
  const body = match[2]!
  const updated = /^version\s*:/m.test(body)
    ? body.replace(/^version\s*:.*/m, `version: ${version}`)
    : `${body}\nversion: ${version}`
  return `${match[1]}${updated}${match[3]}${content.slice(match[0].length)}`
}

interface WorkspaceSkillDirectory {
  path: string
  slug: string
  active: boolean
  source: WorkspaceSkillSource
}

/** 按不可变 workspaceSkillId 定位副本；绝不以 slug 猜测目标。 */
function findWorkspaceSkillDirectory(workspaceSlug: string, workspaceSkillId: string): WorkspaceSkillDirectory {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  assertSafeSkillSegment(workspaceSkillId, 'workspaceSkillId')
  for (const [root, active] of [[workspaceSkillsRoot(workspaceSlug), true], [workspaceInactiveRoot(workspaceSlug), false]] as const) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      assertSafeSkillSegment(entry.name, 'workspace Skill slug')
      const path = safeSkillPath(root, entry.name, 'workspace Skill slug')
      const source = readSource(path)
      if (source?.workspaceSkillId === workspaceSkillId && existsSync(join(path, 'SKILL.md'))) {
        return { path, slug: entry.name, active, source }
      }
    }
  }
  throw new Error(`工作区 Skill 副本不存在: ${workspaceSkillId}`)
}

/** 给详情 UI 读取工作区副本正文；目标仅由稳定 ID 决定。 */
export function readWorkspaceSkillCopyContent(workspaceSlug: string, workspaceSkillId: string): string {
  const copy = findWorkspaceSkillDirectory(workspaceSlug, workspaceSkillId)
  return readFileSync(join(copy.path, 'SKILL.md'), 'utf-8')
}

/**
 * 原子更新已存在的工作区副本正文，不会回写或重建全局来源。
 * 副本目录改名后仍由 workspaceSkillId 精确命中。
 */
export function saveWorkspaceSkillCopyContent(workspaceSlug: string, workspaceSkillId: string, content: string): void {
  const copy = findWorkspaceSkillDirectory(workspaceSlug, workspaceSkillId)
  const target = join(copy.path, 'SKILL.md')
  const temporary = `${target}.${randomUUID()}.tmp`
  writeFileSync(temporary, content, 'utf-8')
  renameSync(temporary, target)
  invalidateWorkspaceSkillCaches(workspaceSlug)
}

/** 当前工作区的全局 Skill 覆盖清单，仅返回可序列化的快照。 */
export function getWorkspaceGlobalSkillOverrides(workspaceSlug: string): WorkspaceSkillOverridesFile {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  return readWorkspaceSkillOverrides(workspaceSlug)
}

export function readGlobalSkillContent(skillId: string): string {
  const skill = getGlobalSkill(skillId)
  return readFileSync(join(sourcePath(skill), 'SKILL.md'), 'utf-8')
}

function assertEditable(skill: GlobalSkillManifest): void {
  if (skill.type === 'builtin-meta') throw new Error('内置元 Skill 只读，不允许修改或删除')
}

export function resolveUserGlobalSkillCardDir(skillId: string): string {
  const skill = getGlobalSkill(skillId)
  assertEditable(skill)
  return sourcePath(skill)
}

export function readGlobalSkillCard(skillId: string): WorkspaceSkillCardState {
  const skill = getGlobalSkill(skillId)
  return { ...readSkillManifest(sourcePath(skill)), doctor: [] }
}

export function writeGlobalSkillCard(skillId: string, patch: SkillManifestPatch): WorkspaceSkillCardState {
  writeSkillManifest(resolveUserGlobalSkillCardDir(skillId), patch)
  return readGlobalSkillCard(skillId)
}

export function saveGlobalSkillContent(skillId: string, content: string): GlobalSkillManifest {
  const skill = getGlobalSkill(skillId)
  assertEditable(skill)
  const dir = sourcePath(skill)
  const nextVersion = bumpPatchVersion(skill.version)
  const parsed = parseMeta(content, skill.slug)
  if (globalSkillSlugExists(parsed.slug, skillId)) throw new Error(`全局 Skill slug 已存在: ${parsed.slug}`)
  const updated: GlobalSkillManifest = {
    ...skill,
    ...parsed,
    version: nextVersion,
    updatedAt: new Date().toISOString(),
  }
  const nextIndex = globalIndex()
  nextIndex.skills[skillId] = { skillId, slug: updated.slug, type: updated.type, version: updated.version }
  copyDirectoryAtomic(dir, dir, (staged) => {
    writeFileSync(join(staged, 'SKILL.md'), updateFrontmatterVersion(content, nextVersion), 'utf-8')
    writeJsonFileAtomic(join(staged, LEDGER_FILENAME), updated)
  }, () => {
    // 索引提交失败时 replaceStagedDirectory 会把旧目录恢复回来。
    saveGlobalIndex(nextIndex)
  })
  return updated
}

/**
 * 返回每个工作区对指定全局 Skill 的实际影响。副本是独立实体：只要全局源并未参与
 * 当前运行时投影，就会作为非阻塞的 replaced-by-workspace-copy 展示，而不是删除墓碑。
 */
export function getGlobalSkillDeleteBlockers(skillId: string): GlobalSkillDeleteBlockers {
  const skill = getGlobalSkill(skillId)
  const references: GlobalSkillWorkspaceReference[] = []
  for (const workspace of listKnownWorkspaces()) {
    const overrides = readWorkspaceSkillOverrides(workspace.slug)
    const override = overrides.globalSkills[skillId]
    const local = scanWorkspaceSkills(workspace.slug)
    const replacement = override?.replacementWorkspaceSkillId
      ? local.find((item) => item.workspaceSkillId === override.replacementWorkspaceSkillId)
      : override?.replacementWorkspaceSkillSlug
        ? local.find((item) => item.sourceSkillId === skillId)
        : undefined
    const localConflict = local.find((item) => skillSlugsEqual(item.slug, skill.slug))
    if (replacement) {
      references.push({
        workspaceSlug: workspace.slug, workspaceName: workspace.name,
        status: 'replaced-by-workspace-copy', actualSource: 'workspace',
        reason: 'workspace-copy-replacement', blocksDeletion: false,
        ...(replacement.workspaceSkillId ? { workspaceSkillId: replacement.workspaceSkillId } : {}),
      })
    } else if (override?.enabled === false) {
      references.push({ workspaceSlug: workspace.slug, workspaceName: workspace.name, status: 'disabled', actualSource: 'none', reason: 'disabled-in-workspace', blocksDeletion: false })
    } else if (localConflict) {
      references.push({
        workspaceSlug: workspace.slug, workspaceName: workspace.name,
        status: 'workspace-only', actualSource: 'workspace', reason: 'workspace-local-skill', blocksDeletion: false,
        ...(localConflict.workspaceSkillId ? { workspaceSkillId: localConflict.workspaceSkillId } : {}),
      })
    } else {
      references.push({ workspaceSlug: workspace.slug, workspaceName: workspace.name, status: 'enabled', actualSource: 'global', reason: 'active-global-skill', blocksDeletion: true })
    }
  }
  return { skillId, skillType: skill.type, references }
}

/**
 * 删除前在 Manager 内重新计算引用，不能依赖 UI 曾经展示过的检查结果。
 * 删除只移除用户全局定义及索引；独立工作区副本和 override 均不写入“来源已删除”墓碑。
 */
export function deleteUserGlobalSkill(skillId: string, confirmationToken?: string): void {
  const skill = getGlobalSkill(skillId)
  assertEditable(skill)
  const blockers = getGlobalSkillDeleteBlockers(skillId).references.filter((reference) => reference.blocksDeletion)
  if (blockers.length > 0) {
    throw new Error(`仍有 ${blockers.length} 个工作区正在使用该全局 Skill：${blockers.map((item) => item.workspaceName).join('、')}。请先逐工作区停用或切换为副本。`)
  }
  if (confirmationToken !== `delete:${skillId}`) throw new Error('删除全局 Skill 需要二次确认；删除全局定义不可撤销。')

  const source = sourcePath(skill)
  const backup = `${source}.${randomUUID()}.deleting`
  const indexBefore = globalIndex()
  const indexAfter = { ...indexBefore, skills: { ...indexBefore.skills } }
  const workspaces = listKnownWorkspaces()
  const workspaceBefore = new Map<string, string | null>()
  for (const workspace of workspaces) {
    const path = overridesPath(workspace.slug)
    workspaceBefore.set(workspace.slug, existsSync(path) ? readFileSync(path, 'utf-8') : null)
  }
  delete indexAfter.skills[skillId]
  renameSync(source, backup)
  invalidateManifestCacheForPath(source)
  try {
    saveGlobalIndex(indexAfter)
    // 副本本身保留，但已不存在全局源时任何 override 都是失效管理记录；删除它而不是写墓碑。
    for (const workspace of workspaces) {
      const overrides = readWorkspaceSkillOverrides(workspace.slug)
      if (!(skillId in overrides.globalSkills)) continue
      delete overrides.globalSkills[skillId]
      writeWorkspaceSkillOverrides(workspace.slug, overrides)
    }
    rmSync(backup, { recursive: true, force: true })
  } catch (error) {
    if (!existsSync(source) && existsSync(backup)) renameSync(backup, source)
    try { saveGlobalIndex(indexBefore) } catch { /* 保留原始错误 */ }
    for (const [workspaceSlug, raw] of workspaceBefore) {
      const path = overridesPath(workspaceSlug)
      try {
        if (raw === null) { if (existsSync(path)) unlinkSync(path) }
        else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, raw, 'utf-8') }
      } catch { /* 保留原始错误 */ }
    }
    throw error
  }
}

export function seedBuiltinGlobalSkills(sourceRoot: string): void {
  if (!existsSync(sourceRoot)) return
  const index = globalIndex()
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    assertSafeSkillSegment(entry.name, 'builtin Skill slug')
    if (!existsSync(join(sourceRoot, entry.name, 'SKILL.md'))) continue
    const skillId = `builtin-${entry.name}`
    const source = join(sourceRoot, entry.name)
    const target = skillPath(skillId, 'builtin-meta')
    const existing = readManifest(skillId, 'builtin-meta')
    if (!existing || parseSkillVersion(source) !== existing.version) {
      const manifest = { ...readSkillManifestFromDir(source, skillId, 'builtin-meta'), slug: entry.name }
      copyDirectoryAtomic(source, target, (staged) => writeJsonFileAtomic(join(staged, LEDGER_FILENAME), manifest), () => {
        index.skills[skillId] = { skillId, slug: manifest.slug, type: manifest.type, version: manifest.version }
        saveGlobalIndex(index)
      })
    } else {
      // 即使 index.json 被删除或损坏，重新 seed 也必须恢复稳定 builtin 索引条目。
      index.skills[skillId] = { skillId, slug: existing.slug, type: existing.type, version: existing.version }
      saveGlobalIndex(index)
    }
  }
}

export function copyGlobalSkillToUserGlobal(skillId: string, slug = `${getGlobalSkill(skillId).slug}-copy`): GlobalSkillManifest {
  const source = getGlobalSkill(skillId)
  assertSafeSkillSegment(slug, 'global Skill slug')
  const normalizedSlug = slug.trim()
  assertSafeSkillSegment(normalizedSlug, 'global Skill slug')
  if (!normalizedSlug) throw new Error('全局 Skill slug 不能为空')
  if (globalSkillSlugExists(normalizedSlug)) throw new Error(`全局 Skill slug 已存在: ${normalizedSlug}`)
  const newId = randomUUID()
  const target = skillPath(newId, 'user-global')
  try {
    const copiedAt = new Date().toISOString()
    // manifest 的 slug 是运行时和 UI 的统一标识；复制目录中的旧 frontmatter
    // 可能仍然使用源 Skill 名称，必须同步为新用户全局 slug。
    const sourceContent = readFileSync(join(sourcePath(source), 'SKILL.md'), 'utf-8')
    const normalizedContent = updateFrontmatterField(sourceContent, 'name', normalizedSlug)
    const copiedMeta = parseMeta(normalizedContent, normalizedSlug)
    const manifest: GlobalSkillManifest = {
      ...readSkillManifestFromDir(sourcePath(source), newId, 'user-global'),
      ...copiedMeta,
      slug: normalizedSlug,
      createdAt: copiedAt,
      updatedAt: copiedAt,
      source: { sourceSkillId: source.skillId, sourceSkillType: source.type, sourceVersion: source.version, copiedAt },
    }
    const index = globalIndex()
    index.skills[newId] = { skillId: newId, slug: normalizedSlug, type: 'user-global', version: manifest.version }
    copyDirectoryAtomic(sourcePath(source), target, (staged) => {
      writeFileSync(join(staged, 'SKILL.md'), normalizedContent, 'utf-8')
      writeJsonFileAtomic(join(staged, LEDGER_FILENAME), manifest)
    }, () => saveGlobalIndex(index))
    return manifest
  } catch (error) {
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    throw error
  }
}

function readSource(dir: string): WorkspaceSkillSource | undefined {
  const path = join(dir, '.source.json')
  if (!existsSync(path)) return undefined
  try { return JSON.parse(readFileSync(path, 'utf-8')) as WorkspaceSkillSource } catch { return undefined }
}
function writeSource(dir: string, source: WorkspaceSkillSource): void {
  writeJsonFileAtomic(join(dir, '.source.json'), source)
}

function ensureWorkspaceSkillId(dir: string, source?: WorkspaceSkillSource): string {
  const existing = source?.workspaceSkillId
  if (existing) return existing
  const workspaceSkillId = randomUUID()
  writeSource(dir, { ...(source ?? { scope: 'workspace' as const }), workspaceSkillId })
  return workspaceSkillId
}
function readWorkspaceSkillOverrides(workspaceSlug: string): WorkspaceSkillOverridesFile {
  const value = readJsonFileSafe<WorkspaceSkillOverridesFile>(overridesPath(workspaceSlug)) ?? { schemaVersion: 1, globalSkills: {} }
  let changed = false
  // 兼容验收前仅保存 slug 的 override：仅当副本 .source.json 明确声明同一来源时回填，绝不按同名猜测。
  for (const [sourceSkillId, override] of Object.entries(value.globalSkills)) {
    const replacement = override.replacementWorkspaceSkillId || override.replacementWorkspaceSkillSlug
    if (!replacement) continue
    let replacementFound = false
    for (const root of [workspaceSkillsRoot(workspaceSlug), workspaceInactiveRoot(workspaceSlug)]) {
      if (override.replacementWorkspaceSkillId) {
        const entries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          const dir = safeSkillPath(root, entry.name, 'replacement workspace Skill slug')
          const source = existsSync(dir) ? readSource(dir) : undefined
          if (source?.workspaceSkillId === override.replacementWorkspaceSkillId && source.sourceSkillId === sourceSkillId) {
            replacementFound = true
            break
          }
        }
      } else if (override.replacementWorkspaceSkillSlug) {
        const dir = findWorkspaceSkillPath(root, override.replacementWorkspaceSkillSlug)
        const source = dir ? readSource(dir) : undefined
        if (source?.sourceSkillId === sourceSkillId) {
          const workspaceSkillId = source.workspaceSkillId ?? ensureWorkspaceSkillId(dir!, source)
          value.globalSkills[sourceSkillId] = { ...override, replacementWorkspaceSkillId: workspaceSkillId }
          changed = true
          replacementFound = true
        }
      }
      if (replacementFound) break
    }
    if (!replacementFound) {
      // 副本已被用户删除：replacement override 不能继续把全局源锁死。
      // 自动恢复全局 Skill，使“删除副本”具备符合直觉的恢复语义；历史损坏
      // override 也会在下一次读取时自愈，而不是永久要求用户点击隐藏的恢复按钮。
      value.globalSkills[sourceSkillId] = { enabled: true, updatedAt: new Date().toISOString() }
      changed = true
    }
  }
  if (changed) writeWorkspaceSkillOverrides(workspaceSlug, value)
  return value
}
function writeWorkspaceSkillOverrides(workspaceSlug: string, value: WorkspaceSkillOverridesFile): void {
  mkdirSync(dirname(overridesPath(workspaceSlug)), { recursive: true })
  writeJsonFileAtomic(overridesPath(workspaceSlug), value)
}
/** 把用户全局与各工作区 Skill 的旧路由侧车迁入 SKILL.json；内置库只读，不在此处理。迁不了的原样保留，路由仍兼容读取。 */
function migrateRoutingSidecars(): void {
  const roots: string[] = [userRoot()]
  for (const slug of listWorkspaceSlugs()) {
    try {
      roots.push(workspaceSkillsRoot(slug), workspaceInactiveRoot(slug))
    } catch (error) {
      // 工作区在枚举与使用之间失效（项目卷被拔/目录被删）：跳过该工作区，
      // 不能让它把整轮 Skill 初始化带崩——那会让所有工作区的首个 run 都失败。
      console.warn(`[全局 Skill] 跳过不可用的工作区 Skill 目录 (${slug}):`, error instanceof Error ? error.message : error)
    }
  }
  for (const root of roots) {
    let entries: import('node:fs').Dirent[]
    try {
      if (!existsSync(root)) continue
      entries = readdirSync(root, { withFileTypes: true })
    } catch (error) {
      console.warn(`[全局 Skill] 无法读取 Skill 目录，跳过: ${root}`, error instanceof Error ? error.message : error)
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const result = migrateRoutingSidecar(join(root, entry.name))
      if (result === 'migrated') console.log(`[全局 Skill] 路由侧车已迁入 SKILL.json: ${join(root, entry.name)}`)
      else if (result === 'kept') console.warn(`[全局 Skill] 路由侧车未迁移（内容无效或清单损坏），继续兼容读取: ${join(root, entry.name)}`)
    }
  }
}

/**
 * 项目根已不可用（卷被拔/目录被移走）的 project 工作区 slug。
 *
 * project 工作区在中央 `agent-workspaces/<slug>` 仍有会话运行时目录，所以它**也会出现在
 * 目录枚举里**；判定必须按索引，不能只看目录是否存在，否则「离线项目」会被当成 managed
 * 工作区去解析 `<rootPath>/.profer`，直接抛 WorkspaceRootMissingError。
 */
function unavailableProjectWorkspaceSlugs(): Set<string> {
  const slugs = new Set<string>()
  const index = readJsonFileSafe<{ workspaces?: Array<{ slug?: string; storageMode?: string; rootPath?: string }> }>(getAgentWorkspacesIndexPath())
  for (const workspace of index?.workspaces ?? []) {
    if (!workspace || typeof workspace.slug !== 'string' || workspace.slug.length === 0) continue
    if (workspace.storageMode !== 'project') continue
    const rootPath = workspace.rootPath
    if (typeof rootPath === 'string' && rootPath.length > 0 && existsSync(rootPath)) continue
    slugs.add(workspace.slug)
  }
  return slugs
}

/**
 * 索引登记的工作区 slug（只读、容错）。
 *
 * project 工作区的配置目录在项目内的 `.profer/`，不在 `agent-workspaces/` 下；
 * 只扫目录会让它们从全局技能引用/删除阻断与旧路由侧车迁移里消失（审计 §7.3）。
 */
function readIndexWorkspaceSlugs(unavailableProjects: Set<string>): string[] {
  const slugs: string[] = []
  const index = readJsonFileSafe<{ workspaces?: Array<{ slug?: string; isDeleted?: boolean; storageMode?: string; rootPath?: string }> }>(getAgentWorkspacesIndexPath())
  // 项目目录已被移走/删除（rootPath 失效）：没有任何可枚举的技能，
  // 跳过而不是让后续工作区路径解析抛 WorkspaceRootMissingError。
  for (const workspace of index?.workspaces ?? []) {
    if (!workspace || typeof workspace.slug !== 'string' || workspace.slug.length === 0) continue
    if (workspace.isDeleted) continue
    if (unavailableProjects.has(workspace.slug)) continue
    try {
      // slug 会直接拼进目录：损坏索引项跳过，而不是让整个枚举抛错。
      assertSafeSkillSegment(workspace.slug, 'workspaceSlug')
    } catch {
      continue
    }
    slugs.push(workspace.slug)
  }
  return slugs
}

/**
 * 工作区 slug 枚举 = managed 目录 ∪ 索引登记（去重排序）。
 *
 * 目录枚举只覆盖 managed 工作区，project 工作区只能从索引拿到；两者取并集后
 * 全局技能的影响面统计才能覆盖全部工作区。测试注入根目录（`rootsOverride`）时
 * 不读真实索引，避免串到用户数据。
 */
function listWorkspaceSlugs(): string[] {
  const slugs = new Set<string>()
  const root = rootsOverride?.workspacesRoot ?? getAgentWorkspacesDir()
  // 离线 project 工作区在中央目录下仍有 runtimeDir，目录枚举会把它们当 managed 工作区收进来；
  // 必须在并集前剔除，否则 workspaceSkillsRoot()/overridesPath() 会为它们解析项目内 `.profer`
  // 并抛 WorkspaceRootMissingError —— 一个被拔掉的外接项目会让**所有**工作区的首个 Agent run 失败。
  const unavailableProjects = rootsOverride ? new Set<string>() : unavailableProjectWorkspaceSlugs()
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      if (unavailableProjects.has(entry.name)) continue
      slugs.add(entry.name)
    }
  }
  if (!rootsOverride) {
    for (const slug of readIndexWorkspaceSlugs(unavailableProjects)) slugs.add(slug)
  }
  return [...slugs].sort((left, right) => left.localeCompare(right))
}

/** 测试用：验证「索引 ∪ 目录」的工作区枚举（含 project 工作区）。 */
export function __listWorkspaceSlugsForTest(): string[] {
  return listWorkspaceSlugs()
}

/** 既包含已有目录，也包含尚未落盘但已登记的工作区，避免漏掉默认启用的全局引用。 */
function listKnownWorkspaces(): Array<{ slug: string; name: string }> {
  const workspaces = new Map(listWorkspaceSlugs().map((slug) => [slug, { slug, name: slug }]))
  if (!rootsOverride) {
    const index = readJsonFileSafe<{ workspaces?: Array<{ slug?: string; name?: string; isDeleted?: boolean }> }>(getAgentWorkspacesIndexPath())
    // 离线 project 工作区没有可读的 Skill，也没法被引用：把它纳入「删除阻断检查」只会对
    // 一个不存在的路径调用 getAgentWorkspacePath()，让整个检查报错。与 listWorkspaceSlugs 同口径。
    const unavailableProjects = unavailableProjectWorkspaceSlugs()
    for (const workspace of index?.workspaces ?? []) {
      if (!workspace.slug || workspace.isDeleted) continue
      if (unavailableProjects.has(workspace.slug)) continue
      try {
        assertSafeSkillSegment(workspace.slug, 'workspaceSlug')
        workspaces.set(workspace.slug, { slug: workspace.slug, name: workspace.name?.trim() || workspace.slug })
      } catch { /* 忽略损坏索引项，不能让删除检查扫描到不安全路径 */ }
    }
  }
  return [...workspaces.values()].sort((left, right) => left.slug.localeCompare(right.slug))
}

export function copyGlobalSkillToWorkspace(skillId: string, workspaceSlug: string): WorkspaceSkillCopyResult {
  const source = getGlobalSkill(skillId)
  const targetSlug = source.slug
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  assertSafeSkillSegment(targetSlug, 'workspace Skill slug')
  const activeRoot = workspaceSkillsRoot(workspaceSlug)
  const inactiveRoot = workspaceInactiveRoot(workspaceSlug)
  if (findWorkspaceSkillPath(activeRoot, targetSlug) || findWorkspaceSkillPath(inactiveRoot, targetSlug)) {
    throw new Error(`当前工作区已存在同名 Skill: ${targetSlug}`)
  }
  const target = safeSkillPath(activeRoot, targetSlug, 'workspace Skill slug')
  const copiedAt = new Date().toISOString()
  const workspaceSkillId = randomUUID()
  const override: WorkspaceGlobalSkillOverride = {
    enabled: true,
    replacementWorkspaceSkillSlug: targetSlug,
    replacementWorkspaceSkillId: workspaceSkillId,
    disabledReason: 'replaced-by-workspace-copy',
    updatedAt: copiedAt,
  }
  const overrides = readWorkspaceSkillOverrides(workspaceSlug)
  const previousOverride = overrides.globalSkills[source.skillId]
  try {
    copyDirectoryAtomic(sourcePath(source), target, (staged) => {
      // 库账本只属于全局库，带到工作区副本里只会变成没人读、还带着全局 skillId 的旧数据。
      for (const name of LEDGER_FILENAMES) rmSync(join(staged, name), { force: true })
    })
    writeSource(target, { workspaceSkillId, sourceSkillId: source.skillId, sourceSkillType: source.type, sourceVersion: source.version, copiedAt, scope: 'workspace', replacementForSkillId: source.skillId, overrideReason: 'replaced-by-workspace-copy' })
    // 源在本工作区被替换而禁用；副本本身位于 active skills/，会被解析器唯一加载。
    overrides.globalSkills[source.skillId] = { ...override, enabled: false }
    writeWorkspaceSkillOverrides(workspaceSlug, overrides)
  } catch (error) {
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    if (previousOverride) overrides.globalSkills[source.skillId] = previousOverride
    else delete overrides.globalSkills[source.skillId]
    try { writeWorkspaceSkillOverrides(workspaceSlug, overrides) } catch { /* 保留原始错误 */ }
    invalidateWorkspaceSkillCaches(workspaceSlug)
    throw error
  }
  invalidateWorkspaceSkillCaches(workspaceSlug)
  return { skill: { ...source, enabledInWorkspace: false, replacedInWorkspace: true, sourceStatus: 'available', actualSource: 'workspace' }, workspaceSlug, workspaceSkillSlug: targetSlug, workspaceSkillId, override: overrides.globalSkills[source.skillId]! }
}

export function setGlobalSkillEnabled(workspaceSlug: string, skillId: string, enabled: boolean): void {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  const skill = getGlobalSkill(skillId)
  const overrides = readWorkspaceSkillOverrides(workspaceSlug)
  const current = overrides.globalSkills[skillId]
  // 启用全局 Skill 本身就是“恢复全局来源”的幂等操作；工作区副本保留在磁盘
  // 作为独立副本，但不应阻止用户通过统一状态开关恢复全局版本。
  overrides.globalSkills[skillId] = enabled
    ? { enabled: true, updatedAt: new Date().toISOString() }
    : {
        ...(current ?? {}),
        enabled: false,
        disabledReason: 'user-disabled',
        sourceStatus: 'available',
        updatedAt: new Date().toISOString(),
      }
  writeWorkspaceSkillOverrides(workspaceSlug, overrides)
  void skill
}

export function restoreGlobalSkill(workspaceSlug: string, skillId: string): void {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  const overrides = readWorkspaceSkillOverrides(workspaceSlug)
  const current = overrides.globalSkills[skillId]
  if (!current) return
  getGlobalSkill(skillId)
  overrides.globalSkills[skillId] = {
    enabled: true,
    updatedAt: new Date().toISOString(),
  }
  writeWorkspaceSkillOverrides(workspaceSlug, overrides)
}

/**
 * 迁移前备份完整工作区 Skill 目录、来源元数据和 override；正文即使未来修复失败也可恢复。
 * 状态文件中的 completedWorkspaces 使启动中断后可从失败的工作区继续。
 */
function backupWorkspaceMigrationMetadata(workspaceSlug: string, migrationStartedAt: string): void {
  const backupDir = join(workspaceRoot(workspaceSlug), '.migration-backup')
  const backupPath = join(backupDir, `skill-system-${migrationStartedAt.replace(/[:.]/g, '-')}.json`)
  if (existsSync(backupPath)) return
  const sources: Record<string, unknown> = {}
  for (const root of [workspaceSkillsRoot(workspaceSlug), workspaceInactiveRoot(workspaceSlug)]) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const skillDir = join(root, entry.name)
      if (!existsSync(join(skillDir, 'SKILL.md'))) continue
      const sourceFile = join(skillDir, '.source.json')
      if (existsSync(sourceFile)) {
        try { sources[relative(workspaceRoot(workspaceSlug), sourceFile)] = JSON.parse(readFileSync(sourceFile, 'utf-8')) } catch { sources[relative(workspaceRoot(workspaceSlug), sourceFile)] = 'unreadable' }
      }
      // 旧版本 Skill 通常没有 .source.json，备份必须仍然包含完整正文和资源。
      const contentBackup = join(backupDir, 'skills', relative(workspaceRoot(workspaceSlug), skillDir))
      // 历史正文是 repair migration 的不可变证据。已有目录即使来自更早批次也不能
      // 再被当前副本覆盖，否则下一次重入会把残留副本伪装成新的 clean candidate。
      if (!existsSync(contentBackup)) {
        mkdirSync(dirname(contentBackup), { recursive: true })
        cpSync(skillDir, contentBackup, { recursive: true, dereference: false, errorOnExist: false })
      }
    }
  }
  mkdirSync(backupDir, { recursive: true })
  writeJsonFileAtomic(backupPath, {
    schemaVersion: 2,
    migrationStartedAt,
    skillOverrides: readJsonFileSafe<unknown>(overridesPath(workspaceSlug)) ?? null,
    sources,
  })
}

/** B1/B2 的干净旧副本已验证并备份后退出运行时目录；备份目录保留可人工恢复。 */
function retireCleanLegacySkillCopy(workspaceSlug: string, dir: string, slug: string, active: boolean): void {
  const target = join(workspaceRoot(workspaceSlug), '.migration-backup', 'retired-skills', active ? 'active' : 'inactive', slug)
  if (existsSync(target)) {
    // 上次切换成功但状态写入中断时，允许安全重入；若正文已被改动则保留并让本轮失败。
    if (skillDirectoryHashIgnoringVersion(dir) !== skillDirectoryHashIgnoringVersion(target)) {
      throw new Error(`历史 Skill 退休目标已存在且正文不一致: ${slug}`)
    }
    rmSync(dir, { recursive: true, force: true })
    return
  }
  mkdirSync(dirname(target), { recursive: true })
  renameSync(dir, target)
}

function uniqueLegacyUserGlobalSlug(base: string): string {
  const used = new Set(allGlobalManifests().map((skill) => canonicalSkillSegmentKey(skill.slug)))
  let slug = `${base}-legacy`
  let suffix = 2
  while (used.has(canonicalSkillSegmentKey(slug))) slug = `${base}-legacy-${suffix++}`
  return slug
}

/** 判断旧 master 是否已经作为未修改副本同步到任一工作区。 */
function hasMatchingLegacyWorkspaceCopy(slug: string, legacyDir: string): boolean {
  const normalizedSlug = normalizeDefaultSkillSlug(slug)
  for (const workspaceSlug of listWorkspaceSlugs()) {
    for (const root of [workspaceSkillsRoot(workspaceSlug), workspaceInactiveRoot(workspaceSlug)]) {
      const candidates = [...new Set([slug, normalizedSlug])]
        .map((candidateSlug) => join(root, candidateSlug))
        .filter((candidatePath) => existsSync(join(candidatePath, 'SKILL.md')))
      if (candidates.some((candidatePath) => skillDirectoryHashIgnoringVersion(candidatePath) === skillDirectoryHashIgnoringVersion(legacyDir))) return true
    }
  }
  return false
}

/** 将旧 default-skills 中被手动修改且没有对应干净工作区副本的 master 保存为独立 user-global，绝不覆盖 builtin。 */
function migrateModifiedLegacyMasters(state: SkillSystemMigrationState): { migrated: number; failed: string[] } {
  const legacyRoot = legacyDefaultSkillsRoot()
  if (!existsSync(legacyRoot)) return { migrated: 0, failed: [] }
  let migrated = 0
  const failed: string[] = []
  for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || state.migratedLegacyMasters.includes(entry.name)) continue
    const legacyDir = join(legacyRoot, entry.name)
    if (!existsSync(join(legacyDir, 'SKILL.md'))) continue
    // 工作区中存在与旧 master 完全一致的副本时，它是 B1/B2 证据，不能被误提升为 user-global。
    if (hasMatchingLegacyWorkspaceCopy(entry.name, legacyDir)) {
      state.migratedLegacyMasters.push(entry.name)
      writeMigrationState(state)
      continue
    }
    const builtin = allGlobalManifests().find((skill) => skill.type === 'builtin-meta' && skillSlugsEqual(skill.slug, entry.name))
    if (builtin && skillDirectoryHashIgnoringVersion(legacyDir) === skillDirectoryHashIgnoringVersion(sourcePath(builtin))) {
      state.migratedLegacyMasters.push(entry.name)
      writeMigrationState(state)
      continue
    }
    const skillId = randomUUID()
    const target = skillPath(skillId, 'user-global')
    try {
      copyDirectoryAtomic(legacyDir, target)
      const now = new Date().toISOString()
      const manifest: GlobalSkillManifest = {
        ...readSkillManifestFromDir(target, skillId, 'user-global'),
        slug: uniqueLegacyUserGlobalSlug(entry.name),
        createdAt: now,
        updatedAt: now,
        ...(builtin ? { source: { sourceSkillId: builtin.skillId, sourceSkillType: 'builtin-meta' as const, sourceVersion: builtin.version, copiedAt: now } } : {}),
      }
      writeManifest(manifest)
      const index = globalIndex()
      index.skills[skillId] = { skillId, slug: manifest.slug, type: manifest.type, version: manifest.version }
      saveGlobalIndex(index)
      state.migratedLegacyMasters.push(entry.name)
      writeMigrationState(state)
      migrated++
    } catch (error) {
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
      const message = `legacy-master/${entry.name}: ${error instanceof Error ? error.message : String(error)}`
      failed.push(message)
      state.failedEntries = [...state.failedEntries.filter((item) => item !== message), message]
      writeMigrationState(state)
    }
  }
  return { migrated, failed }
}

/**
 * 一次性、可重入地迁移旧 master 工作区副本。
 * 迁移只补充来源元数据和 override，不覆盖正文、不删除目录；无法确认来源时显式标记 unknown-legacy。
 */
export function migrateLegacyWorkspaceSkills(bundleRoot: string): { migrated: number; unknown: number; legacyMasters: number; failed: string[] } {
  const state = readMigrationState()
  // schema 3 completed 只代表上一次扫描成功，不代表历史 unknown-legacy 分类正确。
  // repair migration 每次都重扫，依靠稳定来源证据和幂等目录状态避免重复改动。
  const builtinBySlug = new Map<string, { skillId: string; version: string; hash: string }>()
  for (const manifest of allGlobalManifests().filter((item) => item.type === 'builtin-meta')) {
    builtinBySlug.set(canonicalSkillSegmentKey(manifest.slug), { skillId: manifest.skillId, version: manifest.version, hash: skillDirectoryHashIgnoringVersion(sourcePath(manifest)) })
  }
  interface LegacyBuiltinEvidence {
    candidate: { skillId: string; version: string; hash: string }
    matches: boolean
  }
  // B1/B2 只能由当前副本与可靠旧 master 的 hash 一致证明。当前 builtin 或历史
  // migration backup 不是旧 master，不得用于 clean retirement。
  const findLegacyBuiltinEvidence = (slug: string, workspaceDir: string): LegacyBuiltinEvidence | undefined => {
    const normalizedSlug = normalizeDefaultSkillSlug(slug)
    const builtin = builtinBySlug.get(canonicalSkillSegmentKey(normalizedSlug))
    if (!builtin) return undefined
    const legacyRoot = legacyDefaultSkillsRoot()
    const legacyPath = [...new Set([slug, normalizedSlug])]
      .map((candidateSlug) => join(legacyRoot, candidateSlug))
      .find((candidatePath) => existsSync(join(candidatePath, 'SKILL.md')))
    if (!legacyPath) return undefined
    return {
      candidate: builtin,
      matches: skillDirectoryHashIgnoringVersion(workspaceDir) === skillDirectoryHashIgnoringVersion(legacyPath),
    }
  }

  // bundleRoot 仅用于保持 API 兼容；builtin 必须先由 seedBuiltinGlobalSkills() 建立稳定 manifest，
  // 不能在迁移阶段凭目录名伪造一个可能不存在的全局 skillId。
  void bundleRoot

  let migrated = 0
  let unknown = 0
  const failed: string[] = []
  const legacyMasterResult = migrateModifiedLegacyMasters(state)
  const legacyMasters = legacyMasterResult.migrated
  failed.push(...legacyMasterResult.failed)
  state.failedEntries = [...state.failedEntries.filter((item) => !item.startsWith('legacy-master/')), ...legacyMasterResult.failed]
  writeMigrationState(state)
  // 迁移会改写工作区 Skill 目录与全局 manifest；完成后清掉扫盘缓存。
  clearGlobalSkillScanCaches()
  for (const workspaceSlug of listWorkspaceSlugs()) {
    try {
      // 必须先读取既有备份，再创建本次备份；否则当前副本会被当成“历史证据”，
      // 让本次 repair 在首次运行时错误地把任意同名 Skill 转为 builtin。
      backupWorkspaceMigrationMetadata(workspaceSlug, state.startedAt)
      const overrides = readWorkspaceSkillOverrides(workspaceSlug)
      let changed = false
      for (const [root, enabled] of [[workspaceSkillsRoot(workspaceSlug), true], [workspaceInactiveRoot(workspaceSlug), false]] as const) {
        if (!existsSync(root)) continue
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          assertSafeSkillSegment(entry.name, 'workspace Skill slug')
          if (!existsSync(join(root, entry.name, 'SKILL.md'))) continue
          const dir = safeSkillPath(root, entry.name, 'workspace Skill slug')
          const current = readSource(dir) as (WorkspaceSkillSource & LegacyMasterSource) | undefined
          // 已有同一 global source 的 workspace override 表示该 workspace/slug 已完成
          // 该状态的 clean repair。只有目录正文不同（例如用户后来修改）时才继续，
          // 不能按 global skillId 粗暴跳过同名用户副本。
          const normalizedEntrySlug = normalizeDefaultSkillSlug(entry.name)
          const existingGlobal = builtinBySlug.get(canonicalSkillSegmentKey(normalizedEntrySlug))
          const existingOverride = existingGlobal ? overrides.globalSkills[existingGlobal.skillId] : undefined
          if (existingOverride && existingGlobal && !existingOverride.replacementWorkspaceSkillId && existingOverride.enabled === enabled
            && current?.sourceSkillId === existingGlobal.skillId) continue
          // 旧版错误迁移会把“官方正文 + 无 sourceKind”的副本写成 unknown-legacy。
          // 仅对该迁移生成的精确诊断重新核验官方指纹；真正来源不明的 B6 仍保持保护态。
          const normalizedLegacySlug = normalizeDefaultSkillSlug(entry.name)
          const sourceCandidate = current?.sourceKind === 'master' && current.masterSlug
            ? builtinBySlug.get(canonicalSkillSegmentKey(normalizeDefaultSkillSlug(current.masterSlug)))
            : undefined
          const legacyEvidence = findLegacyBuiltinEvidence(current?.masterSlug ?? entry.name, dir)
          // source-less/current/backupCandidate 的优先级：旧 master > 保守保留。
          // 历史 backup 仅不可变诊断证据，绝不生成 clean candidate。
          const sourceCandidateForModified = sourceCandidate ?? legacyEvidence?.candidate
          const currentHash = skillDirectoryHashIgnoringVersion(dir)
          // 显式 sourceKind=master 是可靠来源标记，可用当前 builtin hash 判断未修改；
          // source-less 副本则只能使用 legacyEvidence（旧 default-skills），不能使用当前 builtin。
          const cleanCandidate = sourceCandidate && currentHash === sourceCandidate.hash
            ? sourceCandidate
            : !sourceCandidate && legacyEvidence?.matches
              ? legacyEvidence.candidate
              : undefined
          if (cleanCandidate) {
            // B1/B2：旧副本内容等于未修改的 master，升级为全局引用而不是 workspace 副本。
            overrides.globalSkills[cleanCandidate.skillId] = enabled
              ? { enabled: true, updatedAt: new Date().toISOString() }
              : { enabled: false, disabledReason: 'legacy-meta-copy', updatedAt: new Date().toISOString() }
            retireCleanLegacySkillCopy(workspaceSlug, dir, entry.name, enabled)
            migrated++
            changed = true
            continue
          }
          if (current?.sourceStatus === 'modified-legacy-copy' || current?.sourceStatus === 'preserved-legacy-disabled-copy'
            || (current?.sourceStatus === 'uncertain-legacy-copy' && current.sourceKind === 'master')) {
            // B3/B4 与有明确 master 来源但无法确认基线的 B5 是稳定终态；
            // source-less 的 unknown-legacy 则可能是旧版本误分类，仍须重新核验。
            if (!current.workspaceSkillId) { ensureWorkspaceSkillId(dir, current); changed = true }
            continue
          }
          if (current?.sourceSkillId) {
            const workspaceSkillId = ensureWorkspaceSkillId(dir, current)
            // 上一次进程可能已写来源元数据、但尚未写 override；重入时补齐
            // 事务的后一半，不改变原正文和 active/inactive 物理状态。
            if (!overrides.globalSkills[current.sourceSkillId]) {
              overrides.globalSkills[current.sourceSkillId] = enabled
                ? {
                    enabled: false,
                    replacementWorkspaceSkillSlug: entry.name,
                    replacementWorkspaceSkillId: workspaceSkillId,
                    disabledReason: 'replaced-by-workspace-copy',
                    updatedAt: new Date().toISOString(),
                  }
                : {
                    enabled: false,
                    disabledReason: 'legacy-meta-copy',
                    updatedAt: new Date().toISOString(),
                  }
              changed = true
            }
            continue
          }
          const suspectedBuiltin = current === undefined ? builtinBySlug.get(canonicalSkillSegmentKey(normalizedLegacySlug)) : undefined
          // 只有存在可靠旧 master 且内容不同，才判定 B3/B4；无旧 master 时保守未知。
          const knownModifiedCandidate = sourceCandidateForModified && legacyEvidence && !legacyEvidence.matches
            ? sourceCandidateForModified
            : undefined

          if (knownModifiedCandidate) {
            // B3/B4：保留正文为独立 workspace Skill，明确禁用全局源。
            const workspaceSkillId = current?.workspaceSkillId ?? randomUUID()
            writeSource(dir, {
              ...current,
              workspaceSkillId,
              sourceSkillId: knownModifiedCandidate.skillId,
              sourceSkillType: 'builtin-meta',
              sourceVersion: current?.sourceVersion ?? knownModifiedCandidate.version,
              copiedAt: current?.importedAt ?? new Date().toISOString(),
              scope: 'workspace',
              replacementForSkillId: knownModifiedCandidate.skillId,
              overrideReason: enabled ? 'modified-legacy-copy' : 'preserved-legacy-disabled-copy',
              sourceStatus: enabled ? 'modified-legacy-copy' : 'preserved-legacy-disabled-copy',
              migrationReason: '来源可靠但内容指纹与官方基线不一致，按独立工作区副本保留',
            })
            // active/inactive 都保留稳定替换关系；inactive 仍以 enabled=false
            // 禁止进入 runtime，但 replacement ID 让 UI/repair 能精确追踪该副本。
            overrides.globalSkills[knownModifiedCandidate.skillId] = {
              enabled: false,
              replacementWorkspaceSkillSlug: entry.name,
              replacementWorkspaceSkillId: workspaceSkillId,
              disabledReason: enabled ? 'modified-legacy-copy' : 'preserved-legacy-disabled-copy',
              updatedAt: new Date().toISOString(),
            }
            migrated++
            changed = true
          } else if (current?.sourceKind === 'master') {
            // B5：有元 Skill 来源标记但来源/基线无法确认，保留为独立 workspace 副本。
            writeSource(dir, {
              ...current,
              workspaceSkillId: current.workspaceSkillId ?? randomUUID(),
              scope: 'workspace',
              sourceStatus: 'uncertain-legacy-copy',
              migrationReason: `旧元 Skill 来源无法可靠匹配或基线缺失: ${current.masterSlug ?? entry.name}`,
            })
            unknown++
            changed = true
          } else if (suspectedBuiltin) {
            // B6：疑似官方元 Skill（slug 命中）但缺少可验证来源，保守保留独立 workspace 副本。
            writeSource(dir, {
              workspaceSkillId: current?.workspaceSkillId ?? randomUUID(),
              scope: 'workspace',
              sourceStatus: 'unknown-legacy',
              migrationReason: `疑似元 Skill 但缺少可靠来源标记: ${entry.name}`,
            })
            unknown++
            changed = true
          } else {
            // A1/A2：普通用户自建 workspace Skill 没有元 Skill 来源证据，保持原样，不擅自归类为全局。
            const workspaceSkillId = current?.workspaceSkillId ?? randomUUID()
            if (!current?.workspaceSkillId) {
              writeSource(dir, { ...(current ?? {}), workspaceSkillId, scope: 'workspace' })
              changed = true
            }
          }
          void enabled
        }
      }
      if (changed) writeWorkspaceSkillOverrides(workspaceSlug, overrides)
      state.completedWorkspaces = [...new Set([...state.completedWorkspaces, workspaceSlug])]
      state.failedEntries = state.failedEntries.filter((item) => !item.startsWith(`${workspaceSlug}:`))
      writeMigrationState(state)
    } catch (error) {
      const message = `${workspaceSlug}: ${error instanceof Error ? error.message : String(error)}`
      failed.push(message)
      state.failedEntries = [...state.failedEntries.filter((item) => !item.startsWith(`${workspaceSlug}:`)), message]
      writeMigrationState(state)
    }
  }
  state.schemaVersion = 3
  if (failed.length === 0) {
    state.status = 'completed'
    state.completedAt = new Date().toISOString()
    state.failedEntries = []
  } else {
    state.status = 'failed'
    delete state.completedAt
  }
  writeMigrationState(state)
  clearGlobalSkillScanCaches()
  return { migrated, unknown, legacyMasters, failed }
}

/**
 * 扫描一个工作区 Skill 根（active 或 inactive），按目录内容签名缓存扫描结果。
 *
 * 签名包含：根目录条目名单 + 每个 skill 的 SKILL.md / SKILL.json / .source.json
 * 文件签名 + 该 skill 目录自己的条目名单（含未标记为目录的条目，保守）。
 * 首次扫描后根目录已有新/删/改名 skill 时签名变化，结果自动刷新。
 */
function scanWorkspaceSkillRoot(workspaceSlug: string, root: string, enabled: boolean, includeInactive: boolean): ResolvedSkillMeta[] {
  // 缓存键带上 includeInactive：同一个 inactive 根在 includeInactive=false 时返回空，
  // 不能把全量结果覆盖成空（下次全量扫描会拿到错误缓存）。
  const cacheKey = `${root}\0${includeInactive ? 'all' : 'active'}`
  if (!existsSync(root)) {
    workspaceScanCache.delete(cacheKey)
    return []
  }
  const entries = readdirSync(root, { withFileTypes: true })
  const signatureParts: string[] = []
  const skillDirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    assertSafeSkillSegment(entry.name, 'workspace Skill slug')
    if (!existsSync(join(root, entry.name, 'SKILL.md'))) continue
    if (!enabled && !includeInactive) continue
    skillDirs.push(entry.name)
    signatureParts.push(`${entry.name}|${directoryEntrySignature(join(root, entry.name))}|${fileStatSignature(join(root, entry.name, 'SKILL.md'))}|${fileStatSignature(join(root, entry.name, SKILL_MANIFEST_FILENAME))}|${fileStatSignature(join(root, entry.name, '.source.json'))}`)
  }
  const signature = signatureParts.join('\n')
  const cached = workspaceScanCache.get(cacheKey)
  if (cached && cached.signature === signature) return cached.skills.map(cloneResolvedSkill)

  const result: ResolvedSkillMeta[] = []
  for (const name of skillDirs) {
    const dir = join(root, name)
    // 元数据优先级统一走 skill-manifest：有模块清单时清单优先，无清单回退 frontmatter。
    const descriptor = readSkillDescriptor(dir, name).descriptor
    const source = readSource(dir)
    const workspaceSkillId = ensureWorkspaceSkillId(dir, source)
    result.push({
      workspaceSkillId,
      slug: name,
      name: descriptor.name,
      version: descriptor.version,
      path: dir,
      scope: 'workspace',
      actualSource: 'workspace',
      ...(source?.sourceSkillId ? { sourceSkillId: source.sourceSkillId } : {}),
      ...(source?.workspaceSkillId ? { workspaceSkillId: source.workspaceSkillId } : {}),
      ...(source?.sourceSkillType ? { sourceSkillType: source.sourceSkillType } : {}),
      ...(source?.sourceVersion ? { sourceVersion: source.sourceVersion } : {}),
      ...(source?.copiedAt ? { copiedAt: source.copiedAt } : {}),
      ...(source?.replacementForSkillId ? { replacementForSkillId: source.replacementForSkillId } : {}),
      ...(source?.sourceStatus ? { sourceStatus: source.sourceStatus } : {}),
    })
  }
  workspaceScanCache.set(cacheKey, { signature, skills: result.map(cloneResolvedSkill) })
  return result
}

function scanWorkspaceSkills(workspaceSlug: string, includeInactive = false): ResolvedSkillMeta[] {
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  const result: ResolvedSkillMeta[] = []
  for (const [root, enabled] of [[workspaceSkillsRoot(workspaceSlug), true], [workspaceInactiveRoot(workspaceSlug), false]] as const) {
    result.push(...scanWorkspaceSkillRoot(workspaceSlug, root, enabled, includeInactive))
  }
  return result
}

export function resolveEffectiveSkills(workspaceSlug: string): ResolvedSkillMeta[] {
  return resolveSkills(workspaceSlug).skills
}

function resolveSkills(workspaceSlug: string): RuntimeSkillsProjection {
  return resolveSkillSources({ overrides: readWorkspaceSkillOverrides(workspaceSlug), local: scanWorkspaceSkills(workspaceSlug), localAll: scanWorkspaceSkills(workspaceSlug, true), globals: allGlobalManifests().map(skill => ({ ...skill, path: sourcePath(skill) })) })
}

export function prepareRuntimeSkills(workspaceSlug: string): RuntimeSkillsProjection {
  ensureGlobalSkillSystemReady()
  const resolution = resolveSkills(workspaceSlug)
  const resolved = resolution.skills
  const fingerprint = createHash('sha256').update(resolved.map((skill) => `${skill.slug}:${skill.path}:${skill.version}:${skillDirectoryHash(skill.path)}`).sort().join('\n')).digest('hex').slice(0, 16)
  assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
  assertSafeSkillSegment(fingerprint, 'runtime projection directory')
  const projection = safeSkillPath(runtimeRoot(workspaceSlug), fingerprint, 'runtime projection directory')
  const skillsDir = safeSkillPath(projection, 'skills', 'runtime skills directory')
  if (!existsSync(skillsDir)) {
    const temporary = `${projection}.${randomUUID()}.tmp`
    mkdirSync(temporary, { recursive: true })
    try {
      mkdirSync(join(temporary, 'skills'), { recursive: true })
      for (const skill of resolved) {
        assertSafeSkillSegment(skill.slug, 'runtime Skill slug')
        const temporarySkills = safeSkillPath(temporary, 'skills', 'runtime skills directory')
        copySkillDirectorySafely(skill.path, safeSkillPath(temporarySkills, skill.slug, 'runtime Skill slug'), { exclude: RUNTIME_COPY_EXCLUDE })
      }
      mkdirSync(join(temporary, '.claude-plugin'), { recursive: true })
      writeJsonFileAtomic(join(temporary, '.claude-plugin', 'plugin.json'), {
        name: `profer-runtime-${workspaceSlug}`,
        version: '1.0.0',
      })
      writeJsonFileAtomic(join(temporary, 'runtime-manifest.json'), { schemaVersion: 1, skills: resolved.map(({ path: _, ...item }) => item) })
      renameSync(temporary, projection)
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
      throw error
    }
  }
  // Profer 的 Skill 读取工具和部分旧会话仍会按扁平路径访问
  // `.runtime/skills/<slug>/SKILL.md`。运行时投影本身必须保留 fingerprint 隔离，
  // 因此在同一受控根下维护兼容链接，既不复制内容，也不会让旧路径失效。
  ensureRuntimeSkillCompatibilityLinks(workspaceSlug, projection, resolved)
  cleanupStaleRuntimeProjections(workspaceSlug, fingerprint)
  return { path: projection, skills: resolved, diagnostics: resolution.diagnostics }
}

/** 将旧版扁平 Skill 路径指向当前 fingerprint 投影；只处理受控 runtime 根下的链接。 */
function ensureRuntimeSkillCompatibilityLinks(workspaceSlug: string, projection: string, skills: ResolvedSkillMeta[]): void {
  const root = runtimeRoot(workspaceSlug)
  const skillRoot = safeSkillPath(projection, 'skills', 'runtime skills directory')
  const desiredSlugs = new Set(skills.map((skill) => skill.slug))

  // 旧投影中已禁用/删除的 Skill 不能继续通过扁平兼容路径被读取。
  // 只回收 runtime 根下由本机制创建、且确实指向某个投影 skills 子目录的软链接，
  // 不碰 fingerprint 目录或其他非链接目录。
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isSymbolicLink() || desiredSlugs.has(entry.name)) continue
      const alias = safeSkillPath(root, entry.name, 'runtime Skill compatibility alias')
      try {
        const target = resolve(dirname(alias), readlinkSync(alias))
        const targetRelative = relative(root, target).split('\\').join('/')
        if (/^[a-f0-9]{16}\/skills\/[^/]+$/.test(targetRelative)) unlinkSync(alias)
      } catch (error) {
        console.warn(`[全局 Skill] 清理扁平兼容路径失败: ${alias}`, error)
      }
    }
  }

  for (const skill of skills) {
    assertSafeSkillSegment(skill.slug, 'runtime Skill slug')
    const alias = safeSkillPath(root, skill.slug, 'runtime Skill compatibility alias')
    const target = safeSkillPath(skillRoot, skill.slug, 'runtime Skill compatibility target')

    try {
      const existing = lstatSync(alias)
      if (!existing.isSymbolicLink()) continue
      const existingTarget = resolve(dirname(alias), readlinkSync(alias))
      if (existingTarget === resolve(target)) continue
      unlinkSync(alias)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[全局 Skill] 检查扁平兼容路径失败: ${alias}`, error)
        continue
      }
    }

    try {
      // Windows junction 不要求开发者模式/管理员权限；macOS/Linux 使用目录软链接。
      symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      console.warn(`[全局 Skill] 创建扁平兼容路径失败: ${alias} -> ${target}`, error)
    }
  }
}

/** 仅删除超过 7 天且不等于当前投影的受控 fingerprint 目录，避免影响进行中的 Agent run。 */
function cleanupStaleRuntimeProjections(workspaceSlug: string, currentFingerprint: string): void {
  const root = runtimeRoot(workspaceSlug)
  if (!existsSync(root)) return
  const oldestAllowed = Date.now() - RUNTIME_PROJECTION_MAX_AGE_MS
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === currentFingerprint || !/^[a-f0-9]{16}$/.test(entry.name)) continue
    const candidate = safeSkillPath(root, entry.name, 'runtime projection directory')
    try {
      if (statSync(candidate).mtimeMs < oldestAllowed) rmSync(candidate, { recursive: true, force: true })
    } catch (error) {
      console.warn(`[全局 Skill] 清理过期 runtime projection 失败: ${candidate}`, error)
    }
  }
}

/**
 * 为一次 policy 快照提供独立目录：先过滤再交给 SDK 发现，两个 runtime 同时受约束。
 * 仅重写投影副本的 name 为唯一 slug、description 为清单优先解析出的描述（让模型与路由读同一份），
 * 保留用户源正文和资源，避免 SDK 按 display name 吞项。
 * 子投影随父 fingerprint 一起回收；不修改 workspace 扁平兼容链接。
 */
export async function preparePolicyRuntimeSkills(source: RuntimeSkillsProjection, allowedSlugs: readonly string[]): Promise<RuntimeSkillsProjection> {
  const { parseFrontmatter } = await import('@earendil-works/pi-coding-agent')
  const allowed = new Set(allowedSlugs)
  const selected = source.skills.filter(skill => allowed.has(skill.slug))
  const fingerprint = createHash('sha256').update(`policy-v3:${source.path}:${selected.map(skill => skill.slug).sort().join('\n')}`).digest('hex').slice(0, 16)
  const path = join(source.path, '.policies', fingerprint)
  if (!existsSync(path)) {
    const temporary = `${path}.${randomUUID()}.tmp`
    mkdirSync(join(temporary, 'skills'), { recursive: true })
    try {
      for (const skill of selected) {
        assertSafeSkillSegment(skill.slug, 'policy Skill slug')
        const target = join(temporary, 'skills', skill.slug)
        copySkillDirectorySafely(join(source.path, 'skills', skill.slug), target, { exclude: RUNTIME_COPY_EXCLUDE })
        const mdPath = join(target, 'SKILL.md')
        const content = readFileSync(mdPath, 'utf8').replace(/^\uFEFF/, '')
        const parsed = parseFrontmatter<Record<string, unknown>>(content)
        // JSON 是合法 YAML；解析后序列化可正确处理引号键、block scalar、嵌套 metadata。
        // 只在描述来自清单时覆盖；无清单时保留 SDK 解析的原 frontmatter，避免最小解析器改坏复杂 YAML。
        const { description, sources } = readSkillDescriptor(target, skill.slug).descriptor
        const projectedDescription = sources.description === 'manifest' ? { description } : {}
        writeFileSync(mdPath, `---\n${JSON.stringify({ ...parsed.frontmatter, name: skill.slug, ...projectedDescription })}\n---\n${parsed.body}`, 'utf8')
      }
      mkdirSync(join(temporary, '.claude-plugin'), { recursive: true })
      writeJsonFileAtomic(join(temporary, '.claude-plugin', 'plugin.json'), { name: `profer-skills-${fingerprint}`, version: '1.0.0' })
      writeJsonFileAtomic(join(temporary, 'runtime-manifest.json'), { schemaVersion: 1, source: source.path, slugs: selected.map(skill => skill.slug) })
      renameSync(temporary, path)
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
      throw error
    }
  }
  return { path, skills: selected.map(skill => ({ ...skill, path: join(path, 'skills', skill.slug) })), diagnostics: source.diagnostics }
}

export function getRuntimeSkillsPath(projection: RuntimeSkillsProjection): string {
  return join(projection.path, 'skills')
}

/** 运行时投影只带技能本体：库账本与工作区来源都不属于技能。 */
const RUNTIME_COPY_EXCLUDE = [...LEDGER_FILENAMES, '.source.json']

function skillDirectoryHash(dir: string, normalize?: (relativePath: string, content: Buffer) => Buffer): string {
  // 无 normalize 时可以按目录内容签名缓存；normalize（忽略 version）只在迁移路径使用，不缓存。
  const cacheable = normalize === undefined
  const contentSignature = cacheable ? skillDirectoryContentSignature(dir) : ''
  if (cacheable && contentSignature !== null) {
    const cached = directoryHashCache.get(dir)
    if (cached && cached.signature === contentSignature) return cached.hash
  }

  const hash = createHash('sha256')
  const visit = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.source.json' || LEDGER_FILENAMES.includes(entry.name) || !shouldCopySkillEntry(entry.name) || entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) visit(full, rel)
      else if (entry.isFile()) {
        const raw = readFileSync(full)
        hash.update(rel).update('\\0').update(normalize ? normalize(rel, raw) : raw).update('\\0')
      }
    }
  }
  try { visit(dir, '') } catch { hash.update('unreadable') }
  const digest = hash.digest('hex')
  if (cacheable && contentSignature !== null) {
    directoryHashCache.set(dir, { signature: contentSignature, hash: digest })
    if (directoryHashCache.size > 2048) {
      const oldest = directoryHashCache.keys().next().value
      if (oldest !== undefined) directoryHashCache.delete(oldest)
    }
  }
  return digest
}

/**
 * 目录内容签名：只 stat 每个文件（mtimeMs + size + ino），不读内容。
 * 任何文件新增/删除/改名/改内容 → 签名变化，缓存自然失效；unreadable 返回 null。
 * 与 skillDirectoryHash 的遍历规则保持一致（忽略账本 / .source.json / 阻塞项 / symlink）。
 */
function skillDirectoryContentSignature(dir: string): string | null {
  const parts: string[] = []
  const visit = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.source.json' || LEDGER_FILENAMES.includes(entry.name) || !shouldCopySkillEntry(entry.name) || entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) visit(full, rel)
      else if (entry.isFile()) parts.push(`${rel}@${fileStatSignature(full)}`)
    }
  }
  try {
    visit(dir, '')
    return parts.join('\n')
  } catch {
    return null
  }
}

/**
 * bundle 只提升版本号时，旧 master 仍视为未修改；正文、资源或卡片其他字段变化仍会被识别。
 * 版本可能住在 SKILL.md frontmatter，也可能住在 SKILL.json，两处都去掉后再比较，
 * 版本从 frontmatter 挪到卡片也不算修改。
 */
function skillDirectoryHashIgnoringVersion(dir: string): string {
  return skillDirectoryHash(dir, (relativePath, content) => {
    if (relativePath === 'SKILL.md') {
      const text = content.toString('utf-8').replace(/^---\r?\n[\s\S]*?\r?\n---/, (block) => block.replace(/^version\s*:[^\r\n]*\r?\n/m, ''))
      return Buffer.from(text, 'utf-8')
    }
    if (relativePath === SKILL_MANIFEST_FILENAME) {
      try {
        const card: unknown = JSON.parse(content.toString('utf-8'))
        if (card && typeof card === 'object' && !Array.isArray(card)) {
          const { version: _version, ...rest } = card as Record<string, unknown>
          return Buffer.from(JSON.stringify(rest), 'utf-8')
        }
      } catch {
        // 坏卡片按原始字节比较
      }
    }
    return content
  })
}
