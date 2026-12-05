import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createRetentionCoordinator, createRetentionPinStore, RetentionError } from './retention-coordinator'

describe('Retention 同步准入', () => {
  test('Given exclusive When writer 申请 Then typed BUSY 且无副作用', () => {
    const c = createRetentionCoordinator(['chat']); c.registerWriter('chat')
    const exclusive = c.enterExclusive(); let sideEffects = 0
    try { const lease = c.enterWriter('chat'); sideEffects++; lease.release() } catch (e) { expect(e).toBeInstanceOf(RetentionError); expect((e as RetentionError).code).toBe('BUSY') }
    expect(sideEffects).toBe(0); exclusive.release(); const lease = c.enterWriter('chat'); lease.release()
  })
  test('Given nested token When 外层释放 Then 内层仍阻止exclusive且伪造/外issuer token拒绝', () => {
    const c = createRetentionCoordinator(['a']); c.registerWriter('a')
    const lease = c.enterWriter('a'); const nested = c.enterWriter('a', lease.token); lease.release()
    expect(() => c.enterExclusive()).toThrow('BUSY')
    expect(() => c.enterWriter('a', { ...nested.token })).toThrow('INVALID_TOKEN')
    const other = createRetentionCoordinator(['a']); other.registerWriter('a')
    expect(() => other.enterWriter('a', nested.token)).toThrow('INVALID_TOKEN')
    nested.release(); nested.release(); c.enterExclusive().release()
    expect(() => c.enterWriter('a', nested.token)).toThrow('INVALID_TOKEN')
    expect(() => c.enterWriter('missing')).toThrow('UNREGISTERED_WRITER')
    expect(c.snapshot().activeWriters).toBe(0)
  })
})

test('Given durable pin When restart/未验证转移/损坏 Then 保留保护且不吞错', () => {
  const directory = mkdtempSync(join(tmpdir(), 'retention-pins-'))
  try {
    const c = createRetentionCoordinator(['upload']); c.registerWriter('upload')
    let evidenceValid = false
    const options = { directory, coordinator: c, assertOwnedObject: (object: { path: string }) => { if (!object.path.startsWith(directory + sep)) throw new Error('outside') }, verifyTransfer: () => evidenceValid }
    const pins = createRetentionPinStore(options); const lease = c.enterWriter('upload')
    const pin = pins.create({ owner: { kind: 'chat', id: 'owner' }, writerId: 'upload', objects: [{ objectId: 'attachment', path: join(directory, 'bytes') }] }, lease.token)
    expect(readFileSync(join(directory, 'retention-pins.json'), 'utf8')).toContain(pin.pinId)
    expect(createRetentionPinStore(options).snapshot().pins[0]?.state).toBe('pending')
    expect(() => pins.transfer(pin.pinId, { sourceId: 'request', revision: '1' }, lease.token)).toThrow('PIN_BLOCKED')
    evidenceValid = true; pins.transfer(pin.pinId, { sourceId: 'request', revision: '1' }, lease.token)
    expect(pins.snapshot().pins[0]?.state).toBe('transferred')
    lease.release()
    writeFileSync(join(directory, 'retention-pins.json'), '{broken')
    const broken = createRetentionPinStore(options)
    expect(broken.snapshot().blockers.length).toBeGreaterThan(0)
    const next = c.enterWriter('upload')
    expect(() => broken.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [] }, next.token)).toThrow()
    next.release()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('Given 曾存在的pin ledger被移走 When snapshot Then blocker不是空保护集', () => {
  const root = mkdtempSync(join(tmpdir(), 'pin-missing-'))
  try {
    const coordinator = createRetentionCoordinator(['upload']); coordinator.registerWriter('upload')
    const pins = createRetentionPinStore({ directory: root, coordinator, assertOwnedObject() {}, verifyTransfer: () => true })
    const lease = coordinator.enterWriter('upload')
    pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [{ objectId: 'x', path: join(root, 'x') }] }, lease.token); lease.release()
    rmSync(join(root, 'retention-pins.json'))
    expect(pins.snapshot().blockers.length).toBeGreaterThan(0)
    expect(createRetentionPinStore({ directory: root, coordinator, assertOwnedObject() {}, verifyTransfer: () => true }).snapshot().blockers.length).toBeGreaterThan(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// New-module contract regression, not an old product vulnerability or unsafe scaffold.
test('Given pending/forged proof/foreign或released token When retire Then 保留pin直到当前权威证据验证', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pin-retire-'))
  try {
    const c = createRetentionCoordinator(['upload', 'other']); c.registerWriter('upload'); c.registerWriter('other')
    let valid = true, throws = false
    const pins = createRetentionPinStore({ directory, coordinator: c, assertOwnedObject() {}, verifyTransfer(_pin, evidence) { if (throws) throw new Error('broken source'); return valid && evidence.sourceId === 'source' && evidence.revision === 'bytes-v1' } })
    const lease = c.enterWriter('upload'), other = c.enterWriter('other')
    const pin = pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [{ objectId: 'o', path: join(directory, 'o') }] }, lease.token)
    expect(() => pins.retireTransferred(pin.pinId, lease.token)).toThrow('PIN_BLOCKED')
    expect(() => pins.transfer(pin.pinId, { sourceId: 'forged', revision: 'fake' }, lease.token)).toThrow('PIN_BLOCKED')
    pins.transfer(pin.pinId, { sourceId: 'source', revision: 'bytes-v1' }, lease.token)
    const before = readFileSync(join(directory, 'retention-pins.json'), 'utf8')
    expect(() => pins.retireTransferred(pin.pinId, { ...lease.token })).toThrow('INVALID_TOKEN')
    const foreign = createRetentionCoordinator(['upload']); foreign.registerWriter('upload'); const f = foreign.enterWriter('upload')
    expect(() => pins.retireTransferred(pin.pinId, f.token)).toThrow('INVALID_TOKEN'); f.release()
    expect(() => pins.retireTransferred(pin.pinId, other.token)).toThrow('INVALID_TOKEN')
    valid = false
    expect(() => pins.retireTransferred(pin.pinId, lease.token)).toThrow('PIN_BLOCKED')
    valid = true; throws = true
    expect(() => pins.retireTransferred(pin.pinId, lease.token)).toThrow('PIN_BLOCKED')
    throws = false; lease.release()
    expect(() => pins.retireTransferred(pin.pinId, lease.token)).toThrow('INVALID_TOKEN')
    expect(readFileSync(join(directory, 'retention-pins.json'), 'utf8')).toBe(before)
    const next = c.enterWriter('upload'); pins.retireTransferred(pin.pinId, next.token); next.release(); other.release()
    expect(pins.snapshot().pins).toEqual([])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('Given crash transferred ledger When host显式recover Then 重新verify且只退本writer，snapshot只读', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pin-recover-'))
  try {
    const c = createRetentionCoordinator(['upload', 'other']); c.registerWriter('upload'); c.registerWriter('other')
    let valid = true, throws = false, verifies = 0
    const options = { directory, coordinator: c, assertOwnedObject() {}, verifyTransfer() { verifies++; if (throws) throw new Error('source corrupt'); return valid } }
    let pins = createRetentionPinStore(options)
    const lease = c.enterWriter('upload'), other = c.enterWriter('other')
    const make = (writerId: string, token: typeof lease.token) => pins.create({ owner: { kind: 'chat', id: 'c' }, writerId, objects: [{ objectId: 'o', path: join(directory, 'o') }] }, token)
    const transferred = make('upload', lease.token), pending = make('upload', lease.token), untouched = make('other', other.token)
    pins.transfer(transferred.pinId, { sourceId: 's', revision: 'r' }, lease.token)
    pins.transfer(untouched.pinId, { sourceId: 's', revision: 'r' }, other.token)
    lease.release(); other.release(); pins = createRetentionPinStore(options)
    const file = join(directory, 'retention-pins.json'), before = readFileSync(file, 'utf8')
    valid = false; expect(pins.snapshot().blockers.length).toBeGreaterThan(0)
    expect(readFileSync(file, 'utf8')).toBe(before)
    const next = c.enterWriter('upload')
    expect(() => pins.recoverTransfers('upload', next.token)).toThrow('PIN_BLOCKED')
    valid = true; throws = true
    expect(() => pins.recoverTransfers('upload', next.token)).toThrow('PIN_BLOCKED')
    expect(readFileSync(file, 'utf8')).toBe(before)
    throws = false; const previous = verifies
    expect(pins.recoverTransfers('upload', next.token)).toEqual([transferred.pinId])
    expect(verifies).toBeGreaterThan(previous)
    expect(pins.snapshot().pins.map(pin => pin.pinId)).toEqual([pending.pinId, untouched.pinId])
    next.release(); expect(() => pins.recoverTransfers('upload', next.token)).toThrow('INVALID_TOKEN')
    const active = c.enterWriter('upload')
    writeFileSync(file, '{broken'); expect(() => pins.recoverTransfers('upload', active.token)).toThrow('PIN_BLOCKED')
    rmSync(file); expect(() => createRetentionPinStore(options).recoverTransfers('upload', active.token)).toThrow('PIN_BLOCKED')
    active.release()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('Given recovery批内一个source缺失 When reconcile Then 零部分释放，证据callback不能alias改ledger', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pin-recover-atomic-'))
  try {
    const c = createRetentionCoordinator(['upload']); c.registerWriter('upload')
    let missing = '', tamper = false
    const pins = createRetentionPinStore({ directory, coordinator: c, assertOwnedObject() {}, verifyTransfer(pin, evidence) {
      const valid = evidence.sourceId !== missing
      if (tamper) { evidence.revision = 'forged'; pin.objects.length = 0 }
      return valid
    } })
    const lease = c.enterWriter('upload')
    const first = pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [{ objectId: 'a', path: join(directory, 'a') }] }, lease.token)
    const second = pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [{ objectId: 'b', path: join(directory, 'b') }] }, lease.token)
    tamper = true
    pins.transfer(first.pinId, { sourceId: 'first', revision: 'real' }, lease.token)
    pins.transfer(second.pinId, { sourceId: 'second', revision: 'real' }, lease.token)
    expect(pins.snapshot().pins.map(pin => pin.evidence?.revision)).toEqual(['real', 'real'])
    expect(pins.snapshot().pins.every(pin => pin.objects.length === 1)).toBe(true)
    missing = 'second'; const file = join(directory, 'retention-pins.json'), before = readFileSync(file, 'utf8')
    expect(() => pins.recoverTransfers('upload', { ...lease.token })).toThrow('INVALID_TOKEN')
    expect(() => pins.recoverTransfers('upload', lease.token)).toThrow('PIN_BLOCKED')
    expect(readFileSync(file, 'utf8')).toBe(before)
    missing = ''; expect(pins.recoverTransfers('upload', lease.token)).toEqual([first.pinId, second.pinId])
    expect(pins.snapshot().pins).toEqual([])
    writeFileSync(file, '{broken')
    expect(() => pins.retireTransferred(first.pinId, lease.token)).toThrow('PIN_BLOCKED')
    rmSync(file)
    expect(() => createRetentionPinStore({ directory, coordinator: c, assertOwnedObject() {}, verifyTransfer: () => true }).retireTransferred(first.pinId, lease.token)).toThrow('PIN_BLOCKED')
    lease.release()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('Given retirement最终验证时ledger消失 When commit Then 不能重新创建已丢权威ledger', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pin-retire-disappeared-'))
  try {
    const c = createRetentionCoordinator(['upload']); c.registerWriter('upload')
    let disappear = 0
    const file = join(directory, 'retention-pins.json')
    const pins = createRetentionPinStore({ directory, coordinator: c, assertOwnedObject() {}, verifyTransfer() { if (disappear && --disappear === 0) rmSync(file); return true } })
    const lease = c.enterWriter('upload'), pin = pins.create({ owner: { kind: 'agent', id: 'a' }, writerId: 'upload', objects: [{ objectId: 'o', path: join(directory, 'o') }] }, lease.token)
    pins.transfer(pin.pinId, { sourceId: 's', revision: 'r' }, lease.token)
    disappear = 3
    expect(() => pins.retireTransferred(pin.pinId, lease.token)).toThrow('PIN_BLOCKED')
    expect(pins.snapshot().blockers.length).toBeGreaterThan(0)
    lease.release()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
