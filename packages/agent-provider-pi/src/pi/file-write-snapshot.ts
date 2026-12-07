/** Bash 执行期间观察普通文件。默认只取元数据，托管宿主可为 Shadow 历史额外获取有界的文件内容。 */
import { constants } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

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
