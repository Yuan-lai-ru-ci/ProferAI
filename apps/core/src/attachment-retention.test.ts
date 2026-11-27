import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectRetentionGraph, assertRetentionDeletion, RETENTION_SOURCE_CLASSES, type RetentionInventory } from './retention-collector'
import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
import { createCoreChatAttachments } from './chat-attachments'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'retention-graph-'))
  const coordinator = createRetentionCoordinator(['host']); coordinator.registerWriter('host')
  let transferValid = true
  const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => transferValid })
  const object = join(root, 'object'); writeFileSync(object, 'bytes')
  const source = join(root, 'source.json'); writeFileSync(source, JSON.stringify({ paths: [object], hashes: [], issues: [] }))
  const inventory: RetentionInventory = { roots: [{ rootId: 'r', path: root }], sources: [{ sourceId: 'retained-fork', kind: 'chat', rootId: 'r', path: source, readReferences: bytes => JSON.parse(bytes.toString()) }], candidates: [{ objectId: 'o', rootId: 'r', path: object }], coverage: [...RETENTION_SOURCE_CLASSES], blockers: [] }
  const ports = { coordinator, pins, inventory: () => inventory, assertOwnedRoot() {} }
  return { root, coordinator, pins, inventory, ports, object, source, invalidateTransfer() { transferValid = false }, dispose() { rmSync(root, { recursive: true, force: true }) } }
}
test('Given 非活跃retained fork/raw refs When scan/delete Then 内容受保护，scan无写且候选变化改变revision', () => {
  const f = fixture()
  try {
    const before = readdirSync(f.root), graph = collectRetentionGraph(f.ports)
    expect(graph.complete).toBe(true); expect(graph.candidates[0]?.protected).toBe(true)
    expect(readdirSync(f.root)).toEqual(before)
    const exclusive = f.coordinator.enterExclusive()
    expect(() => assertRetentionDeletion(f.object, { coordinator: f.coordinator, collect: () => collectRetentionGraph(f.ports) }, exclusive.token)).toThrow('REFERENCED')
    exclusive.release()
    writeFileSync(f.object, 'different bytes')
    expect(collectRetentionGraph(f.ports).revision).not.toBe(graph.revision)
    writeFileSync(f.source, '{bad')
    expect(collectRetentionGraph(f.ports).complete).toBe(false)
  } finally { f.dispose() }
})
test('Given missing writer/coverage或reader损坏 When scan Then 不可能complete', () => {
  const f = fixture()
  try {
    f.inventory.coverage = []
    expect(collectRetentionGraph(f.ports).blockers).toContain('missing-source:agent')
    f.inventory.coverage = [...RETENTION_SOURCE_CLASSES]
    const coordinator = createRetentionCoordinator(['unwired'])
    expect(collectRetentionGraph({ ...f.ports, coordinator }).blockers).toContain('unregistered-writer:unwired')
    f.inventory.sources[0]!.readReferences = () => ({ paths: [], hashes: [], issues: ['invalid schema'] })
    expect(collectRetentionGraph(f.ports).complete).toBe(false)
  } finally { f.dispose() }
})
test('Given source在scan中改写 When recheck Then blocker而非可删结论', () => {
  const f = fixture()
  try {
    f.inventory.sources[0]!.readReferences = () => { writeFileSync(f.source, '{changed}'); return { paths: [], hashes: [], issues: [] } }
    expect(collectRetentionGraph(f.ports).blockers).toContain('source-changed:retained-fork')
  } finally { f.dispose() }
})
test('Given transferred pin证据重启后不可验证 When scan Then broken recovery保pin且blocker', () => {
  const f = fixture()
  try {
    const lease = f.coordinator.enterWriter('host')
    const pin = f.pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'host', objects: [{ objectId: 'o', path: f.object }] }, lease.token)
    f.pins.transfer(pin.pinId, { sourceId: 'journal', revision: '1' }, lease.token); lease.release()
    f.invalidateTransfer()
    const graph = collectRetentionGraph(f.ports)
    expect(graph.complete).toBe(false)
    expect(readFileSync(join(f.root, 'pins', 'retention-pins.json'), 'utf8')).toContain(pin.pinId)
  } finally { f.dispose() }
})
test('Given Chat附件被另一个保留分支引用 When remove Then retained拒绝；无引用才允许原API删除', () => {
  const f = fixture()
  try {
    const id = '00000000-0000-4000-8000-000000000001'
    const files = createCoreChatAttachments(f.root, value => value === id, { deletion: { coordinator: f.coordinator, collect: () => collectRetentionGraph(f.ports) } })
    const { attachment } = files.save({ conversationId: id, filename: 'a.txt', mediaType: 'text/plain', data: 'aGk=' })
    const path = join(f.root, 'attachments', attachment.localPath)
    f.inventory.candidates = [{ objectId: 'attachment', rootId: 'r', path }]
    writeFileSync(f.source, JSON.stringify({ paths: [path], hashes: [], issues: [] }))
    expect(() => files.remove(attachment.localPath)).toThrow('REFERENCED')
    expect(files.readBase64(attachment.localPath)).toBe('aGk=')
    writeFileSync(f.source, JSON.stringify({ paths: [], hashes: [], issues: [] }))
    files.remove(attachment.localPath)
    expect(() => files.readBase64(attachment.localPath)).toThrow()
  } finally { f.dispose() }
})

import { createPayloadRetentionReader } from './retention-collector'
import { createChatPayloadCodec } from '../../../packages/session-store/src/payload-codec'
test('Given A严格Chat reader When 非活跃raw行带坏ref Then issue阻断且无hydrate/blob写', () => {
  let writes = 0, reads = 0
  const codec = createChatPayloadCodec({ write() { writes++; throw new Error('no writes') }, async read() { reads++; throw new Error('no hydrate') } })
  const reader = createPayloadRetentionReader({ kind: 'chat', id: 'fixture' }, codec, () => ({ paths: [], issues: [] }))
  const value = { id: 'm', role: 'assistant', content: 'preview', timestamp: 1, _proferBlobs: [{ path: 'content', hash: 'sha256:../../bad', bytes: 1, chars: 1, previewChars: 1 }] }
  expect(reader(Buffer.from(JSON.stringify(value))).issues.length).toBeGreaterThan(0)
  expect(writes).toBe(0); expect(reads).toBe(0)
})

test('Given reader原地篡改宿主inventory When recheck Then 不能把变化后的清单当原始证明', () => {
  const f = fixture()
  try {
    f.inventory.sources[0]!.readReferences = () => { f.inventory.candidates = []; return { paths: [], hashes: [], issues: [] } }
    expect(collectRetentionGraph(f.ports).blockers).toContain('inventory-changed')
  } finally { f.dispose() }
})

test('Given verified source bytes transfer/retire When source正规删除 Then 无永久pin且候选可回收，unknown仍阻断', () => {
  const f = fixture()
  try {
    const sourceBytes = readFileSync(f.source), revision = createHash('sha256').update(sourceBytes).digest('hex')
    const pins = createRetentionPinStore({ directory: join(f.root, 'verified-pins'), coordinator: f.coordinator, assertOwnedObject() {}, verifyTransfer(pin, evidence) {
      const bytes = readFileSync(f.source)
      return evidence.sourceId === 'retained-fork' && evidence.revision === createHash('sha256').update(bytes).digest('hex')
        && JSON.parse(bytes.toString()).paths.includes(pin.objects[0]!.path)
    } })
    const ports = { ...f.ports, pins }, lease = f.coordinator.enterWriter('host')
    const pin = pins.create({ owner: { kind: 'chat', id: 'c' }, writerId: 'host', objects: [{ objectId: 'o', path: f.object }] }, lease.token)
    lease.release(); expect(collectRetentionGraph(ports).candidates[0]?.protected).toBe(true)
    const commit = f.coordinator.enterWriter('host')
    pins.transfer(pin.pinId, { sourceId: 'retained-fork', revision }, commit.token)
    pins.retireTransferred(pin.pinId, commit.token); commit.release()
    // Later normal source deletion, while host coverage explicitly records now-empty class.
    rmSync(f.source); f.inventory.sources = []
    const graph = collectRetentionGraph(ports)
    expect(graph.complete).toBe(true); expect(graph.candidates[0]?.protected).toBe(false)
    const exclusive = f.coordinator.enterExclusive()
    assertRetentionDeletion(f.object, { coordinator: f.coordinator, collect: () => collectRetentionGraph(ports) }, exclusive.token)
    exclusive.release()
    f.inventory.coverage = []; expect(collectRetentionGraph(ports).complete).toBe(false)
    f.inventory.coverage = [...RETENTION_SOURCE_CLASSES]; f.inventory.blockers = ['unknown raw format']
    expect(collectRetentionGraph(ports).complete).toBe(false)
  } finally { f.dispose() }
})

test('Given transfer后尚未retire且source丢失 When startup recover/scan Then 保pin且完整图阻断，不自动过期', () => {
  const f = fixture()
  try {
    const evidence = { sourceId: 'retained-fork', revision: createHash('sha256').update(readFileSync(f.source)).digest('hex') }
    const options = { directory: join(f.root, 'recovery-pins'), coordinator: f.coordinator, assertOwnedObject() {}, verifyTransfer(pin: { objects: Array<{ path: string }> }, proof: typeof evidence) {
      const bytes = readFileSync(f.source)
      return proof.sourceId === evidence.sourceId && proof.revision === createHash('sha256').update(bytes).digest('hex') && JSON.parse(bytes.toString()).paths.includes(pin.objects[0]!.path)
    } }
    let pins = createRetentionPinStore(options)
    const lease = f.coordinator.enterWriter('host'), pin = pins.create({ owner: { kind: 'chat', id: 'c' }, writerId: 'host', objects: [{ objectId: 'o', path: f.object }] }, lease.token)
    pins.transfer(pin.pinId, evidence, lease.token); lease.release()
    rmSync(f.source); f.inventory.sources = []; pins = createRetentionPinStore(options)
    const before = readFileSync(join(options.directory, 'retention-pins.json'), 'utf8')
    const recovery = f.coordinator.enterWriter('host')
    expect(() => pins.recoverTransfers('host', recovery.token)).toThrow('PIN_BLOCKED')
    expect(() => pins.retireTransferred(pin.pinId, recovery.token)).toThrow('PIN_BLOCKED'); recovery.release()
    const graph = collectRetentionGraph({ ...f.ports, pins })
    expect(graph.complete).toBe(false); expect(graph.candidates[0]?.protected).toBe(true)
    expect(pins.snapshot().pins[0]?.pinId).toBe(pin.pinId)
    expect(readFileSync(join(options.directory, 'retention-pins.json'), 'utf8')).toBe(before)
  } finally { f.dispose() }
})
