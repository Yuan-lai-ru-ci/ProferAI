import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import type { SyncSessionMessageStoreOptions } from './contracts'
import { blobPath, readBlob, writeBlobSync } from './blob-store'
import { createAgentPayloadCodec, type PayloadWriteContext } from './payload-codec'
import { createSessionStorePaths } from './paths'
import { registerSessionStorageLayout, unregisterSessionStorageLayout } from './session-layout'
import { createSyncSessionMessageStore } from './sync-message-store'

const message = (uuid: string, content = uuid): SDKMessage => ({ type: 'user', uuid, message: { role: 'user', content } }) as SDKMessage
const uuid = (value: SDKMessage | undefined) => value && 'uuid' in value ? value.uuid : undefined
const lines = (...messages: SDKMessage[]) => messages.map(value => JSON.stringify(value)).join('\n') + '\n'
// Structural cast makes pre-port red exercise actual runtime routing, not unknown-property type errors.
const pathOptions = (messagePath: (id: string) => string, rest: SyncSessionMessageStoreOptions = {}): SyncSessionMessageStoreOptions =>
  ({ ...rest, messagePath } as SyncSessionMessageStoreOptions & { messagePath(id: string): string })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sync-owned-path-')), id = `paths-${randomUUID()}`
  const paths = createSessionStorePaths(join(root, 'default')), owned = join(root, 'owned', 'nested', 'history.jsonl')
  const decoy = join(root, 'poison-project', '.profer', 'sessions', id, 'messages.jsonl')
  const seed = (file: string, content: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content) }
  registerSessionStorageLayout(id, { kind: 'project', dataDir: dirname(decoy) })
  return { root, id, paths, owned, decoy, seed, dispose() { unregisterSessionStorageLayout(id); rmSync(root, { recursive: true, force: true }) } }
}
function snapshot(root: string): Array<[string, string]> {
  const result: Array<[string, string]> = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry), key = relative(root, path)
      if (statSync(path).isDirectory()) { result.push([key, 'directory']); visit(path) }
      else result.push([key, readFileSync(path).toString('base64')])
    }
  }
  visit(root); return result
}

for (const operation of ['read', 'readPage', 'append', 'replace', 'clear'] as const) {
  test(`Given poisoned project registry When explicit path ${operation} Then owned content wins, callback once, decoy unchanged`, () => {
    const f = fixture()
    try {
      f.seed(f.owned, lines(message('owned-1'), message('owned-2'))); f.seed(f.decoy, lines(message('decoy')))
      const decoy = readFileSync(f.decoy, 'utf8'); let calls = 0
      const store = createSyncSessionMessageStore(() => f.paths, pathOptions(id => { expect(id).toBe(f.id); calls++; return f.owned }))
      if (operation === 'read') expect(store.read(f.id).map(uuid)).toEqual(['owned-1', 'owned-2'])
      if (operation === 'readPage') {
        const page = store.readPage(f.id, { tail: 1 })
        expect(page.messages.map(uuid)).toEqual(['owned-2'])
        expect([page.total, page.startIndex, page.endIndex, page.hasMore]).toEqual([2, 1, 1, true])
      }
      if (operation === 'append') { store.append(f.id, [message('appended')]); expect(readFileSync(f.owned, 'utf8')).toBe(lines(message('owned-1'), message('owned-2'), message('appended'))) }
      if (operation === 'replace') { store.replace(f.id, [message('replaced')]); expect(readFileSync(f.owned, 'utf8')).toBe(lines(message('replaced'))) }
      if (operation === 'clear') { store.clear(f.id); expect(readFileSync(f.owned, 'utf8')).toBe('') }
      expect(calls).toBe(1); expect(readFileSync(f.decoy, 'utf8')).toBe(decoy)
      expect(existsSync(f.paths.sessionsDir)).toBe(false)
    } finally { f.dispose() }
  })
}

test('Given changing callback result When append/replace/clear Then resolve once each and mkdir belongs to selected file', () => {
  const f = fixture()
  try {
    let calls = 0
    const files = [join(f.root, 'first', 'deep', 'a.jsonl'), join(f.root, 'second', 'deep', 'b.jsonl'), join(f.root, 'third', 'deep', 'c.jsonl')]
    const store = createSyncSessionMessageStore(() => f.paths, pathOptions(() => files[calls++]!))
    store.append(f.id, []); expect(calls).toBe(0); expect(snapshot(f.root)).toEqual([])
    store.append(f.id, [message('a')]); expect(calls).toBe(1); expect(readFileSync(files[0]!, 'utf8')).toBe(lines(message('a')))
    store.replace(f.id, [message('b')]); expect(calls).toBe(2); expect(readFileSync(files[1]!, 'utf8')).toBe(lines(message('b')))
    store.clear(f.id); expect(calls).toBe(3); expect(readFileSync(files[2]!, 'utf8')).toBe('')
    expect(existsSync(dirname(f.decoy))).toBe(false); expect(existsSync(f.paths.sessionsDir)).toBe(false)
    expect(snapshot(f.root).filter(([path]) => path.includes('.tmp-'))).toEqual([])
  } finally { f.dispose() }
})

test('Given path callback throws When any operation Then same error and zero mkdir/blob/message/temp effects without fallback', () => {
  const f = fixture()
  try {
    f.seed(f.decoy, lines(message('fallback')))
    const before = snapshot(f.root), failure = new Error('owned root rejected'); let calls = 0, writes = 0, serializes = 0
    const codec = createAgentPayloadCodec({ write() { writes++; throw new Error('must not write') }, read: async () => null })
    const store = createSyncSessionMessageStore(() => f.paths, pathOptions(() => { calls++; throw failure }, {
      payloadCodec: codec, serializeMessage(_id, value) { serializes++; return JSON.stringify(value) },
    }))
    const huge = message('large', '界😀'.repeat(100_000))
    const operations = [() => store.read(f.id), () => store.readPage(f.id, { tail: 1 }), () => store.append(f.id, [huge]), () => store.replace(f.id, [huge]), () => store.clear(f.id)]
    for (const [index, run] of operations.entries()) {
      let caught: unknown; try { run() } catch (error) { caught = error }
      expect(caught).toBe(failure); expect(calls).toBe(index + 1); expect(snapshot(f.root)).toEqual(before)
    }
    expect(writes).toBe(0); expect(serializes).toBe(0)
    store.append(f.id, []); expect(calls).toBe(5)
  } finally { f.dispose() }
})

test('Given two stores same rawID and poisoned registry When oversized custom-codec writes Then message/blob roots and context remain independent', async () => {
  const f = fixture()
  try {
    f.seed(f.decoy, lines(message('poison'))); const decoy = readFileSync(f.decoy, 'utf8')
    const contexts: PayloadWriteContext[] = [{ retentionToken: { id: 'context-a' } }, { retentionToken: { id: 'context-b' } }]
    const contents = ['甲😀'.repeat(100_000) + 'END-A', '乙😀'.repeat(100_000) + 'END-B']
    const stores = ['a', 'b'].map((name, index) => {
      const paths = createSessionStorePaths(join(f.root, name)), file = join(f.root, name, 'messages', 'raw.jsonl')
      let resolutions = 0, blobReads = 0, blobWrites = 0, serializations = 0
      const codec = createAgentPayloadCodec({ write(owner, text, context) {
        expect(owner).toEqual({ kind: 'agent', id: f.id }); expect(context).toBe(contexts[index]); blobWrites++
        return writeBlobSync(paths, text)
      }, read(owner, ref) { expect(owner.id).toBe(f.id); blobReads++; return readBlob(paths, ref.hash) } })
      const store = createSyncSessionMessageStore(() => f.paths, pathOptions(() => { resolutions++; return file }, { payloadCodec: codec,
        serializeMessage(id, value, context) { expect(id).toBe(f.id); expect(context).toBe(contexts[index]); serializations++; return JSON.stringify(value) },
      }))
      return { paths, file, codec, store, counts: () => ({ resolutions, blobReads, blobWrites, serializations }) }
    })
    for (const [index, item] of stores.entries()) {
      item.store.append(f.id, [message(`append-${index}`, contents[index]!)], contexts[index]); expect(item.counts().resolutions).toBe(1)
      item.store.replace(f.id, [message(`replace-${index}`, contents[index]!)], contexts[index]); expect(item.counts().resolutions).toBe(2)
    }
    for (const [index, item] of stores.entries()) {
      const raw = JSON.parse(readFileSync(item.file, 'utf8')), ref = raw._proferBlobs[0]
      expect(readFileSync(blobPath(item.paths, ref.hash), 'utf8')).toBe(contents[index]!)
      expect(existsSync(blobPath(stores[1 - index]!.paths, ref.hash))).toBe(false)
      const page = item.store.readPage(f.id, { tail: 1 }); expect(uuid(page.messages[0])).toBe(`replace-${index}`)
      expect(item.counts()).toEqual({ resolutions: 3, blobReads: 0, blobWrites: 2, serializations: 2 })
      const full = await item.codec.hydrate({ kind: 'agent', id: f.id }, page.messages[0]!)
      expect(full.issues).toEqual([])
      const body = 'message' in full.message ? full.message.message : undefined
      expect(body && typeof body === 'object' && 'content' in body ? body.content : undefined).toBe(contents[index]!)
      item.store.clear(f.id, contexts[index]); expect(item.counts().resolutions).toBe(4)
    }
    expect(readFileSync(f.decoy, 'utf8')).toBe(decoy); expect(existsSync(f.paths.blobsDir)).toBe(false)
  } finally { f.dispose() }
})

test('Given no path port When managed/project defaults operate Then legacy routing stays compatible', () => {
  const f = fixture()
  try {
    const managed = `${f.id}-managed`, store = createSyncSessionMessageStore(() => f.paths)
    store.append(managed, [message('managed')]); expect(readFileSync(join(f.paths.sessionsDir, `${managed}.jsonl`), 'utf8')).toBe(lines(message('managed')))
    expect(uuid(store.read(managed)[0])).toBe('managed')
    store.append(f.id, [message('project')]); expect(readFileSync(f.decoy, 'utf8')).toBe(lines(message('project')))
    expect(uuid(store.readPage(f.id, { tail: 1 }).messages[0])).toBe('project')
    store.replace(f.id, [message('project-replaced')]); expect(uuid(store.read(f.id)[0])).toBe('project-replaced')
    store.clear(f.id); expect(readFileSync(f.decoy, 'utf8')).toBe('')
    expect(existsSync(join(f.paths.sessionsDir, `${f.id}.jsonl`))).toBe(false)
  } finally { f.dispose() }
})
