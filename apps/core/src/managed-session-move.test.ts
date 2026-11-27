import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@profer/shared'
import { createCoreManagedSessionMove, stageManagedSessionMove } from './managed-session-move'

test('managed transfer replays a durable index commit without moving either session twice', () => {
  const configDir = mkdtempSync(join(realpathSync(tmpdir()), 'core-workspace-move-'))
  const workspace = (id: string): AgentWorkspace => ({ id, name: id, slug: id, storageMode: 'managed', createdAt: 1, updatedAt: 1 })
  const base = { workspaceId: 'from', storageLayout: 'managed', revision: 3, createdAt: 1, updatedAt: 1 } as const
  let metas: AgentSessionMeta[] = [{ ...base, id: 'parent', title: 'parent' }, { ...base, id: 'child', title: 'child', parentSessionId: 'parent', sourceDelegationId: 'delegation' }]
  let commits = 0
  const fresh = () => createCoreManagedSessionMove({ configDir, list: () => metas, workspace, busy: () => false, blocked: () => false,
    commit(entries, to) { metas = stageManagedSessionMove(metas, entries, to); commits++; throw new Error('fixture interrupted after index publication') } })
  try {
    expect(() => fresh().move('parent', 'to', 'request-1')).toThrow('fixture interrupted')
    expect(fresh().move('parent', 'to', 'request-1')).toMatchObject({ workspaceId: 'to', revision: 4 })
    expect(metas.map(meta => [meta.id, meta.workspaceId, meta.revision])).toEqual([['parent', 'to', 4], ['child', 'to', 4]])
    expect(commits).toBe(1)
    expect(() => fresh().move('parent', 'other', 'request-1')).toThrow('WORKSPACE_MOVE_CONFLICT')
  } finally { rmSync(configDir, { recursive: true, force: true }) }
})
