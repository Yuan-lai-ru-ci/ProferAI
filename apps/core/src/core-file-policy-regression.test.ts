import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentSessionMeta, AgentWorkspace } from '@profer/shared'
import { createSessionFilePolicy, listCoreFolderEntries, readCoreFile, searchCoreFiles } from './core-file-service'

test('私有前缀匹配不消耗公开子串匹配的搜索配额，total 是全部可见匹配数', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-policy-search-regression-')))
  try {
    const project = join(root, 'project'), other = join(project, '.profer', 'sessions', 'B')
    await mkdir(other, { recursive: true })
    for (let n = 0; n < 10; n++) await writeFile(join(other, `match-secret-${n}.txt`), 'private')
    await writeFile(join(project, 'visible-match.txt'), 'public')
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', attachedDirectories: [root] } as AgentSessionMeta
    const result = searchCoreFiles(join(root, 'config'), join(root, 'managed'), workspace, session, 'match', 1)
    expect(result.entries.some(item => item.name === 'visible-match.txt')).toBe(true)
    expect(JSON.stringify(result)).not.toContain('match-secret')
    // 显式附加祖先保留重复条目的既有语义；两条公开路径均计入 total。
    expect(result.total).toBe(2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('公开搜索的 total 不因 limit 截断而退化为返回条目数', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-policy-total-regression-')))
  try {
    const project = join(root, 'project'); await mkdir(project)
    await writeFile(join(project, 'match-a.txt'), 'a'); await writeFile(join(project, 'match-b.txt'), 'b')
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws' } as AgentSessionMeta
    const result = searchCoreFiles(join(root, 'config'), join(root, 'managed'), workspace, session, 'match', 1)
    expect(result.entries).toHaveLength(1)
    expect(result.total).toBe(2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const field of ['attachedDirectories', 'attachedFiles'] as const) test(`单个失效 ${field} 不影响公开/自身文件，失效链接与私有路径仍拒绝`, async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-policy-dangling-regression-')))
  try {
    const project = join(root, 'project'), own = join(project, '.profer', 'sessions', 'A'), other = join(project, '.profer', 'sessions', 'B')
    await mkdir(own, { recursive: true }); await mkdir(other, { recursive: true })
    await writeFile(join(project, 'public.txt'), 'public'); await writeFile(join(own, 'own.txt'), 'own'); await writeFile(join(other, 'private.txt'), 'private')
    const dangling = join(root, 'old-attachment'); await symlink(join(root, 'deleted-target'), dangling)
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', title: 'fixture', createdAt: 0, updatedAt: 0, [field]: [dangling] } as AgentSessionMeta
    const args = [join(root, 'config'), join(root, 'managed'), workspace, session] as const
    expect(readCoreFile(...args, join(project, 'public.txt'))).not.toBeNull()
    expect(readCoreFile(...args, join(own, 'own.txt'))).not.toBeNull()
    const policy = createSessionFilePolicy(...args)
    expect(() => policy.assertAllowed(join(project, 'public.txt'))).not.toThrow()
    expect(() => policy.assertAllowed(dangling)).toThrow()
    expect(() => policy.assertAllowed(join(other, 'private.txt'))).toThrow()
    expect(listCoreFolderEntries(...args, project).some(entry => entry.name === 'public.txt')).toBe(true)
    expect(await readFile(join(other, 'private.txt'), 'utf8')).toBe('private')
  } finally { await rm(root, { recursive: true, force: true }) }
})
