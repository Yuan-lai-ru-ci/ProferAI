import { constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { SkillFileContent, SkillFileNode, WorkspaceMemorySummary } from '@profer/shared'
import { assertResourcePath, coreWorkspaceDirectory, type CoreResourceOperationContext } from './resource-paths'
import { searchMemoryArchive } from './memory-archive-search'
import { syncDirectoryBestEffortSync } from '../../../packages/session-store/src/atomic-write'

const MAX_FILE_BYTES = 2_000_000
function markdownPath(root: string, input: unknown): string {
  if (typeof input !== 'string' || input.length > 4096 || input.includes('\\') || input.includes('\0') || !/\.md$/i.test(input)
    || input.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) throw new Error('INVALID_DOMAIN_REQUEST')
  return assertResourcePath(join(root, input))
}
function fileStat(path: string) {
  assertResourcePath(path)
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
function entries(root: string, prefix = '', depth = 0): SkillFileNode[] {
  const dir = assertResourcePath(join(root, prefix)), st = fileStat(dir)
  if (!st) return []
  if (!st.isDirectory() || depth > 20) throw new Error('WORKSPACE_MEMORY_INCOMPLETE')
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((item): SkillFileNode[] => {
    if (item.name.startsWith('.')) return []
    const relativePath = prefix ? `${prefix}/${item.name}` : item.name
    if (item.isSymbolicLink()) throw new Error('WORKSPACE_MEMORY_INCOMPLETE')
    if (item.isDirectory()) return [{ name: item.name, relativePath, type: 'directory', size: 0, children: entries(root, relativePath, depth + 1) }]
    if (!/\.md$/i.test(item.name)) return []
    const path = markdownPath(root, relativePath), checked = fileStat(path)
    if (!checked?.isFile()) throw new Error('WORKSPACE_MEMORY_INCOMPLETE')
    return [{ name: item.name, relativePath, type: 'file', size: checked.size }]
  })
}
function read(path: string): string | null {
  const stat = fileStat(path)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error('WORKSPACE_MEMORY_UNREADABLE')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try { return readFileSync(fd, 'utf8') } finally { closeSync(fd) }
}
export function writeCoreWorkspaceText(path: string, value: unknown): void {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_FILE_BYTES) throw new Error('INVALID_DOMAIN_REQUEST')
  const current = fileStat(path)
  if (current && (!current.isFile() || current.nlink !== 1)) throw new Error('WORKSPACE_MEMORY_UNWRITABLE')
  const directory = assertResourcePath(dirname(path))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const tmp = join(directory, `.profer-memory-${randomUUID()}.tmp`)
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    try { writeFileSync(fd, value, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, assertResourcePath(path))
  } finally { if (existsSync(tmp)) unlinkSync(tmp) }
  syncDirectoryBestEffortSync(directory)
}
export const CORE_WORKSPACE_MEMORY_OPERATIONS = [
  'getWorkspaceMemorySummary', 'getWorkspaceProfileContent', 'saveWorkspaceProfileContent',
  'listWorkspaceAutoMemoryFiles', 'readWorkspaceAutoMemoryFile', 'writeWorkspaceAutoMemoryFile',
  'listWorkspaceMemoryArchiveFiles', 'readWorkspaceMemoryArchiveFile', 'writeWorkspaceMemoryArchiveFile', 'searchWorkspaceMemoryArchive',
] as const
export function executeCoreWorkspaceMemoryOperation(context: CoreResourceOperationContext, operation: string, args: unknown[]): unknown {
  const { workspace, directory } = coreWorkspaceDirectory(context, args[0])
  const project = workspace.storageMode === 'project'
  const profile = assertResourcePath(join(directory, project ? 'profile.md' : 'workspace-profile.md'))
  const auto = assertResourcePath(join(directory, project ? 'memory' : '.profer/memory'))
  const archive = assertResourcePath(join(directory, 'workspace-files/.context/memory-archive'))
  const memory = operation.includes('Archive') ? archive : auto
  switch (operation) {
    case 'getWorkspaceProfileContent': {
      const content = read(profile) ?? ''
      return { relativePath: project ? 'profile.md' : 'workspace-profile.md', content, isText: true, size: Buffer.byteLength(content) } satisfies SkillFileContent
    }
    case 'saveWorkspaceProfileContent': writeCoreWorkspaceText(profile, args[1]); return
    case 'listWorkspaceAutoMemoryFiles': case 'listWorkspaceMemoryArchiveFiles': return entries(memory)
    case 'readWorkspaceAutoMemoryFile': case 'readWorkspaceMemoryArchiveFile': {
      const path = markdownPath(memory, args[1]), content = read(path)
      if (content === null && !(memory === auto && args[1] === 'MEMORY.md')) throw new Error('WORKSPACE_MEMORY_NOT_FOUND')
      return { relativePath: args[1] as string, content: content ?? '', isText: true, size: Buffer.byteLength(content ?? '') } satisfies SkillFileContent
    }
    case 'writeWorkspaceAutoMemoryFile': case 'writeWorkspaceMemoryArchiveFile': writeCoreWorkspaceText(markdownPath(memory, args[1]), args[2]); return
    case 'searchWorkspaceMemoryArchive': {
      if (typeof args[1] !== 'string' || args[1].length > 512 || (args[2] !== undefined && (!Number.isInteger(args[2]) || Number(args[2]) < 1 || Number(args[2]) > 50))) throw new Error('INVALID_DOMAIN_REQUEST')
      entries(auto); entries(archive) // Fail closed on unsafe topic paths before passing roots to the indexer.
      const active = existsSync(auto) ? searchMemoryArchive(auto, args[1], 50) : []
      const historical = existsSync(archive) ? searchMemoryArchive(archive, args[1], 50) : []
      const currentPaths = new Set(active.map(hit => hit.relativePath))
      return [...active, ...historical.filter(hit => !currentPaths.has(hit.relativePath))].slice(0, Number(args[2] ?? 20))
    }
    case 'getWorkspaceMemorySummary': {
      const st = fileStat(profile)
      if (st && !st.isFile()) throw new Error('WORKSPACE_MEMORY_UNREADABLE')
      let fileCount = 0, totalSize = 0, updatedAt = 0
      function count(nodes: SkillFileNode[]): void {
        for (const item of nodes) if (item.children) count(item.children)
        else { fileCount++; totalSize += item.size ?? 0; updatedAt = Math.max(updatedAt, fileStat(markdownPath(auto, item.relativePath))?.mtimeMs ?? 0) }
      }
      count(entries(auto))
      return { workspaceProfile: { exists: !!st, path: profile, size: st?.size ?? 0, updatedAt: st?.mtimeMs }, autoMemory: { directory: auto, indexExists: fileStat(join(auto, 'MEMORY.md'))?.isFile() ?? false, fileCount, totalSize, updatedAt: updatedAt || undefined, memoryArchivePath: archive } } satisfies WorkspaceMemorySummary
    }
    default: throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
  }
}
