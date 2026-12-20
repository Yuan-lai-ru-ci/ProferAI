/** Bash 执行期间观察普通文件。默认只取元数据，托管宿主可为 Shadow 历史额外获取有界的文件内容。 */
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface FileSnapshotEntry {
  mtimeMs: number
  size: number
  content?: Uint8Array
}

export type FileSnapshot = Map<string, FileSnapshotEntry>

/** 无回退/无预览价值、且体量通常巨大的目录，直接跳过。 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.context',
  '.claude',
  '.runtime',
  '.profer',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.profer-pi-checkpoints',
  '.turbo',
  '.svelte-kit',
  '.venv',
  'venv',
])

const DEFAULT_MAX_FILES = 20_000
const DEFAULT_MAX_DEPTH = 8
const DEFAULT_BUDGET_MS = 800

export interface SnapshotOptions {
  captureContent?: boolean
  maxFiles?: number
  maxDepth?: number
  budgetMs?: number
}

/**
 * 递归记录目录下所有普通文件的元数据。
 *
 * 超过文件数/深度/时间预算时返回 null：调用方据此放弃本轮检测，
 * 而不是拿着半份快照去 diff（半份快照会把「没扫到」误判成「被删除」）。
 */
export async function snapshotTree(root: string, options: SnapshotOptions = {}): Promise<FileSnapshot | null> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const deadline = Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS)
  const snapshot: FileSnapshot = new Map()
  // 每侧最多保留 32 MiB；过大的文件仍有元数据可用于展示，但不能作为恢复版本。
  let remainingBytes = 32 * 1024 * 1024

  async function walk(dir: string, depth: number): Promise<boolean> {
    if (depth > maxDepth || Date.now() > deadline) return false
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // 目录不可读不构成失败：权限问题不该让整轮检测放弃。
      return !options.captureContent
    }
    for (const entry of entries) {
      if (snapshot.size >= maxFiles || Date.now() > deadline) return false
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (!(await walk(fullPath, depth + 1))) return false
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(fullPath)
        const item: FileSnapshotEntry = { mtimeMs: info.mtimeMs, size: info.size }
        if (options.captureContent && info.isFile() && info.size <= remainingBytes) {
          const file = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
          try {
            const opened = await file.stat()
            if (opened.isFile() && opened.ino === info.ino && opened.dev === info.dev && opened.size === info.size) {
              const bytes = Buffer.alloc(info.size)
              const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
              const last = await file.stat()
              if (bytesRead === info.size && last.size === info.size && last.mtimeMs === info.mtimeMs) {
                item.content = bytes
                remainingBytes -= bytes.length
              }
            }
          } finally { await file.close() }
        }
        snapshot.set(fullPath, item)
      } catch {
        if (options.captureContent) return false
      }
    }
    return true
  }

  const complete = await walk(root, 0)
  return complete ? snapshot : null
}

/** 找出两次快照之间新增、改写或删除的普通文件。 */
export function diffSnapshots(before: FileSnapshot, after: FileSnapshot): string[] {
  const changed: string[] = []
  const paths = new Set([...before.keys(), ...after.keys()])
  for (const path of paths) {
    const previous = before.get(path)
    const current = after.get(path)
    if (!previous || !current) {
      changed.push(path)
      continue
    }
    if (previous.content && current.content) {
      if (Buffer.compare(previous.content, current.content) !== 0) changed.push(path)
    } else if (previous.mtimeMs !== current.mtimeMs || previous.size !== current.size) {
      changed.push(path)
    }
  }
  return changed
}

const CHIP_SKIP_DIRS = new Set([...SKIP_DIRS, 'coverage', 'target', '.gradle', '.output', '.vite', '.pytest_cache'])

function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

// 字面量仅用于选择扫描起点，不执行 shell 展开，也不把参数直接当作改动。
function chipRoots(command: string, cwd: string, grants: readonly string[], skipCwd: boolean) {
  const roots = new Map<string, string>()
  const allowed = [cwd, ...grants.filter(isAbsolute).map(path => resolve(path))]
  let base = cwd
  let cd = false
  for (const [token] of command.slice(0, 65536).matchAll(/(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+/g)) {
    if (roots.size >= 16) break
    if (token === 'cd') { cd = true; continue }
    if (cd && /^(?:--|-[LP])$/.test(token)) continue
    const arg = token.replace(/^--?[\w-]+=/, '').replace(/['"]/g, '').replace(/\\ /g, ' ')
    const isCd = cd
    cd = false
    if (!isCd && !isAbsolute(arg)) continue
    const path = resolve(base, arg)
    if (isCd) base = path
    const dir = isCd || arg.endsWith('/') ? path : dirname(path)
    if (skipCwd && contains(cwd, dir)) continue
    const grant = allowed.find(root => contains(root, dir))
    if (!grant || relative(grant, dir).split(sep).some(part => CHIP_SKIP_DIRS.has(part))) continue
    roots.set(dir, grant)
  }
  if (!skipCwd) roots.set(cwd, cwd)
  return roots
}

interface ChipDirectory {
  dir: string
  canonical: string
  depth: number
}

/** 展示专用：分层遍历，优先显式目标。只比较有基线的文件和确认原本不存在的路径。 */
export async function startBashChipObservation(
  command: string, cwd: string, additionalDirectories: readonly string[], skipCwd = false,
): Promise<() => Promise<string[]>> {
  const roots: ChipDirectory[] = []
  const before: FileSnapshot = new Map()
  const listed = new Set<string>()
  const existing = new Set<string>()
  const deadline = Date.now() + DEFAULT_BUDGET_MS
  for (const [dir, grant] of chipRoots(command, resolve(cwd), additionalDirectories, skipCwd)) {
    if (Date.now() >= deadline) break
    if (!(await lstat(grant).catch(() => null))?.isDirectory()) continue
    const canonical = await realpath(grant).catch(() => null)
    if (canonical) roots.push({ dir, canonical: join(canonical, relative(grant, dir)), depth: 0 })
  }

  async function scan(until: number, baseline: boolean) {
    const changed: string[] = []
    const queue = roots.slice()
    const visited = new Set<string>()
    let remaining = DEFAULT_MAX_FILES
    for (const { dir, canonical, depth } of queue) {
      if (remaining <= 0 || Date.now() >= until) break
      if (visited.has(dir)) continue
      visited.add(dir)
      // 每侧重新核对真实路径，防止执行期间目录被替换为指向授权区外的链接。
      const actual = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
        // 目标父目录也可能由命令新建；权限错误和超时不能当作原本不存在。
        if (baseline && error.code === 'ENOENT') listed.add(dir)
        return null
      })
      if (actual !== canonical) continue
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
      if (!entries) continue
      const addedDir = !baseline && listed.has(dirname(dir)) && !existing.has(dir)
      const files: string[] = []
      for (const entry of entries) {
        if (--remaining < 0 || Date.now() >= until) break
        const path = join(dir, entry.name)
        if (baseline) existing.add(path)
        if (entry.isDirectory() && depth < 32 && !CHIP_SKIP_DIRS.has(entry.name)) {
          queue.push({ dir: path, canonical: join(canonical, entry.name), depth: depth + 1 })
        } else if (entry.isFile()) files.push(path)
      }
      // 只有完整枚举过的目录才能证明新增；截断、不可读、stat 失败均不能推断为新增。
      if ((baseline && remaining >= 0 && Date.now() < until) || addedDir) listed.add(dir)
      for (let i = 0; i < files.length && Date.now() < until; i += 32) {
        await Promise.all(files.slice(i, i + 32).map(async path => {
          const info = await lstat(path).catch(() => null)
          if (!info?.isFile()) return
          const { size, mtimeMs } = info
          if (baseline) before.set(path, { size, mtimeMs })
          else {
            const prev = before.get(path)
            if (prev ? prev.size !== size || prev.mtimeMs !== mtimeMs : listed.has(dir) && !existing.has(path)) {
              changed.push(path)
            }
          }
        }))
      }
    }
    return changed
  }
  await scan(deadline, true)
  return () => scan(Date.now() + DEFAULT_BUDGET_MS, false)
}
