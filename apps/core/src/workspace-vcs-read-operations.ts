import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { WorkspaceWorktreeRepo } from '@profer/shared'
import { assertResourcePath, coreWorkspaceDirectory, type CoreResourceOperationContext } from './resource-paths'
import { executeCoreWorkspaceVcsOperation } from './workspace-vcs-operations'

export const CORE_WORKSPACE_VCS_READ_OPERATIONS = ['getWorkspaceVcsStatus', 'getWorkspaceVcsDiff'] as const
const MAX_DIFF_BYTES = 2_000_000
function git(repoPath: string, args: string[], maxBuffer = MAX_DIFF_BYTES): string {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', repoPath, ...args], {
      encoding: 'utf8', timeout: 15_000, maxBuffer, windowsHide: true,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const detail = error && typeof error === 'object' && 'status' in error ? `exit:${String(error.status)}` : 'unavailable'
    throw new Error(`WORKSPACE_VCS_READ_FAILED:${detail}`)
  }
}
function ownedRepo(context: CoreResourceOperationContext, slug: unknown, repoPath: unknown): { repo: WorkspaceWorktreeRepo; directory: string } {
  if (typeof repoPath !== 'string' || !repoPath) throw new Error('INVALID_DOMAIN_REQUEST')
  const { directory, workspace } = coreWorkspaceDirectory(context, slug)
  const result = { root: workspace.storageMode === 'project' ? dirname(directory) : directory, directory }
  const repo = executeCoreWorkspaceVcsOperation(context, 'getWorktreeRepos', [slug]).find(item => item.repoPath === repoPath)
  if (!repo) throw new Error('WORKSPACE_VCS_REPO_NOT_REGISTERED')
  const rel = relative(result.root, repo.repoPath)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  assertResourcePath(repo.repoPath)
  const gitDir = lstatSync(assertResourcePath(join(repo.repoPath, '.git')))
  if (!gitDir.isDirectory()) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  for (const entry of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (existsSync(assertResourcePath(join(repo.repoPath, '.git', entry)))) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  }
  const config = assertResourcePath(join(repo.repoPath, '.git', 'config'))
  if (!lstatSync(config).isFile()) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  const names = git(repo.repoPath, ['config', '--file', config, '--no-includes', '--null', '--name-only', '--list'], 256 * 1024)
  if (names.split('\0').some(key => /^(filter\.|include\.|includeif\.|diff\.|remote\..*\.promisor$|extensions\.(?:worktreeconfig|partialclone)$|core\.(?:worktree|hookspath|fsmonitor|attributesfile)$)/i.test(key))) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  const stat = lstatSync(repo.repoPath)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('WORKSPACE_VCS_REPO_UNSAFE')
  return { repo, directory: result.directory }
}
export function executeCoreWorkspaceVcsReadOperation(context: CoreResourceOperationContext, operation: string, args: unknown[]): unknown {
  const { repo } = ownedRepo(context, args[0], args[1])
  if (operation === 'getWorkspaceVcsStatus') {
    const output = git(repo.repoPath, ['status', '--porcelain=v1', '--branch', '--ignore-submodules=all', '--untracked-files=all'], 256 * 1024)
    return { repoPath: repo.repoPath, name: repo.name, status: output, branch: git(repo.repoPath, ['branch', '--show-current'], 16 * 1024).trim() || null }
  }
  if (operation === 'getWorkspaceVcsDiff') {
    const options = args[2] === undefined ? {} : args[2]
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('INVALID_DOMAIN_REQUEST')
    const input = options as Record<string, unknown>
    if (Object.keys(input).some(key => key !== 'staged' && key !== 'path') || (input.staged !== undefined && typeof input.staged !== 'boolean')) throw new Error('INVALID_DOMAIN_REQUEST')
    const staged = input.staged === true
    const path = input.path
    if (path !== undefined && (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || path.includes('\\') || path.includes(':') || path.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('INVALID_DOMAIN_REQUEST')
    const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', ...(staged ? ['--cached'] : []), '--', ...(path ? [path] : [])]
    const diff = git(repo.repoPath, diffArgs)
    return { repoPath: repo.repoPath, name: repo.name, staged, ...(path ? { path } : {}), diff, truncated: Buffer.byteLength(diff) >= MAX_DIFF_BYTES }
  }
  throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
}
