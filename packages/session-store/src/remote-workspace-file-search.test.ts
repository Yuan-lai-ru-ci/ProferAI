import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchRemoteWorkspaceFiles } from './remote-workspace-file-search'

test('visibility excludes hidden prefixes before matching, quotas and total while default search is unchanged', () => {
  const root = mkdtempSync(join(tmpdir(), 'remote-search-policy-'))
  try {
    const sessionRoot = join(root, 'session'), workspaceRoot = join(root, 'workspace')
    mkdirSync(sessionRoot); mkdirSync(workspaceRoot)
    for (let n = 0; n < 5; n++) {
      writeFileSync(join(sessionRoot, `match-hidden-${n}.txt`), 'private')
      writeFileSync(join(workspaceRoot, `match-hidden-${n}.txt`), 'private')
    }
    writeFileSync(join(sessionRoot, 'visible-match-a.txt'), 'public')
    writeFileSync(join(sessionRoot, 'visible-match-b.txt'), 'public')
    writeFileSync(join(workspaceRoot, 'visible-match-c.txt'), 'public')
    const input = { sessionRoot, workspaceRoot, query: 'match', limit: 2 }
    expect(searchRemoteWorkspaceFiles(input).total).toBe(13)
    const result = searchRemoteWorkspaceFiles({ ...input, isEntryVisible: entry => !entry.name.startsWith('match-hidden') })
    expect(result.total).toBe(3)
    expect(result.entries).toHaveLength(2)
    expect(result.sessionEntries).toHaveLength(1)
    expect(result.workspaceEntries).toHaveLength(1)
    expect(result.entries.every(entry => entry.name.startsWith('visible-match'))).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('visibility applies to empty-query browse caps and attached root entries before counting or slicing', () => {
  const root = mkdtempSync(join(tmpdir(), 'remote-search-browse-policy-'))
  try {
    const sessionRoot = join(root, 'session'), attached = join(root, 'hidden-attached')
    mkdirSync(sessionRoot); mkdirSync(attached)
    for (let n = 0; n < 2001; n++) mkdirSync(join(sessionRoot, `hidden-${n}`))
    writeFileSync(join(sessionRoot, 'visible.txt'), 'public')
    const result = searchRemoteWorkspaceFiles({ sessionRoot, workspaceRoot: '', sessionAttachedPaths: [attached],
      query: '', limit: 1, isEntryVisible: entry => !entry.name.startsWith('hidden') })
    expect(result.total).toBe(1)
    expect(result.entries.map(entry => entry.name)).toEqual(['visible.txt'])
    expect(result.sessionEntries).toEqual(result.entries)
    expect(result.workspaceEntries).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
