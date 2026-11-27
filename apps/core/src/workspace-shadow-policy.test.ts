import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AgentWorkspace } from '@profer/shared'
import { WorkspaceShadowRepository, createGitRunner, diffShadowCommits, normalizeShadowRoots } from '@profer/session-store'
import type { CoreConfig } from './config'
import { coreWorkspaceShadowExcludes } from './workspace-shadow-policy'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function findGitPath(): string | null {
  const executable = process.platform === 'win32' ? 'git.exe' : 'git'
  const fromPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
    .map(entry => join(entry, executable)).find(candidate => existsSync(candidate))
  if (fromPath) return fromPath
  const wellKnown = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe']
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']
  return wellKnown.find(candidate => existsSync(candidate)) ?? null
}

const gitPath = findGitPath()

function workspace(overrides: Partial<AgentWorkspace> = {}): AgentWorkspace {
  return { id: 'workspace-shadow-policy', name: 'Demo', slug: 'demo', createdAt: 1, updatedAt: 1, ...overrides }
}

function config(configDir: string): CoreConfig {
  return { host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'agent-workspaces') }
}

test('managed 工作区位于配置根内时，排除集合不包含整个配置根', () => {
  const configDir = join('/tmp', 'profer-config')
  const managed = workspace()
  const primary = join(configDir, 'agent-workspaces', managed.slug)
  const shadowDir = join(configDir, 'workspace-shadow', managed.id)
  const excludes = coreWorkspaceShadowExcludes({ configDir, primary, storageMode: 'managed', shadowDir })
  expect(excludes).not.toContain(configDir)
  expect(excludes).toContain(shadowDir)
  expect(excludes).toContain(join(primary, 'skills'))
  expect(excludes).not.toContain(primary)
})

test('project 工作区位于配置根外时，仍排除整个配置根与项目 .profer', () => {
  const configDir = join('/tmp', 'profer-config')
  const project = workspace({ id: 'workspace-project', slug: 'project', storageMode: 'project', rootPath: join('/work', 'project') })
  const primary = join('/work', 'project')
  const excludes = coreWorkspaceShadowExcludes({ configDir, primary, storageMode: project.storageMode, shadowDir: join(configDir, 'workspace-shadow', project.id) })
  expect(excludes).toContain(configDir)
  expect(excludes).toContain(join(primary, '.profer'))
})

test.skipIf(!gitPath)('managed 工作区真实采集能看到用户文件，并跳过 Profer 私有目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-shadow-policy-')); roots.push(root)
  const cfg = config(join(root, 'config'))
  const managed = workspace()
  const primary = join(cfg.workspaceRoot, managed.slug)
  mkdirSync(primary, { recursive: true })
  mkdirSync(join(primary, 'skills'), { recursive: true })
  writeFileSync(join(primary, 'a.txt'), 'one')
  writeFileSync(join(primary, 'skills', 'profer.txt'), 'one')
  const shadowDir = join(cfg.configDir, 'workspace-shadow', managed.id)
  const repoDir = join(shadowDir, 'repo.git')
  const mirror = await WorkspaceShadowRepository.open({
    workspaceId: managed.id, repoDir, journalPath: join(shadowDir, 'journal.json'), gitPath: gitPath!,
    excludeAbsolutePaths: () => coreWorkspaceShadowExcludes({ configDir: cfg.configDir, primary, storageMode: managed.storageMode, shadowDir }),
  })
  const shadowRoots = normalizeShadowRoots([{ rootId: managed.id, rootPath: primary, kind: 'managed' }])
  const before = await mirror.capture({ reason: 'turn-before', roots: shadowRoots })
  writeFileSync(join(primary, 'a.txt'), 'two')
  writeFileSync(join(primary, 'skills', 'profer.txt'), 'two')
  const after = await mirror.capture({ reason: 'turn-after', roots: shadowRoots })
  expect(before.ok).toBe(true)
  expect(after.ok).toBe(true)
  if (!before.ok || !after.ok) return
  const diff = await diffShadowCommits(createGitRunner({ gitPath: gitPath! }), repoDir, before.commitId, after.commitId)
  expect(diff.ok).toBe(true)
  if (!diff.ok) return
  const paths = diff.entries.map(entry => entry.path)
  expect(paths).toContain('a.txt')
  expect(paths.some(path => path.includes('skills'))).toBe(false)
})