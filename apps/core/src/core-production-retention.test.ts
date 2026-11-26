import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
import { createChatPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { createCoreProductionRetention } from './core-production-retention'
import { FILE_WRITERS, assertOwnedFile } from './file-retention-policy'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

test('Core GC drops abandoned attachment pins only behind a completed deletion and honors native recovery sources', () => {
  const configDir = mkdtempSync(join(realpathSync(tmpdir()), 'core-retention-'))
  const id = '041bd330-a0c3-4ecf-92d7-917a3302766e', name = 'c91b579d-5fb8-4abb-b0fd-cb1dfc9eaab6.txt'
  const file = join(configDir, 'attachments', id, name), native = join(configDir, 'agent-rewind', 'some-session', 'native-full-backup.json')
  const path = (path: string, bytes: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes) }
  try {
    const coordinator = createRetentionCoordinator([FILE_WRITERS.chatAttachment]); coordinator.registerWriter(FILE_WRITERS.chatAttachment)
    const pins = createRetentionPinStore({ directory: join(configDir, 'retention'), coordinator, assertOwnedObject: (obj, owner, writer) => assertOwnedFile(configDir, obj, owner, writer), verifyTransfer: () => false })
    const upload = coordinator.enterWriter(FILE_WRITERS.chatAttachment)
    try {
      pins.create({ writerId: FILE_WRITERS.chatAttachment, owner: { kind: 'chat', id }, objects: [{ objectId: `${id}/${name}`, path: file, sha256: createHash('sha256').update('text').digest('hex'), bytes: 4 }] }, upload.token)
      path(file, 'text')
    } finally { upload.release() }
    path(native, JSON.stringify({ messages: [{ attachedFiles: [file] }] }))
    let completed = false
    const gc = createCoreProductionRetention({ configDir, desktopSharedRoot: false, workspaces: () => [], coordinator, pins,
      chatCodec: createChatPayloadCodec({ read: async () => null, write: () => { throw new Error('unexpected write') } }),
      chatDeletions: () => completed ? [{ conversationId: id, operationId: 'fixture', status: 'completed', reclaim: 'deferred', revision: 1 }] : [], chatRequests: () => [], retireChatRequestAdmission() { throw new Error('unexpected retirement') } })
    expect(gc.retireDeletedChatDraftPins()).toBe(0)
    completed = true
    expect(gc.retireDeletedChatDraftPins()).toBe(1)
    expect(gc.preview()).toMatchObject({ complete: true, eligibleCount: 0 })
    const opaque = join(configDir, 'workspace-shadow', 'x', 'repo.git', 'objects', 'known-but-unparsed')
    path(opaque, 'opaque')
    expect(gc.preview().complete).toBe(false)
    expect(() => gc.purge(gc.preview().revision, 'permanent')).toThrow('INCOMPLETE')
    expect(existsSync(file)).toBe(true)
    rmSync(opaque); rmSync(native)
    const repo = join(configDir, 'workspace-shadow', 'x', 'repo.git')
    rmSync(repo, { recursive: true })
    execFileSync('git', ['init', '--bare', '--quiet', repo])
    path(join(repo, 'profer-shadow-repo.json'), JSON.stringify({ schemaVersion: 1 }))
    execFileSync('git', ['--git-dir', repo, 'hash-object', '-w', '--stdin'], { input: file })
    expect(gc.preview()).toMatchObject({ complete: true, eligibleCount: 0 })
    rmSync(repo, { recursive: true })
    const plan = gc.preview()
    expect(plan).toMatchObject({ complete: true, eligibleBytes: 4 })
    expect(gc.purge(plan.revision, 'permanent')).toEqual({ freedBytes: 4, deletedCount: 1, errors: [] })
    expect(existsSync(file)).toBe(false)
  } finally { rmSync(configDir, { recursive: true, force: true }) }
})
