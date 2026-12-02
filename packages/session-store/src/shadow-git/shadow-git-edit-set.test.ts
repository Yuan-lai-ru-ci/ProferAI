import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceShadowRepository } from './repository'
import { createGitRunner } from './git-command'
import { diffShadowCommits } from './attribution'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function openRepo() {
  const root = mkdtempSync(join(tmpdir(), 'shadow-edit-set-'))
  dirs.push(root)
  const repoDir = join(root, 'repo.git')
  const repository = await WorkspaceShadowRepository.open({
    workspaceId: 'workspace-edit-set',
    repoDir,
    journalPath: join(root, 'journal.json'),
    gitPath: 'git',
  })
  return { root, repoDir, repository }
}

test('编辑集只记录本轮触碰的文件，并生成可 diff 的前后边界', async () => {
  const { root, repoDir, repository } = await openRepo()
  const roots = [{ rootId: 'workspace-edit-set', rootPath: root, kind: 'managed' as const }]
  const content = (text: string) => new TextEncoder().encode(text)

  const captured = await repository.captureEdits({
    reason: 'turn-after',
    roots,
    edits: [
      { rootId: 'workspace-edit-set', rootPath: root, relativePath: 'src/modified.ts', before: content('older'), after: content('newer') },
      { rootId: 'workspace-edit-set', rootPath: root, relativePath: 'src/added.ts', after: content('created') },
      { rootId: 'workspace-edit-set', rootPath: root, relativePath: 'src/deleted.ts', before: content('removed') },
      // 未变化/未触碰的文件不进入编辑集。
      { rootId: 'workspace-edit-set', rootPath: root, relativePath: 'src/untouched.ts' },
    ],
  })
  expect(captured.ok).toBe(true)
  if (!captured.beforeCommitId || !captured.afterCommitId) throw new Error('编辑集没有生成前后边界')
  expect(captured.beforeCommitId).not.toBe(captured.afterCommitId)

  const diff = await diffShadowCommits(createGitRunner({ gitPath: 'git' }), repoDir, captured.beforeCommitId, captured.afterCommitId)
  expect(diff.ok).toBe(true)
  if (!diff.ok) return
  const statuses = Object.fromEntries(diff.entries.map(entry => [entry.path, entry.status]))
  expect(statuses).toEqual({
    'src/modified.ts': 'modified',
    'src/added.ts': 'added',
    'src/deleted.ts': 'deleted',
  })
})

test('没有实际内容变化时 captureEdits 不造提交', async () => {
  const { root, repository } = await openRepo()
  const roots = [{ rootId: 'workspace-edit-set', rootPath: root, kind: 'managed' as const }]
  const captured = await repository.captureEdits({ reason: 'turn-after', roots, edits: [] })
  expect(captured).toEqual({ ok: true })
})

test('同一路径多次写入时 before 取最早、after 取最新由调用方合并', async () => {
  const { root, repoDir, repository } = await openRepo()
  const roots = [{ rootId: 'workspace-edit-set', rootPath: root, kind: 'managed' as const }]
  const content = (text: string) => new TextEncoder().encode(text)
  const captured = await repository.captureEdits({
    reason: 'turn-after',
    roots,
    edits: [{ rootId: 'workspace-edit-set', rootPath: root, relativePath: 'a.txt', before: content('v0'), after: content('v2') }],
  })
  expect(captured.ok).toBe(true)
  if (!captured.beforeCommitId || !captured.afterCommitId) throw new Error('编辑集没有生成前后边界')
  const diff = await diffShadowCommits(createGitRunner({ gitPath: 'git' }), repoDir, captured.beforeCommitId, captured.afterCommitId)
  expect(diff.ok && diff.entries).toHaveLength(1)
  expect(diff.ok && diff.entries[0]?.status).toBe('modified')
})
