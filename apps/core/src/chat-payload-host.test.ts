import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { blobPath } from '../../../packages/session-store/src/blob-store'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRetentionCoordinator, createRetentionPinStore, RetentionError, type RetentionPin } from '../../../packages/session-store/src/retention-coordinator'
import { createCoreChatPayloadHost, CHAT_CONVERSATION_WRITER_ID, CHAT_PAYLOAD_WRITER_ID, CHAT_REQUEST_WRITER_ID, chatPayloadEvidence } from './chat-payload-host'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'chat-payload-host-')); roots.push(root)
  const coordinator = createRetentionCoordinator([CHAT_PAYLOAD_WRITER_ID, CHAT_CONVERSATION_WRITER_ID, CHAT_REQUEST_WRITER_ID])
  const pins = createRetentionPinStore({ directory: join(root, 'retention'), coordinator,
    assertOwnedObject(object, owner, writerId) {
      expect(owner.kind).toBe('chat'); expect(writerId).toBe(CHAT_PAYLOAD_WRITER_ID)
      expect(object.path).toContain(join(root, 'blobs'))
    },
    verifyTransfer(pin: RetentionPin, evidence) {
      try {
        const raw = readFileSync(evidence.sourceId, 'utf8')
        return pin.owner.kind === 'chat' && evidence.sourceId === join(root, 'conversations', `${pin.owner.id}.jsonl`)
          && evidence.revision === chatPayloadEvidence(evidence.sourceId, raw).revision
          && raw.includes(pin.objects[0]!.sha256!)
      } catch { return false }
    },
  })
  const blobs = new Map<string, string>()
  const host = createCoreChatPayloadHost({ configDir: root, coordinator, pins,
    writeBlob(content) { const hash = `sha256:${createHash('sha256').update(content).digest('hex')}`; expect(pins.snapshot().pins.at(-1)?.state).toBe('pending'); blobs.set(hash, content); return { hash, bytes: Buffer.byteLength(content) } },
    readBlob: async hash => blobs.get(hash) ?? null,
  })
  pins.registerWriter(CHAT_PAYLOAD_WRITER_ID, host.retentionValidator())
  return { root, coordinator, pins, host, blobs }
}

const conversationId = 'a3f34a47-62e8-4dd1-9d80-11c237581792'

describe('Core Chat payload host', () => {
  test('bounds writer admission and releases nested role/payload leases', () => {
    const f = fixture()
    const exclusive = f.coordinator.enterExclusive()
    expect(() => f.host.begin(CHAT_REQUEST_WRITER_ID, conversationId)).toThrow('BUSY')
    exclusive.release()
    const op = f.host.begin(CHAT_CONVERSATION_WRITER_ID, conversationId)
    expect(f.coordinator.snapshot().activeWriters).toBe(2)
    op.release()
    expect(f.coordinator.snapshot().activeWriters).toBe(0)
  })

  test('Chat writes stay inline: no hidden preview or pin without a payload resolve path', () => {
    const f = fixture(), op = f.host.begin(CHAT_CONVERSATION_WRITER_ID, conversationId)
    const message = { id: 'message', role: 'user' as const, content: 'long payload '.repeat(30_000), parentId: null, createdAt: 1 }
    const stored = f.host.codec.serialize({ kind: 'chat', id: conversationId }, message, op.context)
    expect((JSON.parse(stored) as { content: string }).content).toBe(message.content)
    expect(f.pins.snapshot().pins).toHaveLength(0)
    expect(f.blobs.size).toBe(0)
    op.release()
    expect(f.coordinator.snapshot().activeWriters).toBe(0)
  })

  test('writer leases release cleanly and legacy records are not inferred as transfers', () => {
    const f = fixture(), op = f.host.begin(CHAT_REQUEST_WRITER_ID, conversationId)
    const message = { id: 'message', role: 'user' as const, content: 'payload '.repeat(40_000), parentId: null, createdAt: 1 }
    const stored = f.host.codec.serialize({ kind: 'chat', id: conversationId }, message, op.context)
    expect((JSON.parse(stored) as { content: string }).content).toBe(message.content)
    op.release()
    expect(f.host.recover()).toEqual([])
    expect(f.coordinator.snapshot().activeWriters).toBe(0)
  })

  test('transfer evidence must include the exact durable blob reference', () => {
    const f = fixture()
    const pinOwner = { kind: 'chat' as const, id: conversationId }
    const token = f.coordinator.enterWriter(CHAT_PAYLOAD_WRITER_ID)
  const hash = 'sha256:'.concat('1'.repeat(64))
    const raw = JSON.stringify({ id: 'm1', role: 'user', content: 'test', _proferBlobs: [{ hash, bytes: 4, chars: 4, path: 'content' }] })
    const sourceId = join(f.root, 'conversations', `${conversationId}.jsonl`)
    mkdirSync(join(f.root, 'conversations'), { recursive: true })
    writeFileSync(sourceId, `${raw}\n`)
    const object = { objectId: hash, path: blobPath({ blobsDir: join(f.root, 'blobs') }, hash), sha256: '1'.repeat(64), bytes: 4 }
    // Create the pending pin to prove transfer refuses absent/incorrect durable evidence.
    const pin = f.pins.create({ owner: pinOwner, writerId: CHAT_PAYLOAD_WRITER_ID, objects: [object] }, token.token)
    expect(() => f.pins.transfer(pin.pinId, { sourceId, revision: '0'.repeat(64) }, token.token)).toThrow()
    const evidence = { sourceId, revision: chatPayloadEvidence(sourceId, `${raw}\n`).revision }
    expect(f.host.retentionValidator().verifyTransfer(pin, evidence)).toBe(true)
    f.pins.transfer(pin.pinId, evidence, token.token)
    expect(f.pins.snapshot().pins[0]?.state).toBe('transferred')
    token.release()
  })
})
