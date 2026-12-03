/**
 * Shadow Git 的采集排除规则。
 *
 * 排除的目标不是「省字节」，而是**保住回退语义的可信度**：
 * - 进入 `.git` 会读到数十万松散对象，进入 `node_modules` 会把体积放大几百倍，
 *   两者都只消耗上限预算，对「恢复用户文件」没有任何贡献；
 * - 产物目录（dist/build/out/...）每轮都在变，捕获它们会让每次快照都产生巨大 diff，
 *   却永远无法用它们还原出有意义的源码状态。
 *
 * 取向很明确：**只排除「用户不会想回退的生成物」，绝不排除用户源码目录**。
 * 少捕获的代价是回退不完整（可感知、可解释），误排源码目录的代价是用户以为有快照
 * 却在回退时发现文件没被记录（不可感知）。因此 src/vendor/docs 这类目录永不排除。
 */

import { readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ShadowRootKind } from './types'

/**
 * 永不进入的目录：版本库自身、依赖树、Profer/Agent 私有目录、构建与缓存产物。
 *
 * 名字按小写存储，比较时统一小写——macOS 默认大小写不敏感、Windows 也不敏感，
 * 若按字面比较，`Node_Modules` 就会绕过排除。
 */
export const SHADOW_NEVER_ENTER_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.profer',
  '.profer-pi-checkpoints',
  '.claude',
  '.claude-plugin',
  '.migration-backup',
  '.context',
  '.runtime',
  'shadow.git',
  'viz-fragments',
  'dist',
  'build',
  'out',
  'out-commercial',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  'target',
  '.gradle',
  '.venv',
  '__pycache__',
])

/**
 * 纯系统噪音文件：内容对回退没有价值，且常被外部进程占用导致读取失败。
 *
 * 注意 `.DS_Store` 是文件不是目录，不能放进上面的目录集合——放错会产生「同名目录被排除」
 * 的误伤，而它本身只是 Finder 的视图缓存。
 */
export const SHADOW_SKIP_FILE_NAMES: ReadonlySet<string> = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
])

/** 上述集合的小写镜像：导出值保持字面形态便于阅读，匹配必须走大小写不敏感的比较。 */
const SHADOW_SKIP_FILE_NAMES_LOWER: ReadonlySet<string> = new Set(
  [...SHADOW_SKIP_FILE_NAMES].map((name) => name.toLowerCase()),
)

/**
 * 用户可见的依赖声明：虽然以 `.lock` 结尾，但它们是源码的一部分。
 *
 * 锁文件排除的初衷是躲开 Electron/Chromium 的 `SingletonLock`、`LOCK` 这类运行时锁，
 * 那些文件对回退无意义；而 `package-lock.json`/`bun.lock`/`yarn.lock` 记录了依赖决策，
 * 丢了就等于回退出一个无法复现的环境，所以必须保留。
 */
const SHADOW_DEPENDENCY_MANIFEST_FILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'bun.lock',
  'yarn.lock',
  'pnpm-lock.yaml',
])

/** 运行时锁文件的形状：以 `.lock` 结尾（`LOCK`、`SingletonLock` 不带扩展名，另行匹配）。 */
const RUNTIME_LOCK_SUFFIX = /\.lock$/i
const RUNTIME_LOCK_NAMES: ReadonlySet<string> = new Set([
  'lock',
  'singletonlock',
  'singletoncookie',
  'singletonsocket',
])

export function shouldSkipShadowDirectory(name: string): boolean {
  if (!name) return false
  return SHADOW_NEVER_ENTER_DIRS.has(name.toLowerCase())
}

export function shouldSkipShadowFile(name: string): boolean {
  if (!name) return false
  const lower = name.toLowerCase()
  if (SHADOW_SKIP_FILE_NAMES_LOWER.has(lower)) return true
  if (SHADOW_DEPENDENCY_MANIFEST_FILES.has(lower)) return false
  if (RUNTIME_LOCK_NAMES.has(lower)) return true
  return RUNTIME_LOCK_SUFFIX.test(lower)
}

/** 路径比较用的规范形：resolve 消除 `.`/`..`/尾斜杠，Windows 再统一大小写。 */
function comparablePath(value: string): string {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * candidate 是否位于 parent 之内（相等也算在内）。
 *
 * 必须用 `relative` 而不是字符串前缀：`/a/bc` 以 `/a/b` 开头，但并不是它的子路径；
 * 字符串前缀判定会把用户的兄弟目录整片排除掉，而且这种错误极难在测试之外被发现。
 */
export function isWithinPath(parent: string, candidate: string): boolean {
  if (!parent || !candidate) return false
  const parentPath = comparablePath(parent)
  const candidatePath = comparablePath(candidate)
  if (parentPath === candidatePath) return true
  const diff = relative(parentPath, candidatePath)
  // 跨盘符时 `relative` 返回绝对路径，此时不能当子路径。
  if (!diff || isAbsolute(diff)) return false
  if (diff === '..' || diff.startsWith(`..${sep}`)) return false
  return true
}

/**
 * candidate 是否落在任一排除路径内。
 *
 * 逐项比对，O(排除项数)；批量枚举请用 createAbsolutePathExcluder（祖先链查表）。
 *
 * 相对路径的排除项直接忽略：采集器只处理绝对路径，相对项的基准（cwd）在 Electron 主进程里
 * 不可靠，按它解释等于随机排除；宁可当作「这条规则无效」，也不要排除错东西。
 */
export function isExcludedAbsolutePath(candidate: string, excludes: readonly string[]): boolean {
  if (!candidate) return false
  for (const exclude of excludes) {
    if (!exclude || !isAbsolute(exclude)) continue
    if (isWithinPath(exclude, candidate)) return true
  }
  return false
}

/**
 * 候选路径是否落在任一排除项内。
 *
 * 逐项 isWithinPath 是 O(排除项数)；一次采集里每个文件都要问一遍，排除项上千时
 * 会把枚举拖成分钟级（真机：1530 条 × 1.1 万文件 ≈ 26s）。这里把排除项收成集合，
 * 改为沿候选路径的祖先链查表：代价只跟路径深度有关，与排除项数量无关。
 *
 * 语义与逐项 isWithinPath 等价：路径等于排除项、或位于其内部都算命中。
 */
export function createAbsolutePathExcluder(
  excludes: readonly string[] | undefined,
): (candidate: string) => boolean {
  const exact = new Set<string>()
  for (const value of excludes ?? []) {
    if (typeof value !== 'string' || value.length === 0) continue
    // 相对路径的排除项直接忽略：采集器只处理绝对路径，相对项的基准（cwd）在 Electron 主进程里
    // 不可靠，按它解释等于随机排除；宁可当作「这条规则无效」，也不要排除错东西。
    if (!isAbsolute(value)) continue
    exact.add(comparablePath(value))
  }
  if (exact.size === 0) return () => false
  return (candidate: string): boolean => {
    if (!candidate) return false
    let current = comparablePath(candidate)
    for (;;) {
      if (exact.has(current)) return true
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

/** managed 工作区根下由 Profer 自己维护、不属于用户内容的文件。 */
const MANAGED_ROOT_FILES = [
  'agent-presets.json',
  'agent-presets.json.bak',
  'mcp.json',
  'skill-overrides.json',
  'skill-overrides.json.bak',
] as const

/** managed 根下由 Profer 按 sessionId 创建、不属于用户内容的目录。 */
const MANAGED_ROOT_DIRS = ['skills', 'skills-inactive', 'workspace-files', 'sessions', 'attachments'] as const

/**
 * 项目根/附加根下的构建产物、历史归档与依赖目录。
 *
 * 这些目录动辄几万文件（本机 profer 工作区的 artifacts 就有多个 .app 包），
 * 纳入 shadow git 会让每轮 turn-before 变成分钟级全量扫描；更糟的是它们会先吃满
 * 单根字节预算，把排在后面的源码目录整棵挤出快照。用户也不会回退构建产物。
 * 只按目录名排除，且仅限根的直接子目录。
 */
const BUILD_OUTPUT_DIRS = [
  'artifacts', 'releases', 'out', 'out-commercial', 'coverage',
  'Pods', 'DerivedData', 'vendor', '.turbo', 'node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', '.cache',
] as const

/** Agent 会话工作台目录名：`<workspace>/<sessionId>`，UUID 形状。 */
const SESSION_DIR_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * managed 根下已存在的会话工作台目录。
 *
 * 这些目录是 Agent 的运行现场（工具产物、附件、日志），每轮都在变；纳入回退会
 * 占满采集预算，真正的用户文件反而被截断。只认 UUID 形状，避免误排用户同名目录。
 */
function managedSessionDirectories(rootPath: string): string[] {
  try {
    return readdirSync(rootPath, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && SESSION_DIR_PATTERN.test(entry.name))
      .map(entry => join(rootPath, entry.name))
  } catch {
    return []
  }
}

/**
 * 工作区级 Profer 私有路径的排除规则（桌面与 Core 共用）。
 *
 * 只排除「已知位于该工作区根下的 Profer 数据」，不能按目录名全局排除：
 * managed 根下的 `skills/`、`sessions/` 是 Profer 自己写的，但用户项目里同名目录
 * 完全可能是业务源码，误排会静默漏掉回退证据。
 *
 * 注意：调用方不能把整个配置根当成排除项。managed 工作区根通常就在配置根内，
 * 整根排除会让 shadow 永远采不到任何文件（回退表现为「没有文件变化」）。
 */
export function workspaceShadowExclusions(input: {
  storageMode: 'managed' | 'project'
  rootPath: string
  /**
   * 根的来源；缺省按 storageMode 推断主根。
   *
   * 附加根通常是「放多个项目的外层目录」，构建产物同样不该进基线：
   * 本机 `/Users/mac/profer` 作为附加根时，`artifacts` 一个目录就占掉 8000 文件 / 700MB，
   * 直接把字节预算吃满，后面的 `profer-main` 整棵没被采进来。
   */
  kind?: ShadowRootKind
}): string[] {
  const kind = input.kind ?? (input.storageMode === 'project' ? 'project' : 'managed')
  if (kind === 'project') {
    return [
      join(input.rootPath, '.profer'),
      ...BUILD_OUTPUT_DIRS.map((name) => join(input.rootPath, name)),
    ]
  }
  if (kind === 'attached') {
    return BUILD_OUTPUT_DIRS.map((name) => join(input.rootPath, name))
  }
  return [
    ...MANAGED_ROOT_FILES.map((name) => join(input.rootPath, name)),
    ...MANAGED_ROOT_DIRS.map((name) => join(input.rootPath, name)),
    ...managedSessionDirectories(input.rootPath),
  ]
}
