import { readdirSync, lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { WorkspaceWorktreeRepo } from '@profer/shared'
import { assertResourcePath, coreWorkspaceDirectory, readResourceObject, type CoreResourceOperationContext } from './resource-paths'
import { writeCoreWorkspaceText } from './workspace-memory-operations'

export const CORE_WORKSPACE_VCS_OPERATIONS = ['getWorktreeRepos', 'addWorktreeRepo', 'removeWorktreeRepo'] as const

/** Authorize repository paths against workspace ownership, not a caller-supplied arbitrary Git root. */
export function executeCoreWorkspaceVcsOperation(context: CoreResourceOperationContext, operation: string, args: unknown[]): WorkspaceWorktreeRepo[] {
  const { workspace, directory } = coreWorkspaceDirectory(context, args[0])
  const root = assertResourcePath(workspace.storageMode === 'project' ? dirname(directory) : directory)
  const registry = assertResourcePath(join(directory, 'core-worktree-repos.json'))
  const repoRoots = new Set<string>()
  let visited = 0
  function discover(path: string, depth: number): void {
    if (++visited > 2048) throw new Error('WORKSPACE_VCS_SCAN_LIMIT')
    const entries = readdirSync(assertResourcePath(path), { withFileTypes: true })
    if (entries.some(item => item.name === '.git' && (item.isDirectory() || item.isFile()))) repoRoots.add(path)
    if (!depth) return
    for (const item of entries) if (item.isDirectory() && !item.name.startsWith('.') && !['node_modules', 'dist', 'build'].includes(item.name)) discover(join(path, item.name), depth - 1)
  }
  const config = readResourceObject(registry)
  if (config && (config.version !== 1 || !Array.isArray(config.repositories))) throw new Error('WORKSPACE_VCS_REGISTRY_INVALID')
  let repositories = ((config?.repositories ?? []) as WorkspaceWorktreeRepo[]).map(item => {
    if (!item || typeof item.repoPath !== 'string' || typeof item.name !== 'string' || typeof item.worktreesPath !== 'string') throw new Error('WORKSPACE_VCS_REGISTRY_INVALID')
    return item
  })
  discover(root, 2)
  if (operation === 'addWorktreeRepo') {
    const input = args[1] as WorkspaceWorktreeRepo | undefined
    if (!input || typeof input.repoPath !== 'string' || !repoRoots.has(input.repoPath)
      || typeof input.name !== 'string' || !input.name || input.name.length > 160 || typeof input.worktreesPath !== 'string'
      || (input.priority !== undefined && !Number.isSafeInteger(input.priority))) throw new Error('INVALID_DOMAIN_REQUEST')
    const worktrees = join(directory, 'worktrees')
    if (input.worktreesPath && input.worktreesPath !== worktrees) throw new Error('WORKSPACE_VCS_PATH_OUTSIDE_OWNER')
    assertResourcePath(input.repoPath)
    if (!lstatSync(input.repoPath).isDirectory()) throw new Error('WORKSPACE_VCS_PATH_OUTSIDE_OWNER')
    repositories = repositories.filter(item => item.repoPath !== input.repoPath)
    repositories.push({ repoPath: input.repoPath, name: input.name, worktreesPath: input.worktreesPath, ...(input.priority !== undefined ? { priority: input.priority } : {}) })
  } else if (operation === 'removeWorktreeRepo') {
    if (typeof args[1] !== 'string') throw new Error('INVALID_DOMAIN_REQUEST')
    repositories = repositories.filter(item => item.repoPath !== args[1])
  } else if (operation !== 'getWorktreeRepos') throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
  if (operation !== 'getWorktreeRepos') writeCoreWorkspaceText(registry, JSON.stringify({ version: 1, repositories }))
  const byPath = new Map([...repoRoots].map(path => [path, { name: basename(path), repoPath: path, worktreesPath: '', priority: 1 } as WorkspaceWorktreeRepo]))
  for (const item of repositories) if (repoRoots.has(item.repoPath)) byPath.set(item.repoPath, item)
  return [...byPath.values()].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99) || a.name.localeCompare(b.name))
}
