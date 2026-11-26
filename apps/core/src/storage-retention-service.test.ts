import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
import { RETENTION_SOURCE_CLASSES, type RetentionInventory } from './retention-collector'
import { createChatPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { readCoreChatRetentionInventory } from './chat-retention-inventory'
import { createCoreStorageRetention } from './storage-retention-service'

test('reclaim requires both deletion intent and complete graph without surviving fork reference', () => {
  // Synthetic exhaustive inventory of this fixture only, not a production coverage claim.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'retention-fork-'))
  try {
    const ownerId = '041bd330-a0c3-4ecf-92d7-917a3302766e', file = 'c91b579d-5fb8-4abb-b0fd-cb1dfc9eaab6.txt', draftFile = 'bbac07be-45e8-47a9-8fa9-2fbac17cd480.txt'
    const attachments = join(root, 'attachments', ownerId), localPath = `${ownerId}/${file}`
    const owner = join(attachments, file), noIntent = join(attachments, draftFile)
    const fork = join(root, 'conversations', '64416443-365b-4ba9-9ef2-cf5204f031b4.discarded.jsonl')
    mkdirSync(attachments, { recursive: true }); mkdirSync(join(root, 'conversations'))
    writeFileSync(owner, 'file shared with fork'); writeFileSync(noIntent, 'live draft')
    writeFileSync(fork, JSON.stringify({ segment: [{ id: 'branch-message', parentId: null, createdAt: 1, role: 'user', content: 'normal message', attachments: [{ localPath }] }] }))
    const coordinator = createRetentionCoordinator([])
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject: () => {}, verifyTransfer: () => false })
    const codec = createChatPayloadCodec({ write: () => { throw new Error('read only') }, read: async () => null })
    const inventory = (): RetentionInventory => ({ ...readCoreChatRetentionInventory(root, codec), coverage: [...RETENTION_SOURCE_CLASSES] })
    const gc = createCoreStorageRetention({ configDir: root, coordinator, pins, inventory, assertOwnedRoot: () => {}, authorizesReclaim: item => item.path === owner })
    const initial = gc.preview()
    expect(initial).toMatchObject({ complete: true, eligibleCount: 0 })
    expect(gc.apply(initial.revision).quarantinedCount).toBe(0)
    expect(existsSync(owner)).toBe(true)
    writeFileSync(fork, '{malformed')
    expect(gc.preview()).toMatchObject({ complete: false, eligibleCount: 0 })
    expect(() => gc.apply(gc.preview().revision)).toThrow('INCOMPLETE')
    expect(existsSync(owner)).toBe(true)
    writeFileSync(fork, JSON.stringify({ segment: [] }))
    expect(() => gc.apply(initial.revision)).toThrow('CONFLICT')
    expect(gc.apply(gc.preview().revision)).toEqual({ quarantinedCount: 1, quarantinedBytes: 21, errors: [] })
    expect(existsSync(owner)).toBe(false)
    expect(existsSync(noIntent)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
