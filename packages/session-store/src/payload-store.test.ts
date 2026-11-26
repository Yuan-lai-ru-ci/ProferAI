import { test, expect } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSessionStore } from './session-store'
import { createSessionStorePaths } from './paths'
import { createSyncSessionMessageStore } from './sync-message-store'
import { blobPath, hashBlob, readBlob, writeBlob } from './blob-store'

const huge = '終😀'.repeat(100_000) + 'UNIQUE_END'
test('factory default strictly externalizes append replace and generic copy without losing original bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-factory-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    await store.messages.append('source', [{ type: 'assistant', uuid: 'u', message: { content: huge } } as never])
    const stored = JSON.parse(readFileSync(join(paths.sessionsDir, 'source.jsonl'), 'utf8'))
    expect(stored._proferBlobs?.length).toBe(1)
    await expect(readBlob(paths, stored._proferBlobs[0])).rejects.toThrow('INVALID_BLOB_HASH') // ref object is not a hash capability
    expect(await readBlob(paths, stored._proferBlobs[0].hash)).toBe(huge)
    await store.files.copy('source', 'dest', { transformMessage: message => ({ ...message, extra: huge }) })
    const copied = JSON.parse(readFileSync(join(paths.sessionsDir, 'dest.jsonl'), 'utf8'))
    expect(copied._proferBlobs.length).toBe(2)
    await store.messages.replace('source', [{ type: 'user', uuid: 'r', message: { content: huge } } as never])
    expect(JSON.parse(readFileSync(join(paths.sessionsDir, 'source.jsonl'), 'utf8'))._proferBlobs.length).toBe(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('sync default is strict and does not write malformed refs as ordinary content', () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-sync-'))
  try {
    const store = createSyncSessionMessageStore(() => createSessionStorePaths(root))
    expect(() => store.append('s', [{ type: 'user', _proferBlobs: 'broken' } as never])).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('blob paths reject malformed hashes and existing damaged content is never acknowledged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-blob-'))
  try {
    const paths = createSessionStorePaths(root)
    expect(() => blobPath(paths, '../../outside')).toThrow()
    const hash = hashBlob(huge), file = blobPath(paths, hash)
    mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, 'corrupt')
    await expect(writeBlob(paths, huge)).rejects.toThrow('CORRUPT')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('both stores only parse selected page, return per-row issues and never hydrate history', async () => {
  const { createAgentPayloadCodec } = await import('./payload-codec')
  const { createSessionMessageStore } = await import('./message-store')
  for (const sync of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'payload-page-'))
    try {
      const paths = createSessionStorePaths(root); let reads = 0, parses = 0
      const codec = createAgentPayloadCodec({ write: () => { throw new Error('no write') }, read: async () => { reads++; return null } })
      const parse = codec.parseStored.bind(codec)
      codec.parseStored = (...args) => { parses++; return parse(...args) }
      const store = sync ? createSyncSessionMessageStore(() => paths, { payloadCodec: codec }) : createSessionMessageStore(paths, { payloadCodec: codec })
      mkdirSync(paths.sessionsDir, { recursive: true })
      writeFileSync(join(paths.sessionsDir, 's.jsonl'), Array.from({ length: 100 }, (_, i) => JSON.stringify({ type: 'user', uuid: `u${i}` })).join('\n') + '\n{broken\n' + JSON.stringify({ type: 'assistant', uuid: 'bad', _proferBlobs: 'invalid' }) + '\n')
      const page = await store.readPage('s', { tail: 3 })
      expect(page.total).toBe(102); expect(page.startIndex).toBe(99); expect(page.endIndex).toBe(101)
      expect(page.issues?.map(issue => [issue.index, issue.code])).toEqual([[100, 'INVALID_JSON'], [101, 'INVALID_REFS']])
      expect(page.messages.length).toBe(2); expect(parses).toBe(3); expect(reads).toBe(0)
      if (sync) expect(() => store.readPage('s', { tail: -1 })).toThrow('INVALID_PAGE')
      else await expect(store.readPage('s', { tail: -1 })).rejects.toThrow('INVALID_PAGE')
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
test('copy source ownership requires explicit host proof for scoped codecs and verifies before target publication', async () => {
  const { createAgentPayloadCodec } = await import('./payload-codec')
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-'))
  try {
    const paths = createSessionStorePaths(root), data = new Map<string, string>()
    const codec = createAgentPayloadCodec({ write: (_owner, value) => { const hash = hashBlob(value); data.set(hash, value); return { hash, bytes: Buffer.byteLength(value) } }, read: async (_owner, ref) => data.get(ref.hash) ?? null })
    const store = createSessionStore(paths, { payloadCodec: codec })
    await store.messages.append('source', [{ type: 'user', content: huge } as never])
    await expect(store.files.copy('source', 'dest')).rejects.toThrow('COPY_SOURCE_MANIFEST_REQUIRED')
    expect(() => readFileSync(join(paths.sessionsDir, 'dest.jsonl'))).toThrow()
    let prepared: unknown
    const safe = createSessionStore(paths, { payloadCodec: codec, prepareCopy: async (source, destination, refs) => { prepared = { source, destination, hashes: refs.map(ref => ref.hash) } } })
    await safe.files.copy('source', 'dest')
    expect(prepared).toEqual({ source: 'source', destination: 'dest', hashes: [hashBlob(huge)] })
    expect(JSON.parse(readFileSync(join(paths.sessionsDir, 'dest.jsonl'), 'utf8'))._proferBlobs[0].hash).toBe(hashBlob(huge))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('copy refuses stale retained refs after transformed text changes, and does not publish a lying target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-edit-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    await store.messages.append('source', [{ type: 'user', message: { content: huge } } as never])
    await expect(store.files.copy('source', 'dest', { transformMessage: message => ({ ...message, message: { content: 'edited' } }) as never })).rejects.toThrow('COPY_REF_CONTENT_CHANGED')
    expect(() => readFileSync(join(paths.sessionsDir, 'dest.jsonl'))).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('unchanged copy preserves exact under-budget raw lines and CRLF/last delimiter', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-raw-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    mkdirSync(paths.sessionsDir, { recursive: true })
    const raw = ' { "type" : "user", "uuid":"u" }\r\n{"type":"assistant", "uuid":"a"}'
    writeFileSync(join(paths.sessionsDir, 'source.jsonl'), raw)
    await store.files.copy('source', 'dest')
    expect(readFileSync(join(paths.sessionsDir, 'dest.jsonl'), 'utf8')).toBe(raw)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('custom serializer cannot silently retarget retained source refs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-serializer-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    await store.messages.append('source', [{ type: 'user', message: { content: huge } } as never])
    await expect(store.files.copy('source', 'dest', { serializeMessage: message => JSON.stringify({ ...message, message: { content: 'changed' } }) })).rejects.toThrow('COPY_REF_CONTENT_CHANGED')
    expect(() => readFileSync(join(paths.sessionsDir, 'dest.jsonl'))).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('sync append/replace actually finish durable externalization before returning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-sync-roundtrip-'))
  try {
    const paths = createSessionStorePaths(root), store = createSyncSessionMessageStore(() => paths)
    store.append('s', [{ type: 'user', message: { content: huge } } as never])
    let stored = JSON.parse(readFileSync(join(paths.sessionsDir, 's.jsonl'), 'utf8'))
    expect(await readBlob(paths, stored._proferBlobs[0].hash)).toBe(huge)
    store.replace('s', [{ type: 'assistant', message: { content: huge + 'replace' } } as never])
    stored = JSON.parse(readFileSync(join(paths.sessionsDir, 's.jsonl'), 'utf8'))
    expect(await readBlob(paths, stored._proferBlobs[0].hash)).toBe(huge + 'replace')
    expect(store.readPage('s', { tail: 1 }).messages.length).toBe(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('project routing writes its own root and cross-root copy requires manifest preparation', async () => {
  const { registerSessionStorageLayout, unregisterSessionStorageLayout } = await import('./session-layout')
  const root = mkdtempSync(join(tmpdir(), 'payload-project-'))
  try {
    const paths = createSessionStorePaths(root), dataDir = join(root, 'project', '.profer', 'sessions', 'project-source')
    registerSessionStorageLayout('project-source', { kind: 'project', dataDir })
    const store = createSessionStore(paths)
    await store.messages.append('project-source', [{ type: 'user', message: { content: huge } } as never])
    const stored = JSON.parse(readFileSync(join(dataDir, 'messages.jsonl'), 'utf8'))
    expect(await readBlob({ blobsDir: join(root, 'project', '.profer', 'blobs') }, stored._proferBlobs[0].hash)).toBe(huge)
    expect(await readBlob(paths, stored._proferBlobs[0].hash)).toBeNull()
    await expect(store.files.copy('project-source', 'managed-target')).rejects.toThrow('COPY_SOURCE_MANIFEST_REQUIRED')
    const prepared = createSessionStore(paths, { prepareCopy: async (_source, _target, refs) => {
      for (const ref of refs) {
        const content = await readBlob({ blobsDir: join(root, 'project', '.profer', 'blobs') }, ref.hash)
        if (content === null) throw new Error('missing source')
        await writeBlob(paths, content)
      }
    } })
    await prepared.files.copy('project-source', 'managed-target')
    expect(await readBlob(paths, stored._proferBlobs[0].hash)).toBe(huge)
  } finally { unregisterSessionStorageLayout('project-source'); rmSync(root, { recursive: true, force: true }) }
})
test('generic operation fork transforms giant payloads using the default strict store', async () => {
  const { createSessionOperationService } = await import('./operations')
  const root = mkdtempSync(join(tmpdir(), 'payload-operation-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    const source = await store.metadata.create({ title: 'source', agentRuntime: 'claude' })
    await store.messages.append(source.id, [{ type: 'user', uuid: 'u', message: { content: huge } } as never])
    const service = createSessionOperationService({ store, host: { async getDeletionOrder(id) { return [id] }, async stopAndWait() {} } })
    const fork = await service.fork({ operationId: 'large-fork', sessionId: source.id, transformMessage: message => ({ ...message, extra: huge + 'fork' }) })
    const stored = JSON.parse(readFileSync(join(paths.sessionsDir, `${fork.id}.jsonl`), 'utf8'))
    expect(stored._proferBlobs.length).toBe(2)
    for (const ref of stored._proferBlobs) expect(await readBlob(paths, ref.hash)).toBe(ref.path === 'extra' ? huge + 'fork' : huge)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('copy cannot remove refs while silently retaining their truncated previews', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-drop-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    await store.messages.append('source', [{ type: 'user', message: { content: huge } } as never])
    await expect(store.files.copy('source', 'dest', { transformMessage: message => {
      const clone = { ...message } as Record<string, unknown>; delete clone._proferBlobs; return clone as never
    } })).rejects.toThrow('COPY_REF_CONTENT_CHANGED')
    await store.files.copy('source', 'replaced', { transformMessage: message => {
      const clone = { ...message, message: { content: 'intentional replacement' } } as Record<string, unknown>; delete clone._proferBlobs; return clone as never
    } })
    expect(JSON.parse(readFileSync(join(paths.sessionsDir, 'replaced.jsonl'), 'utf8')).message.content).toBe('intentional replacement')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('legacy flat copy preserves source bytes without dropping malformed raw refs during normalization', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-copy-legacy-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    mkdirSync(paths.sessionsDir, { recursive: true })
    const raw = ' {"role":"user", "content":"legacy text", "createdAt":1}\r\n'
    writeFileSync(join(paths.sessionsDir, 'legacy.jsonl'), raw)
    await store.files.copy('legacy', 'dest')
    expect(readFileSync(join(paths.sessionsDir, 'dest.jsonl'), 'utf8')).toBe(raw)
    writeFileSync(join(paths.sessionsDir, 'legacy.jsonl'), JSON.stringify({ role: 'user', content: 'legacy', createdAt: 1, _proferBlobs: 'broken' }))
    await expect(store.files.copy('legacy', 'bad-dest')).rejects.toThrow('INVALID_COPY_REFS')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('new write-context contract: factory and sync append/replace pass identical context to serializer and protected codec', async () => {
  const { createAgentPayloadCodec } = await import('./payload-codec')
  const { createRetentionCoordinator } = await import('./retention-coordinator')
  const root = mkdtempSync(join(tmpdir(), 'payload-context-store-'))
  const coordinator = createRetentionCoordinator(['store']); coordinator.registerWriter('store')
  const lease = coordinator.enterWriter('store'), context = { retentionToken: lease.token }
  const serializerSeen: unknown[] = [], portSeen: unknown[] = []
  const codec = createAgentPayloadCodec({
    write(_owner, content, received) {
      coordinator.assertWriter(received?.retentionToken!, 'store')
      expect(received).toBe(context); portSeen.push(received)
      return { hash: hashBlob(content), bytes: Buffer.byteLength(content) }
    }, async read() { return null },
  })
  const options = { payloadCodec: codec, serializeMessage(_id: string, message: import('@profer/shared').SDKMessage, received?: import('./payload-codec').PayloadWriteContext) {
    expect(received).toBe(context); serializerSeen.push(received); return JSON.stringify(message)
  } }
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths, options), sync = createSyncSessionMessageStore(() => paths, options)
    const messages = [{ type: 'user', content: huge }] as never
    await store.messages.append('async', messages, context)
    await store.messages.replace('async', messages, context)
    sync.append('sync', messages, context); sync.replace('sync', messages, context)
    expect(serializerSeen.length).toBe(4); expect(portSeen.length).toBe(4)
    await store.messages.clear('async', context); sync.clear('sync', context)
    expect(readFileSync(join(paths.sessionsDir, 'async.jsonl'), 'utf8')).toBe('')
    expect(readFileSync(join(paths.sessionsDir, 'sync.jsonl'), 'utf8')).toBe('')
    lease.release()
    // Without a custom serializer, rejection comes from the injected protected host port.
    const protectedStore = createSessionStore(paths, { payloadCodec: codec })
    await expect(protectedStore.messages.append('released', messages, context)).rejects.toThrow('INVALID_TOKEN')
    expect(() => readFileSync(join(paths.sessionsDir, 'released.jsonl'))).toThrow()
  } finally { lease.release(); rmSync(root, { recursive: true, force: true }) }
})
test('new write-context contract: copy preparation and both target serializers use one context across await boundaries', async () => {
  const { createAgentPayloadCodec } = await import('./payload-codec')
  const { createRetentionCoordinator } = await import('./retention-coordinator')
  const root = mkdtempSync(join(tmpdir(), 'payload-context-copy-'))
  const coordinator = createRetentionCoordinator(['copy']); coordinator.registerWriter('copy')
  const lease = coordinator.enterWriter('copy'), context = { retentionToken: lease.token }
  const observed: string[] = []
  try {
    const paths = createSessionStorePaths(root), data = new Map<string, string>()
    const codec = createAgentPayloadCodec({
      write(owner, content, received) {
        coordinator.assertWriter(received?.retentionToken!, 'copy'); expect(received).toBe(context)
        observed.push(`blob:${owner.id}`)
        const hash = hashBlob(content); data.set(hash, content); return { hash, bytes: Buffer.byteLength(content) }
      }, async read(_owner, ref) { return data.get(ref.hash) ?? null },
    })
    const store = createSessionStore(paths, {
      payloadCodec: codec,
      async prepareCopy(source, destination, refs, received) {
        await Promise.resolve()
        expect(received).toBe(context); expect(received?.retentionToken).toBe(lease.token)
        coordinator.assertWriter(received?.retentionToken!, 'copy')
        expect(source).toBe('source'); expect(refs.length).toBe(1); observed.push(`prepare:${destination}`)
      },
      serializeMessage(id, message, received) {
        expect(received).toBe(context); observed.push(`serializer:${id}`); return JSON.stringify(message)
      },
    })
    await store.messages.append('source', [{ type: 'user', content: huge } as never], context)
    await store.files.copy('source', 'target', { writeContext: context, transformMessage: message => ({ ...message, extra: huge + 'copy' }) })
    await store.files.copy('source', 'override', { writeContext: context, serializeMessage(message, received) {
      expect(received).toBe(context); observed.push('override-serializer'); return JSON.stringify({ ...message, extra: huge + 'override' })
    } })
    expect(observed).toEqual(['serializer:source', 'blob:source', 'prepare:target', 'serializer:target', 'blob:target', 'prepare:override', 'override-serializer', 'blob:override'])
    lease.release()
    await expect(store.files.copy('source', 'released', { writeContext: context })).rejects.toThrow('INVALID_TOKEN')
    expect(() => readFileSync(join(paths.sessionsDir, 'released.jsonl'))).toThrow()
  } finally { lease.release(); rmSync(root, { recursive: true, force: true }) }
})

for (const [name, invalid] of [
  ['invalid-leading', [0xff]], ['stray-continuation', [0x80]], ['overlong', [0xc0, 0xaf]],
  ['encoded-surrogate', [0xed, 0xa0, 0x80]], ['out-of-range', [0xf4, 0x90, 0x80, 0x80]],
  ['split-invalid', [0xe2, 0x28, 0xa1]], ['truncated-eof', [0xf0, 0x9f]],
] as const) test(`copy rejects ${name} original bytes, leaves source/existing target unchanged and no temp`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-utf8-invalid-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    mkdirSync(paths.sessionsDir, { recursive: true })
    const validLine = Buffer.from('{"type":"user","uuid":"first","content":"valid"}\r\n')
    // Place invalid bytes after a real complete row; split-invalid also starts at a normal stream chunk edge.
    const prefix = Buffer.from('{"type":"user","uuid":"bad","content":"')
    const padding = Buffer.alloc(65535 - validLine.length - prefix.length, 0x61)
    const raw = Buffer.concat([validLine, prefix, padding, Buffer.from(invalid), ...(name === 'truncated-eof' ? [] : [Buffer.from('"}\r\n')])])
    const source = join(paths.sessionsDir, 'source.jsonl'), target = join(paths.sessionsDir, 'target.jsonl')
    const previous = Buffer.from('{"type":"assistant","content":"existing target"}\r\n')
    writeFileSync(source, raw); writeFileSync(target, previous)
    await expect(store.files.copy('source', 'target')).rejects.toThrow()
    expect(readFileSync(source)).toEqual(raw); expect(readFileSync(target)).toEqual(previous)
    expect(readdirSync(paths.sessionsDir).sort()).toEqual(['source.jsonl', 'target.jsonl'])
    // UUID lookup must not allow malformed suffix bytes to bypass original source validation.
    await expect(store.files.copy('source', 'target', { upToMessageUuid: 'first' })).rejects.toThrow()
    expect(readFileSync(target)).toEqual(previous)
    expect(readdirSync(paths.sessionsDir).sort()).toEqual(['source.jsonl', 'target.jsonl'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('valid chunk-split Unicode preserves exact bytes with CRLF, standalone CR and no final delimiter including UUID copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'payload-utf8-valid-'))
  try {
    const paths = createSessionStorePaths(root), store = createSessionStore(paths)
    mkdirSync(paths.sessionsDir, { recursive: true })
    const prefix = '{"type":"user","content":"'
    const first = prefix + 'a'.repeat(65535 - Buffer.byteLength(prefix)) + '😀漢字é�","uuid":"first"}\r\n'
    const second = '{"type":"assistant",\r"uuid":"second", "content":"最後😀"}'
    const raw = Buffer.from(first + second)
    writeFileSync(join(paths.sessionsDir, 'source.jsonl'), raw)
    expect(await store.files.copy('source', 'target')).toBe(2)
    expect(readFileSync(join(paths.sessionsDir, 'target.jsonl'))).toEqual(raw)
    expect(await store.files.copy('source', 'prefix', { upToMessageUuid: 'first' })).toBe(1)
    expect(readFileSync(join(paths.sessionsDir, 'prefix.jsonl'))).toEqual(Buffer.from(first))
    expect(await store.files.copy('source', 'all', { upToMessageUuid: 'second' })).toBe(2)
    expect(readFileSync(join(paths.sessionsDir, 'all.jsonl'))).toEqual(raw)
    expect(readFileSync(join(paths.sessionsDir, 'source.jsonl'))).toEqual(raw)
    expect(readdirSync(paths.sessionsDir).filter(name => name.includes('.tmp-'))).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
