/**
 * TUI 输入的 @ 文件路径补全。
 *
 * 设计边界：
 * - 只在编辑器光标前的单个 token 以 `@` 开头时提供候选，不吞掉其它文本。
 * - 候选来自当前工作目录（`cwd`）的浅层遍历，跳过 node_modules/.git 等噪声目录，
 *   只做路径补全，不读取文件内容，也不扩大模型可见范围。
 * - 不依赖 `fd` 可执行文件，避免打包产物在缺少该工具的机器上退化。
 */
import { readdirSync, type Dirent } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fuzzyFilter, type AutocompleteItem, type AutocompleteProvider, type AutocompleteSuggestions } from '@earendil-works/pi-tui'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo', '.cache', '__pycache__'])
const MAX_DEPTH = 3
const MAX_FILES = 400
const MAX_SUGGESTIONS = 30

export interface PathCompletionOptions {
  /** 工作区根目录；缺省用 process.cwd()。 */
  cwd?: string
  /** 最多返回的候选数（默认 30）。 */
  limit?: number
}

type Entry = { path: string; isDir: boolean }

function displayPath(root: string, full: string): string {
  return relative(root, full).split(sep).join('/')
}

/** 浅层遍历目录，按名称排序、限制总量与深度，避免大仓库卡住输入。 */
export function listWorkspaceEntries(root: string, maxFiles = MAX_FILES, maxDepth = MAX_DEPTH): Entry[] {
  const entries: Entry[] = []
  const walk = (dir: string, depth: number) => {
    if (entries.length >= maxFiles || depth > maxDepth) return
    let children: Dirent[]
    try { children = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    const dirs: string[] = []
    for (const child of children) {
      const name = child.name
      if (child.isSymbolicLink() || /[\x00-\x1f\x7f-\x9f]/.test(name)) continue
      if (entries.length >= maxFiles) return
      const full = join(dir, name)
      const isDir = child.isDirectory()
      if (isDir && SKIP_DIRS.has(name)) continue
      entries.push({ path: displayPath(root, full), isDir })
      if (isDir) dirs.push(full)
    }
    for (const full of dirs) walk(full, depth + 1)
  }
  walk(root, 1)
  return entries
}

/** 从光标前文本中取出当前 `@` token（不含 @ 本身）；不是 `@` token 时返回 undefined。 */
export function atPrefixAt(textBeforeCursor: string): string | undefined {
  const match = /(?:^|\s)@([^\s]*)$/.exec(textBeforeCursor)
  return match ? match[1] : undefined
}

/** 应用补全：把当前 `@prefix` 替换为 `@value`（目录补 `/` 以便继续补全）。 */
export function applyAtCompletion(lines: string[], cursorLine: number, cursorCol: number, value: string): { lines: string[]; cursorLine: number; cursorCol: number } {
  const line = lines[cursorLine] ?? ''
  const before = line.slice(0, cursorCol)
  const prefix = atPrefixAt(before)
  if (prefix === undefined) return { lines, cursorLine, cursorCol }
  const start = before.length - prefix.length - 1
  const after = line.slice(cursorCol)
  const next = line.slice(0, start) + '@' + value + after
  const nextLines = [...lines]
  nextLines[cursorLine] = next
  return { lines: nextLines, cursorLine, cursorCol: start + 1 + value.length }
}

/** 给 Editor 用的 @ 文件补全提供器：triggerCharacters 只含 `@`，`/` 命令补全仍由现有 provider 负责。 */
export function createAtCompletionProvider(options: PathCompletionOptions = {}): AutocompleteProvider {
  const root = options.cwd ?? process.cwd()
  const limit = options.limit ?? MAX_SUGGESTIONS
  return {
    triggerCharacters: ['@'],
    async getSuggestions(lines, cursorLine, cursorCol, { signal }): Promise<AutocompleteSuggestions | null> {
      if (signal.aborted) return null
      const before = (lines[cursorLine] ?? '').slice(0, cursorCol)
      const prefix = atPrefixAt(before)
      if (prefix === undefined) return null
      const entries = listWorkspaceEntries(root)
      if (signal.aborted) return null
      const candidates = entries.map(entry => ({
        value: entry.isDir ? entry.path + '/' : entry.path,
        label: entry.isDir ? entry.path + '/' : entry.path,
        description: entry.isDir ? '目录' : undefined,
        isDir: entry.isDir,
      }))
      const matched = prefix.endsWith('/')
        ? candidates.filter(item => item.value.startsWith(prefix) && item.value !== prefix)
        : prefix ? fuzzyFilter(candidates, prefix, item => item.value) : candidates
      const items: AutocompleteItem[] = matched.slice(0, limit).map(({ isDir: _isDir, ...item }) => item)
      if (!items.length) return null
      return { items, prefix: '@' + prefix }
    },
    applyCompletion(lines, cursorLine, cursorCol, item) {
      return applyAtCompletion(lines, cursorLine, cursorCol, item.value)
    },
  }
}

export function createInputCompletion(commands: readonly (readonly [string, string])[], busy: () => boolean, options: PathCompletionOptions = {}): AutocompleteProvider {
  const files = createAtCompletionProvider(options)
  const commandsList = commands.map(([value, description]) => ({ value, label: value, description }))
  return {
    triggerCharacters: ['/', '@'],
    async getSuggestions(lines, row, col, request) {
      if (busy() || request.signal.aborted) return null
      const prefix = (lines[row] ?? '').slice(0, col)
      if (atPrefixAt(prefix) !== undefined) return files.getSuggestions(lines, row, col, request)
      if (row !== 0 || !/^\/[a-z]*$/.test(prefix)) return null
      const items = commandsList.filter(item => item.value.startsWith(prefix))
      return items.length ? { items, prefix } : null
    },
    applyCompletion(lines, row, col, item, prefix) {
      if (prefix.startsWith('@')) return applyAtCompletion(lines, row, col, item.value)
      const line = lines[row] ?? ''
      if (row !== 0 || line.slice(0, col) !== prefix) return { lines, cursorLine: row, cursorCol: col }
      const next = [...lines]
      next[row] = item.value + line.slice(col)
      return { lines: next, cursorLine: row, cursorCol: item.value.length }
    },
  }
}
