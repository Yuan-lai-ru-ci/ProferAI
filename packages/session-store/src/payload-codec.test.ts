import { expect, test } from 'bun:test'
import { createAgentPayloadCodec, createChatPayloadCodec, createSessionPayloadCodec, MAX_SESSION_PAYLOAD_LENGTH } from './payload-codec'
import { hashBlob } from './blob-store'
import type { SDKMessage, ChatMessage } from '@profer/shared'
const owner = { kind: 'agent' as const, id: 's' }
const huge = '漢😀'.repeat(100_000) + 'unique-tail'
function fixture() {
  const blobs = new Map<string, string>(); let reads = 0, writes = 0
  const ports = { write(_owner: unknown, content: string) { writes++; const hash = hashBlob(content); blobs.set(hash, content); return { hash, bytes: Buffer.byteLength(content) } }, async read(_owner: unknown, ref: { hash: string }) { reads++; return blobs.get(ref.hash) ?? null } }
  return { blobs, ports, codec: createAgentPayloadCodec(ports), counts: () => ({ reads, writes }) }
}
test('raw under budget exact bytes/delimiter and budgeted final envelope, no blob work', () => {
  const f = fixture(), raw = '  { "type" : "user", "message": {"content":"\\u6f22 😀"}, "_proferPersistence":{"batchId":"b"} }\r\n'
  expect(Buffer.from(f.codec.externalizeLine(owner, raw))).toEqual(Buffer.from(raw))
  expect(f.counts()).toEqual({ reads: 0, writes: 0 })
})
test('counts serialized UTF-8 bytes when a multibyte line fits the UTF-16 length limit', async () => {
  const f = fixture()
  const message: SDKMessage = { type: 'user', message: { role: 'user', content: '漢'.repeat(90_000) } }
  const line = f.codec.serialize(owner, message)
  expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_PAYLOAD_LENGTH)
  const parsed = f.codec.parseStored(owner, line)
  if (!parsed.ok) throw new Error('invalid stored message')
  const hydrated = await f.codec.hydrate(owner, parsed.message)
  expect(hydrated.issues).toEqual([])
  expect(hydrated.message).toMatchObject(message)
})
test('typed Agent roundtrip, refs dedup, lazy parse, immutable hydration and idempotence', async () => {
  const f = fixture(), message = { type: 'assistant', uuid: 'u', message: { content: huge }, tool_use_result: { content: huge }, _proferPersistence: { batchId: 'stable' } } as unknown as SDKMessage
  const line = f.codec.serialize(owner, message)
  expect(line.length).toBeLessThanOrEqual(MAX_SESSION_PAYLOAD_LENGTH)
  expect(f.blobs.size).toBe(1)
  expect(f.codec.externalizeLine(owner, line)).toBe(line)
  const parsed = f.codec.parseStored(owner, line)
  expect(parsed.ok).toBe(true); expect(f.counts().reads).toBe(0)
  if (!parsed.ok) throw new Error('bad fixture')
  const before = JSON.stringify(parsed.message), result = await f.codec.hydrate(owner, parsed.message)
  expect(result.issues).toEqual([])
  expect(result.message).toMatchObject(message)
  expect(JSON.stringify(parsed.message)).toBe(before)
  expect(f.counts().reads).toBe(1)
})
test('Chat typed adapter is separate and restores content without intercasting', async () => {
  const f = fixture(), codec = createChatPayloadCodec(f.ports), chatOwner = { kind: 'chat' as const, id: 'c' }
  const message: ChatMessage = { id: 'm', parentId: null, role: 'user', content: huge, createdAt: 1 }
  const parsed = codec.parseStored(chatOwner, codec.serialize(chatOwner, message))
  expect(parsed.ok).toBe(true)
  if (parsed.ok) expect((await codec.hydrate(chatOwner, parsed.message)).message).toMatchObject(message)
  expect(codec.parseStored(chatOwner, '{"type":"user"}').ok).toBe(false)
  expect(f.codec.parseStored(owner, JSON.stringify(message)).ok).toBe(false)
})
test('strict malformed refs, writer failure, non-lossless UTF8 and structural excess explicitly fail', () => {
  const f = fixture()
  expect(() => f.codec.externalizeLine(owner, '{"type":"user","_proferBlobs":"bad"}')).toThrow('INVALID')
  expect(() => f.codec.serialize(owner, { type: 'user', message: { content: '\ud800'.repeat(300_000) } } as never)).toThrow('NON_LOSSLESS_UTF8')
  expect(() => f.codec.serialize(owner, { type: 'user', content: Array(150_000).fill(123) } as never)).toThrow('PAYLOAD_NOT_EXTERNALIZABLE')
  const broken = createAgentPayloadCodec({ ...f.ports, write() { throw new Error('DISK_FULL') } })
  expect(() => broken.serialize(owner, { type: 'user', content: huge } as never)).toThrow('DISK_FULL')
  const invalid = createAgentPayloadCodec({ ...f.ports, write() { return { hash: 'sha256:' + 'a'.repeat(64), bytes: 1 } } })
  expect(() => invalid.serialize(owner, { type: 'user', content: huge } as never)).toThrow('BLOB_WRITE_INTEGRITY')
  expect(() => f.codec.serialize(owner, { type: 'user', 'literal.key': huge } as never)).toThrow('UNREPRESENTABLE')
})
test('hydrate preserves previews and per-item issues for missing corrupt invalid paths without prototype mutation', async () => {
  const f = fixture(), line = f.codec.serialize(owner, { type: 'user', message: { content: huge } } as never), stored = JSON.parse(line)
  const ref = stored._proferBlobs[0]
  f.blobs.set(ref.hash, 'corrupt')
  expect((await f.codec.hydrate(owner, stored)).issues[0]?.code).toBe('BLOB_CORRUPT')
  f.blobs.clear()
  expect((await f.codec.hydrate(owner, stored)).issues[0]?.code).toBe('BLOB_MISSING')
  const invalid = { ...stored, _proferBlobs: [{ ...ref, path: 'message.__proto__.polluted' }] }
  expect((await f.codec.hydrate(owner, invalid)).issues[0]?.code).toBe('INVALID_REF')
  expect(({} as { polluted?: string }).polluted).toBeUndefined()
  expect(f.codec.parseStored(owner, '{bad').ok).toBe(false)
  expect(f.codec.parseStored(owner, JSON.stringify({ ...stored, _proferBlobs: [{ ...ref, path: 'missing' }] }))).toMatchObject({ ok: true, issues: [{ code: 'INVALID_TARGET' }] })
})
test('formatting-only overflow may compact losslessly without extracting unsupported literal keys', () => {
  const f = fixture(), raw = ' '.repeat(MAX_SESSION_PAYLOAD_LENGTH) + JSON.stringify({ type: 'user', 'literal.key': 'x'.repeat(1000) })
  const compact = f.codec.externalizeLine(owner, raw)
  expect(JSON.parse(compact)).toEqual(JSON.parse(raw))
  expect(compact.length).toBeLessThanOrEqual(MAX_SESSION_PAYLOAD_LENGTH)
  expect(f.counts()).toEqual({ reads: 0, writes: 0 })
})

test('new write-context contract: serialize and raw externalize forward the exact context/token to the host', () => {
  const context = { retentionToken: Object.freeze({ id: 'host-issued-fixture' }) }
  const seen: unknown[] = []
  const codec = createAgentPayloadCodec({
    write(_owner, content, received) {
      seen.push(received)
      expect(received).toBe(context)
      expect(received?.retentionToken).toBe(context.retentionToken)
      return { hash: hashBlob(content), bytes: Buffer.byteLength(content) }
    },
    async read() { return null },
  })
  codec.serialize(owner, { type: 'user', content: huge } as never, context)
  codec.externalizeLine(owner, JSON.stringify({ type: 'user', content: huge }), context)
  expect(seen).toEqual([context, context])
})
test('new write-context contract: protected host rejects missing/foreign/released issuer tokens', async () => {
  const { createRetentionCoordinator } = await import('./retention-coordinator')
  const host = createRetentionCoordinator(['payload']), foreignHost = createRetentionCoordinator(['payload'])
  host.registerWriter('payload'); foreignHost.registerWriter('payload')
  const lease = host.enterWriter('payload'), foreign = foreignHost.enterWriter('payload')
  const codec = createChatPayloadCodec({
    write(_owner, content, context) {
      host.assertWriter(context?.retentionToken!, 'payload')
      return { hash: hashBlob(content), bytes: Buffer.byteLength(content) }
    },
    async read() { return null },
  })
  const chatOwner = { kind: 'chat' as const, id: 'chat' }
  const message = { id: 'm', parentId: null, role: 'user' as const, content: huge, createdAt: 1 }
  const context = { retentionToken: lease.token }
  try {
    expect(() => codec.serialize(chatOwner, message)).toThrow('INVALID_TOKEN')
    expect(() => codec.serialize(chatOwner, message, { retentionToken: foreign.token })).toThrow('INVALID_TOKEN')
    // Identical printable ID is not C-issued object identity.
    expect(() => codec.serialize(chatOwner, message, { retentionToken: { id: lease.token.id } })).toThrow('INVALID_TOKEN')
    expect(codec.serialize(chatOwner, message, context).length).toBeLessThanOrEqual(MAX_SESSION_PAYLOAD_LENGTH)
    lease.release()
    expect(() => codec.externalizeLine(chatOwner, JSON.stringify(message), context)).toThrow('INVALID_TOKEN')
  } finally { lease.release(); foreign.release() }
})
