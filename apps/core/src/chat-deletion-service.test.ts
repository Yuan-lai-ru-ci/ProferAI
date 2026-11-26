import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createChatDeletionService } from './chat-deletion-service'
import { createRetentionCoordinator } from '../../../packages/session-store/src/retention-coordinator'
const id = '00000000-0000-4000-8000-000000000001'
test('Given 删除 When hide被调用 Then tombstone已durable，失败和重启阻late写且重试幂等', () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-tombstone-'))
  try {
    const coordinator = createRetentionCoordinator(['chat-delete']); coordinator.registerWriter('chat-delete')
    let service = createChatDeletionService({ configDir: root, coordinator, writerId: 'chat-delete' })
    const input = { conversationId: id, operationId: 'op' }
    expect(() => service.request(input, { hideConversation() {
      expect(readFileSync(join(root, 'core-chat-deletions.json'), 'utf8')).toContain(id)
      expect(service.isDeleted(id)).toBe(true)
      throw new Error('index unavailable')
    } })).toThrow('index unavailable')
    service = createChatDeletionService({ configDir: root, coordinator, writerId: 'chat-delete' })
    expect(() => service.assertWritable(id)).toThrow('deleted')
    expect(service.request(input, { hideConversation() {} })).toMatchObject({ status: 'completed', reclaim: 'deferred' })
    expect(service.request(input, { hideConversation() { throw new Error('must not replay') } }).status).toBe('completed')
    expect(() => service.request({ ...input, conversationId: '00000000-0000-4000-8000-000000000002' }, { hideConversation() {} })).toThrow('CONFLICT')
    expect(() => service.request({ conversationId: 'agent-id', operationId: 'other' }, { hideConversation() {} })).toThrow()
    writeFileSync(join(root, 'core-chat-deletions.json'), '{bad')
    expect(() => createChatDeletionService({ configDir: root, coordinator, writerId: 'chat-delete' })).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('Given exclusive When Chat删除 Then BUSY且无tombstone/index副作用', () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-delete-busy-'))
  try {
    const coordinator = createRetentionCoordinator(['chat-delete']); coordinator.registerWriter('chat-delete')
    const service = createChatDeletionService({ configDir: root, coordinator, writerId: 'chat-delete' })
    const lease = coordinator.enterExclusive(); let hidden = false
    expect(() => service.request({ conversationId: id, operationId: 'op' }, { hideConversation() { hidden = true } })).toThrow('BUSY')
    expect(hidden).toBe(false); expect(service.snapshot().records).toEqual([]); lease.release()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Given 已持久墓碑ledger丢失 When hook检查 Then 拒绝而不允许复活', () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-delete-missing-'))
  try {
    const coordinator = createRetentionCoordinator(['delete']); coordinator.registerWriter('delete')
    const service = createChatDeletionService({ configDir: root, coordinator, writerId: 'delete' })
    service.request({ conversationId: id, operationId: 'op' }, { hideConversation() {} })
    rmSync(join(root, 'core-chat-deletions.json'))
    expect(() => service.assertWritable(id)).toThrow('INCOMPLETE')
    expect(() => createChatDeletionService({ configDir: root, coordinator, writerId: 'delete' })).toThrow('INCOMPLETE')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Given hide hook嵌套另一删除 When 两个操作返回 Then ledger不丢另一墓碑', () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-delete-nested-'))
  try {
    const coordinator = createRetentionCoordinator(['delete']); coordinator.registerWriter('delete')
    const service = createChatDeletionService({ configDir: root, coordinator, writerId: 'delete' })
    const other = '00000000-0000-4000-8000-000000000002'
    service.request({ conversationId: id, operationId: 'outer' }, { hideConversation() {
      service.request({ conversationId: other, operationId: 'inner' }, { hideConversation() {} })
    } })
    expect(service.isDeleted(id)).toBe(true); expect(service.isDeleted(other)).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Given Chat删除逐操作parent token When foreign/released及换parent Then 无效无墓碑，hide收到live child token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-delete-operation-token-'))
  try {
    const coordinator = createRetentionCoordinator(['delete']); coordinator.registerWriter('delete')
    const old = coordinator.enterWriter('delete'), service = createChatDeletionService({ configDir: root, coordinator, writerId: 'delete', token: old.token })
    const input = { conversationId: id, operationId: 'op' }, ports = { hideConversation(_id: string, token: typeof old.token) { coordinator.assertWriter(token, 'delete'); expect(() => coordinator.enterExclusive()).toThrow('BUSY') } }
    const foreign = createRetentionCoordinator(['delete']); foreign.registerWriter('delete'); const f = foreign.enterWriter('delete')
    expect(() => service.request(input, ports, { retentionToken: f.token })).toThrow('INVALID_TOKEN'); f.release(); old.release()
    expect(() => service.request(input, ports, { retentionToken: old.token })).toThrow('INVALID_TOKEN')
    expect(service.snapshot().records).toEqual([])
    const parent = coordinator.enterWriter('delete'); await Promise.resolve()
    expect(service.request(input, ports, { retentionToken: parent.token }).status).toBe('completed'); parent.release()
    const next = coordinator.enterWriter('delete'); await Promise.resolve()
    expect(service.request(input, ports, { retentionToken: next.token }).status).toBe('completed'); next.release()
    expect(coordinator.snapshot().activeWriters).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
