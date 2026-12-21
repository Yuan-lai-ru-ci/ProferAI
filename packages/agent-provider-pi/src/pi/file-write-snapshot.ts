/** Bash 执行期间观察普通文件。默认只取元数据，托管宿主可为 Shadow 历史额外获取有界的文件内容。 */
import { createHash } from 'node:crypto'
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

// ---------------------------------------------------------------------------
// Bash chip 观察：只跟踪命令里明确写入的目标
// ---------------------------------------------------------------------------
//
// 以前每条 Bash 命令都会对整个 cwd 做前后快照：命令执行期间仓库里任何文件被别处
// （用户编辑、另一个会话、构建进程、系统后台）改动，都会被算到这次调用头上；
// 只读命令（cat / rg / git status / 测试运行）也会冒出一长串「改动文件」。
// 现在只有命令里出现明确的写入语法（重定向、tee / touch / cp / mv / sed -i 等）才观察，
// 并且只观察这些语法指向的具体目标；没有写入目标的只读命令直接不观察。

interface ShellToken { op?: string; word?: string }

const SHELL_CONTROL_OPS = new Set([';', '&&', '||', '|', '&', '(', ')', '\n'])

function readRedirectOperator(s: string, i: number): { op: string; next: number } {
  if (s[i] === '<') {
    if (s[i + 1] === '<') return s[i + 2] === '<' ? { op: '<<<', next: i + 3 } : { op: '<<', next: i + 2 }
    return { op: '<', next: i + 1 }
  }
  if (s[i + 1] === '>') return { op: '>>', next: i + 2 }
  if (s[i + 1] === '|') return { op: '>|', next: i + 2 }
  if (s[i + 1] === '&') return { op: '>&', next: i + 2 }
  return { op: '>', next: i + 1 }
}

/**
 * 最小 shell 词法：保留控制符与重定向，去掉引号/转义。
 * 遇到 heredoc（`<<`）就停止：正文是数据不是命令，解析进去只会制造假目标。
 */
function tokenizeShell(command: string): ShellToken[] {
  const s = command.slice(0, 65536)
  const tokens: ShellToken[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || ch === '&' || ch === '|') {
      const two = s.slice(i, i + 2)
      if (two === '&&' || two === '||') { tokens.push({ op: two }); i += 2; continue }
      if (ch === '&' && s[i + 1] === '>') {
        if (s[i + 2] === '>') { tokens.push({ op: '&>>' }); i += 3; continue }
        tokens.push({ op: '&>' }); i += 2; continue
      }
      tokens.push({ op: ch }); i++; continue
    }
    if (ch === '>' || ch === '<') {
      const { op, next } = readRedirectOperator(s, i)
      if (op === '<<') break
      tokens.push({ op }); i = next; continue
    }
    let word = ''
    let digitsOnly = true
    while (i < s.length) {
      const c = s[i]!
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>' || c === '(' || c === ')') break
      if (c === "'") {
        const end = s.indexOf("'", i + 1)
        const stop = end === -1 ? s.length : end
        word += s.slice(i + 1, stop); digitsOnly = false; i = stop + 1; continue
      }
      if (c === '"') {
        i++
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1]!)) { word += s[i + 1]; i += 2; continue }
          word += s[i]; i++
        }
        i++
        digitsOnly = false
        continue
      }
      if (c === '\\' && i + 1 < s.length) { word += s[i + 1]; digitsOnly = false; i += 2; continue }
      if (c < '0' || c > '9') digitsOnly = false
      word += c; i++
    }
    // `2>` / `2>>` / `2>&1` 这类 fd 前缀重定向
    if (digitsOnly && word && (s[i] === '>' || s[i] === '<')) {
      const { op, next } = readRedirectOperator(s, i)
      if (op === '<<') break
      tokens.push({ op: `${word}${op}` }); i = next; continue
    }
    if (word) tokens.push({ word })
  }
  return tokens
}

type ChipTargetKind = 'file' | 'dir' | 'auto'

interface ChipTarget {
  path: string
  kind: ChipTargetKind
}

interface ChipObservationPlan {
  targets: ChipTarget[]
  /** 命令有写入意图但没有可解析目标时，回退扫描的目录（cd 后的基准或 cwd）。 */
  fallback: string[]
}

const SHELL_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'builtin', 'nice', 'timeout'])
const GIT_WRITE_SUBCOMMANDS = new Set([
  'checkout', 'switch', 'restore', 'reset', 'stash', 'apply', 'clean', 'pull', 'merge', 'rebase', 'cherry-pick', 'mv', 'rm',
])
const GIT_READ_ONLY_STASH = new Set(['list', 'show'])
const PACKAGE_WRITE_SUBCOMMANDS = new Set(['install', 'i', 'add', 'remove', 'uninstall', 'update', 'upgrade', 'link', 'patch'])

function shellBaseName(word: string): string {
  const slash = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'))
  return slash === -1 ? word : word.slice(slash + 1)
}

function nonOptionArgs(args: readonly string[]): string[] {
  return args.filter(arg => !arg.startsWith('-'))
}

function resolveChipTarget(word: string, base: string): { path: string; kind: ChipTargetKind } | undefined {
  const value = word.trim()
  if (!value || value === '-' || value.startsWith('&') || value.startsWith('/dev/')) return undefined
  const glob = value.search(/[*?[{]/)
  if (glob !== -1) {
    const prefix = value.slice(0, glob)
    const slash = prefix.lastIndexOf('/')
    const dir = slash === -1 ? base : resolve(base, prefix.slice(0, slash) || '/')
    return { path: dir, kind: 'dir' }
  }
  if (value.endsWith('/')) return { path: resolve(base, value), kind: 'dir' }
  return { path: resolve(base, value), kind: 'auto' }
}

/** 从命令文本里提取明确的写入目标；只读命令返回空计划。 */
function planBashChipTargets(
  command: string,
  cwd: string,
  additionalDirectories: readonly string[],
  skipCwd: boolean,
): ChipObservationPlan {
  const tokens = tokenizeShell(command)
  const allowed = [cwd, ...additionalDirectories.filter(isAbsolute).map(path => resolve(path))]
  const targets = new Map<string, ChipTarget>()
  const fallback = new Set<string>()
  let base = cwd

  const record = (raw: string, kind: ChipTargetKind): void => {
    const resolved = resolveChipTarget(raw, base)
    if (!resolved) return
    const finalKind: ChipTargetKind = resolved.kind === 'dir' ? 'dir' : kind
    const existing = targets.get(resolved.path)
    if (!existing || (existing.kind === 'auto' && finalKind !== 'auto')) {
      targets.set(resolved.path, { path: resolved.path, kind: finalKind })
    }
  }
  const recordMany = (words: readonly string[], kind: ChipTargetKind): void => {
    for (const word of words) record(word, kind)
  }

  // 把 token 流切成简单命令：{ words, redirects }
  const segments: Array<{ words: string[]; redirects: string[] }> = []
  let current: { words: string[]; redirects: string[] } = { words: [], redirects: [] }
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.word !== undefined) { current.words.push(token.word); continue }
    const op = token.op
    if (op === undefined) continue
    if (SHELL_CONTROL_OPS.has(op)) {
      if (current.words.length || current.redirects.length) segments.push(current)
      current = { words: [], redirects: [] }
      continue
    }
    // 重定向操作符：吃掉紧随其后的目标词
    const next = tokens[index + 1]
    if (next?.word === undefined) continue
    index++
    if (op.endsWith('>&')) continue // fd 复制（2>&1 / >&2）
    if (/^(?:\d*<<<|\d*<|\d*<<)$/.test(op)) continue // 输入重定向
    if (/^(?:\d*>>?\|?|&>>?)$/.test(op)) current.redirects.push(next.word)
  }
  if (current.words.length || current.redirects.length) segments.push(current)

  for (const segment of segments) {
    const words = segment.words
    // 重定向目标总是文件
    recordMany(segment.redirects, 'file')
    // 跳过前置环境变量赋值与 sudo / env / timeout 之类的包装
    let index = 0
    while (index < words.length) {
      const word = words[index]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index++; continue }
      const name = shellBaseName(word)
      if (!SHELL_WRAPPERS.has(name)) break
      index++
      while (index < words.length && (words[index]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!))) index++
      if ((name === 'nice' || name === 'timeout') && index < words.length && /^[0-9.]+[smhd]?$/.test(words[index]!)) index++
    }
    if (index >= words.length) continue
    const commandName = shellBaseName(words[index]!)
    const args = words.slice(index + 1)

    if (commandName === 'cd') {
      const dir = args.find(arg => !arg.startsWith('-'))
      if (dir) base = resolve(base, dir)
      continue
    }
    if (commandName === 'tee' || commandName === 'touch' || commandName === 'truncate') {
      recordMany(nonOptionArgs(args), 'file')
      continue
    }
    if (commandName === 'mkdir') {
      recordMany(nonOptionArgs(args), 'dir')
      continue
    }
    if (commandName === 'ln') {
      const dirIndex = args.indexOf('-t')
      if (dirIndex !== -1 && args[dirIndex + 1]) { record(args[dirIndex + 1]!, 'dir'); continue }
      const positional = nonOptionArgs(args)
      const link = positional[positional.length - 1]
      if (link) record(link, 'file')
      continue
    }
    if (commandName === 'cp' || commandName === 'mv' || commandName === 'install') {
      const dirIndex = args.indexOf('-t')
      const longDir = args.find(arg => arg.startsWith('--target-directory='))
      if (dirIndex !== -1 && args[dirIndex + 1]) { record(args[dirIndex + 1]!, 'dir'); continue }
      if (longDir) { record(longDir.slice('--target-directory='.length), 'dir'); continue }
      const positional = nonOptionArgs(args)
      const dest = positional[positional.length - 1]
      if (dest) record(dest, 'auto')
      continue
    }
    if (commandName === 'dd') {
      for (const arg of args) if (arg.startsWith('of=')) record(arg.slice(3), 'file')
      continue
    }
    if (commandName === 'sed' || commandName === 'perl' || commandName === 'awk' || commandName === 'gawk') {
      const inPlace = args.some(arg => /^-[a-zA-Z]*i/.test(arg) || arg === '--in-place' || arg.startsWith('--in-place=') || arg === 'inplace')
      if (!inPlace) continue
      const positional = nonOptionArgs(args)
      // sed 的第一个非选项参数是脚本（s/a/b/），不是文件
      const files = commandName === 'sed' && !args.includes('-e') && !args.includes('-f') ? positional.slice(1) : positional
      recordMany(files, 'file')
      continue
    }
    if (commandName === 'git') {
      // 跳过 git 全局选项（含 -C <dir> / -c <k=v>）找到子命令
      let subIndex = 0
      while (subIndex < args.length) {
        const arg = args[subIndex]!
        if (arg === '-C' || arg === '-c') { subIndex += 2; continue }
        if (arg.startsWith('-')) { subIndex++; continue }
        break
      }
      const sub = subIndex < args.length ? args[subIndex]! : ''
      if (!GIT_WRITE_SUBCOMMANDS.has(sub)) continue
      const rest = args.slice(subIndex + 1)
      if (sub === 'stash' && rest.some(arg => GIT_READ_ONLY_STASH.has(arg)) && !rest.includes('-p')) continue
      const dashIndex = rest.indexOf('--')
      if (dashIndex !== -1) {
        const paths = rest.slice(dashIndex + 1)
        if (paths.length) recordMany(paths, 'auto')
        else fallback.add(base)
        continue
      }
      // checkout / switch 带 -b/-c 是建分支，不带 -- 时是切分支：都不指向具体路径
      if ((sub === 'checkout' || sub === 'switch') && rest.some(arg => /^-[bBcC]$/.test(arg))) continue
      if (sub === 'checkout' || sub === 'switch') { fallback.add(base); continue }
      if (sub === 'restore' || sub === 'mv' || sub === 'rm') {
        const paths = nonOptionArgs(rest)
        if (paths.length) recordMany(paths, 'auto')
        else fallback.add(base)
        continue
      }
      fallback.add(base)
      continue
    }
    if (commandName === 'patch') { fallback.add(base); continue }
    if (commandName === 'prettier' || commandName === 'eslint') {
      const writes = commandName === 'prettier' ? args.some(arg => arg === '--write' || arg === '-w') : args.includes('--fix')
      if (!writes) continue
      const files = nonOptionArgs(args)
      if (files.length) recordMany(files, 'auto')
      else fallback.add(base)
      continue
    }
    if (commandName === 'rustfmt' || commandName === 'gofmt' || commandName === 'gofumpt') {
      const files = nonOptionArgs(args)
      if (files.length) recordMany(files, 'auto')
      else fallback.add(base)
      continue
    }
    if (commandName === 'cargo' && args[0] === 'fmt') {
      const files = nonOptionArgs(args.slice(1))
      if (files.length) recordMany(files, 'auto')
      else fallback.add(base)
      continue
    }
    if (commandName === 'go' && args[0] === 'fmt') { fallback.add(base); continue }
    if (commandName === 'bun' || commandName === 'npm' || commandName === 'pnpm' || commandName === 'yarn') {
      const sub = args.find(arg => !arg.startsWith('-'))
      if (sub && PACKAGE_WRITE_SUBCOMMANDS.has(sub)) fallback.add(base)
      continue
    }
  }

  const grantFor = (path: string): string | undefined => {
    if (skipCwd && contains(cwd, path)) return undefined
    const grant = allowed.find(root => contains(root, path))
    if (!grant) return undefined
    if (relative(grant, path).split(sep).some(part => CHIP_SKIP_DIRS.has(part))) return undefined
    return grant
  }

  const inside = [...targets.values()].filter(target => !!grantFor(target.path))
  const fallbackDirs: string[] = []
  for (const dir of fallback) {
    if (grantFor(dir) && !fallbackDirs.includes(dir)) fallbackDirs.push(dir)
  }
  return { targets: inside, fallback: fallbackDirs }
}

interface ChipDirectory {
  dir: string
  canonical: string
  depth: number
  /** 显式写入目标目录：新建时其中的文件都归这次调用；回退目录仍要基线证明。 */
  trusted: boolean
}

interface ChipFileBaseline {
  size: number
  mtimeMs: number
  hash?: string
}

const CHIP_HASH_MAX_BYTES = 4 * 1024 * 1024

async function hashChipFile(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > CHIP_HASH_MAX_BYTES) return undefined
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) return undefined
      const bytes = Buffer.alloc(info.size)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== info.size) return undefined
      return createHash('sha1').update(bytes).digest('hex')
    } finally { await file.close() }
  } catch { return undefined }
}

/** 展示专用：只观察命令明确写入的目标；只读命令不观察。 */
export async function startBashChipObservation(
  command: string, cwd: string, additionalDirectories: readonly string[], skipCwd = false,
): Promise<() => Promise<string[]>> {
  const resolvedCwd = resolve(cwd)
  const plan = planBashChipTargets(command, resolvedCwd, additionalDirectories, skipCwd)
  if (plan.targets.length === 0 && plan.fallback.length === 0) return async () => []

  const allowed = [resolvedCwd, ...additionalDirectories.filter(isAbsolute).map(path => resolve(path))]
  const roots: ChipDirectory[] = []
  const fileBefore = new Map<string, { canonical: string; entry: ChipFileBaseline | null }>()
  const before: FileSnapshot = new Map()
  const listed = new Set<string>()
  const existing = new Set<string>()
  const deadline = Date.now() + DEFAULT_BUDGET_MS

  const rootFor = async (dir: string, trusted: boolean): Promise<ChipDirectory | undefined> => {
    if (Date.now() >= deadline) return undefined
    const grant = allowed.find(root => contains(root, dir))
    if (!grant) return undefined
    const canonicalGrant = await realpath(grant).catch(() => null)
    if (!canonicalGrant) return undefined
    return { dir, canonical: join(canonicalGrant, relative(grant, dir)), depth: 0, trusted }
  }

  for (const target of plan.targets) {
    const grant = allowed.find(root => contains(root, target.path))
    if (!grant) continue
    const info = await lstat(target.path).catch(() => null)
    const treatAsDir = target.kind === 'dir' || (target.kind === 'auto' && info?.isDirectory())
    if (treatAsDir) {
      if (info?.isDirectory()) existing.add(target.path)
      const root = await rootFor(target.path, true)
      if (root) roots.push(root)
      continue
    }
    if (target.kind === 'file' && info?.isDirectory()) continue
    const canonicalGrant = await realpath(grant).catch(() => null)
    if (!canonicalGrant) continue
    fileBefore.set(target.path, {
      canonical: join(canonicalGrant, relative(grant, target.path)),
      entry: info?.isFile()
        ? { size: info.size, mtimeMs: info.mtimeMs, hash: await hashChipFile(target.path) }
        : null,
    })
  }
  for (const dir of plan.fallback) {
    const root = await rootFor(dir, false)
    if (root) roots.push(root)
  }

  async function scan(until: number, baseline: boolean) {
    const changed: string[] = []
    const queue = roots.slice()
    const visited = new Set<string>()
    let remaining = DEFAULT_MAX_FILES
    for (const { dir, canonical, depth, trusted } of queue) {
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
      const addedDir = !baseline && (trusted ? !existing.has(dir) : listed.has(dirname(dir)) && !existing.has(dir))
      const files: string[] = []
      for (const entry of entries) {
        if (--remaining < 0 || Date.now() >= until) break
        const path = join(dir, entry.name)
        if (baseline) existing.add(path)
        if (entry.isDirectory() && depth < 32 && !CHIP_SKIP_DIRS.has(entry.name)) {
          queue.push({ dir: path, canonical: join(canonical, entry.name), depth: depth + 1, trusted })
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

  // auto 目标在命令期间才被建成目录（如 `cp -r src newdir`）：目录里的文件都是这次新建的。
  async function collectNewFiles(dir: string, canonical: string, budget: { remaining: number }, depth = 0): Promise<string[]> {
    if (budget.remaining <= 0 || depth > 8) return []
    if (await realpath(dir).catch(() => null) !== canonical) return []
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
    if (!entries) return []
    const found: string[] = []
    for (const entry of entries) {
      if (budget.remaining <= 0) break
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (CHIP_SKIP_DIRS.has(entry.name)) continue
        found.push(...await collectNewFiles(path, join(canonical, entry.name), budget, depth + 1))
      } else if (entry.isFile()) {
        budget.remaining--
        found.push(path)
      }
    }
    return found
  }

  return async () => {
    const changed = await scan(Date.now() + DEFAULT_BUDGET_MS, false)
    const budget = { remaining: 2000 }
    for (const [path, { canonical, entry }] of fileBefore) {
      const info = await lstat(path).catch(() => null)
      if (!info?.isFile()) {
        if (!entry && info?.isDirectory()) changed.push(...await collectNewFiles(path, canonical, budget))
        continue
      }
      if (await realpath(path).catch(() => null) !== canonical) continue
      if (!entry) { changed.push(path); continue }
      if (entry.size === info.size && entry.mtimeMs === info.mtimeMs) continue
      // 只改了 mtime / 大小相同（touch、重写同内容）不算改动：必须内容真的变了。
      const hash = await hashChipFile(path)
      if (!entry.hash || !hash || entry.hash !== hash) changed.push(path)
    }
    return changed
  }
}
