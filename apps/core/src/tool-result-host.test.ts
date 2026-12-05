import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreToolResultPersist } from './tool-result-host'
import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
test('Given 工具结果writer When exclusive/nested/pending recovery Then 零副作用与durable pin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-retention-'))
  try {
    const coordinator = createRetentionCoordinator(['tool']); coordinator.registerWriter('tool')
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => false })
    const adapter = createCoreToolResultPersist(root, { coordinator, pins, writerId: 'tool' })
    const exclusive = coordinator.enterExclusive()
    const input = { sessionId: 'session', toolCallId: 'tool', text: 'full tool result', isJson: false }
    expect(() => adapter.persist(input)).toThrow('BUSY'); expect(readdirSync(root)).toEqual([])
    exclusive.release()
    const lease = coordinator.enterWriter('tool')
    const nested = createCoreToolResultPersist(root, { coordinator, pins, writerId: 'tool', token: lease.token })
    const result = await nested.persist(input)
    expect(result).toBeDefined(); expect(readFileSync(result!.path, 'utf8')).toBe(input.text)
    expect(pins.snapshot().pins[0]?.state).toBe('pending')
    expect(pins.snapshot().pins[0]?.objects[0]?.path).toBe(result!.path)
    lease.release(); expect(coordinator.snapshot().activeWriters).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostKey } from './process-host'
test('Given tool根symlink或已存在内容被替换 When persist Then 拒绝而不写外部/不返回假hash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-retention-path-'))
  try {
    const outside = join(root, 'outside'); mkdirSync(outside)
    symlinkSync(outside, join(root, 'tool-results'), 'dir')
    const input = { sessionId: 's', toolCallId: 't', text: 'expected', isJson: false }
    expect(() => createCoreToolResultPersist(root).persist(input)).toThrow()
    expect(readdirSync(outside)).toEqual([])
    unlinkSync(join(root, 'tool-results'))
    expect(readdirSync(outside)).toEqual([])
    const adapter = createCoreToolResultPersist(root)
    const result = await adapter.persist(input)
    writeFileSync(result!.path, 'poisoned')
    expect(() => adapter.persist(input)).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Given tool adapter逐操作token When stale/foreign及await后新parent Then 无效拒绝且同adapter可复用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-operation-token-'))
  try {
    const coordinator = createRetentionCoordinator(['tool']); coordinator.registerWriter('tool')
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => false })
    const old = coordinator.enterWriter('tool'), adapter = createCoreToolResultPersist(root, { coordinator, pins, writerId: 'tool', token: old.token })
    const input = { sessionId: 's', toolCallId: 't', text: 'bytes', isJson: false }
    const foreign = createRetentionCoordinator(['tool']); foreign.registerWriter('tool'); const f = foreign.enterWriter('tool')
    expect(() => adapter.persist(input, { retentionToken: f.token })).toThrow('INVALID_TOKEN'); f.release(); old.release()
    expect(() => adapter.persist(input, { retentionToken: old.token })).toThrow('INVALID_TOKEN'); expect(readdirSync(root)).toEqual([])
    for (let i = 0; i < 2; i++) {
      const parent = coordinator.enterWriter('tool'); await Promise.resolve()
      expect(adapter.persist(input, { retentionToken: parent.token })).not.toBeNull(); parent.release()
    }
    expect(pins.snapshot().pins).toHaveLength(2); expect(coordinator.snapshot().activeWriters).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
