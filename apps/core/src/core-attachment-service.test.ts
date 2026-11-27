import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
import { saveCoreAttachment, saveCoreSessionFile, CORE_ATTACHMENT_MAX_BYTES } from './core-attachment-service'

test('Core附件保存使用唯一私有目录，拒绝文件名/大小/非法base64并可读回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-attachment-'))
  try {
    const base64 = Buffer.from('fixture attachment').toString('base64')
    const first = saveCoreAttachment(root, 'session-1', 'photo.png', base64)
    const second = saveCoreAttachment(root, 'session-1', 'photo.png', base64)
    expect(first.filename).toBe('photo.png')
    expect(first.path).not.toBe(second.path)
    expect(await readFile(first.path, 'utf8')).toBe('fixture attachment')
    expect(second.size).toBe(Buffer.byteLength('fixture attachment'))
    for (const filename of ['../escape.txt', 'a/b.txt', 'a\\b.txt', 'a.txt.', 'CON', 'a\u0000.txt', '']) {
      expect(() => saveCoreAttachment(root, 'session-1', filename, base64)).toThrow('文件名无效')
    }
    expect(() => saveCoreAttachment(root, '../outside', 'a.txt', base64)).toThrow('身份无效')
    expect(() => saveCoreAttachment(root, 'session-1', 'a.txt', 'not base64')).toThrow('Base64')
    expect(() => saveCoreAttachment(root, 'session-1', 'a.txt', Buffer.alloc(CORE_ATTACHMENT_MAX_BYTES + 1).toString('base64'))).toThrow('超过10MB')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given exclusive与durable upload pin When Agent上传 Then BUSY零目录且pin先于对象', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-upload-retention-'))
  try {
    const coordinator = createRetentionCoordinator(['upload']); coordinator.registerWriter('upload')
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject: () => {}, verifyTransfer: () => false })
    const ports = { coordinator, pins, writerId: 'upload' }
    const lease = coordinator.enterExclusive()
    expect(() => saveCoreAttachment(root, 's', 'a.txt', 'aGk=', ports)).toThrow('BUSY')
    expect(readdirSync(root)).toEqual([])
    lease.release()
    const saved = saveCoreAttachment(root, 's', 'a.txt', 'aGk=', ports)
    expect(pins.snapshot().pins[0]?.objects.map(item => item.path)).toContain(saved.path)
    expect(pins.snapshot().pins[0]?.objects).toHaveLength(2)
    expect(pins.snapshot().pins[0]?.state).toBe('pending')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given Agent逐操作parent token When foreign/released或await后换parent Then 无效拒绝且不依赖options旧token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-operation-token-'))
  try {
    const coordinator = createRetentionCoordinator(['upload']); coordinator.registerWriter('upload')
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => false })
    const old = coordinator.enterWriter('upload'), ports = { coordinator, pins, writerId: 'upload', token: old.token }
    const foreign = createRetentionCoordinator(['upload']); foreign.registerWriter('upload'); const f = foreign.enterWriter('upload')
    expect(() => saveCoreAttachment(root, 's', 'a.txt', 'aGk=', ports, { retentionToken: f.token })).toThrow('INVALID_TOKEN'); f.release()
    old.release()
    expect(() => saveCoreAttachment(root, 's', 'a.txt', 'aGk=', ports, { retentionToken: old.token })).toThrow('INVALID_TOKEN')
    expect(readdirSync(root)).toEqual([])
    for (let i = 0; i < 2; i++) {
      const parent = coordinator.enterWriter('upload'); await Promise.resolve()
      saveCoreAttachment(root, 's', 'a.txt', 'aGk=', ports, { retentionToken: parent.token })
      parent.release()
    }
    expect(pins.snapshot().pins).toHaveLength(2); expect(coordinator.snapshot().activeWriters).toBe(0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('会话文件导入直接落工作台根目录，同名避让并保留工作台外保护副本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-session-file-'))
  try {
    const base64 = Buffer.from('column_a,column_b\n1,2\n').toString('base64')
    const first = saveCoreSessionFile(root, 'session-1', 'data.csv', base64)
    const second = saveCoreSessionFile(root, 'session-1', 'data.csv', base64)

    // 用户与 Agent 在会话文件树根目录直接可见，不再套 attachments/<上传ID>/。
    expect(first.path).toBe(join(root, 'session-workspaces', 'session-1', 'data.csv'))
    expect(first.filename).toBe('data.csv')
    expect(second.filename).toBe('data-1.csv')
    expect(second.path).toBe(join(root, 'session-workspaces', 'session-1', 'data-1.csv'))
    expect(await readFile(first.path, 'utf8')).toBe('column_a,column_b\n1,2\n')
    expect(await readFile(second.path, 'utf8')).toBe('column_a,column_b\n1,2\n')

    // 工作台外保护副本：一次导入一个批次目录。
    const backups = await readdir(join(root, 'agent-attachment-backups', 'session-1'))
    expect(backups).toHaveLength(2)

    for (const filename of ['../escape.txt', 'a/b.txt', 'a.txt.', 'CON', '']) {
      expect(() => saveCoreSessionFile(root, 'session-1', filename, base64)).toThrow('文件名无效')
    }
    expect(() => saveCoreSessionFile(root, '../outside', 'a.txt', base64)).toThrow('身份无效')
    expect(() => saveCoreSessionFile(root, 'session-1', 'a.txt', 'not base64')).toThrow('Base64')
    expect(() => saveCoreSessionFile(root, 'session-1', 'a.txt', Buffer.alloc(CORE_ATTACHMENT_MAX_BYTES + 1).toString('base64'))).toThrow('超过10MB')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given 会话文件导入携带回收端口 When 写入 Then 先登记pending pin再落盘且主文件与保护副本都入账', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-session-file-retention-'))
  try {
    const coordinator = createRetentionCoordinator(['upload']); coordinator.registerWriter('upload')
    const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject: () => {}, verifyTransfer: () => false })
    const ports = { coordinator, pins, writerId: 'upload' }
    const lease = coordinator.enterExclusive()
    expect(() => saveCoreSessionFile(root, 'session-1', 'data.csv', 'YSxiCg==', ports)).toThrow('BUSY')
    expect(readdirSync(root)).toEqual([])
    lease.release()

    const saved = saveCoreSessionFile(root, 'session-1', 'data.csv', 'YSxiCg==', ports)
    const pin = pins.snapshot().pins[0]!
    expect(pin.state).toBe('pending')
    expect(pin.owner).toEqual({ kind: 'agent', id: 'session-1' })
    const paths = pin.objects.map(item => item.path)
    expect(paths).toHaveLength(2)
    expect(paths[0]).toBe(saved.path)
    expect(paths[1]).toContain(join('agent-attachment-backups', 'session-1', 'import-'))
    for (const path of paths) expect(await readFile(path, 'utf8')).toBe('a,b\n')
    expect(coordinator.snapshot().activeWriters).toBe(0)
  } finally { await rm(root, { recursive: true, force: true }) }
})