import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createCoreChatAttachments } from './chat-attachments'
import { createCoreChatAttachmentParser } from './chat-attachment-parser'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() { const root = mkdtempSync(join(tmpdir(), 'core-chat-files-')); roots.push(root); const id = randomUUID(); return { root, id, files: createCoreChatAttachments(root, value => value === id) } }
describe('Core Chat附件安全', () => {
  test('Given 所属对话 When 保存文本 Then 只读回Core相对路径且无guard删除保守拒绝', async () => { const { files, id } = fixture(); const { attachment } = files.save({ conversationId: id, filename: 'hello.txt', mediaType: 'text/plain', data: Buffer.from('你好').toString('base64') }); expect(await files.extractText(attachment.localPath)).toBe('你好'); expect(() => files.remove(attachment.localPath)).toThrow('INCOMPLETE'); expect(files.readBase64(attachment.localPath)).toBe(Buffer.from('你好').toString('base64')) })
  test('Given 恶意路径或其它对话 When 读附件 Then 拒绝', () => { const { files } = fixture(); for (const path of ['/etc/passwd', '../secret', `${randomUUID()}/${randomUUID()}.txt`]) expect(() => files.readBase64(path)).toThrow() })
  test('Given 对话附件目录为symlink When 保存 Then 不写外部目录', () => { const { root, id, files } = fixture(); mkdirSync(join(root, 'attachments')); const outside = mkdtempSync(join(tmpdir(), 'core-chat-outside-')); roots.push(outside); symlinkSync(outside, join(root, 'attachments', id)); expect(() => files.save({ conversationId: id, filename: 'hello.txt', mediaType: 'text/plain', data: 'aGVsbG8=' })).toThrow('符号链接') })
  test('Given 未装配PDF解析器/损坏Base64/超限 When 保存与提取 Then 明确拒绝', async () => {
    const { files, id } = fixture()
    const input = { conversationId: id, filename: 'hello.txt', mediaType: 'text/plain', data: 'aGVsbG8=' }
    // 文档类附件本身允许保存；未装配 PDF 解析器时在提取阶段明确拒绝。
    const pdf = files.save({ ...input, filename: 'doc.pdf', mediaType: 'application/pdf', data: Buffer.from('%PDF-1.4\nfixture\n').toString('base64') }).attachment
    await expect(createCoreChatAttachmentParser(files)(pdf.localPath)).rejects.toThrow('当前 Core 未配置 PDF 解析器')
    expect(() => files.save({ ...input, data: 'bad' })).toThrow()
    expect(() => files.save({ ...input, data: 'a'.repeat(14 * 1024 * 1024) })).toThrow()
  })
  test('Given 文件为symlink When 读取 Then 拒绝', () => { const { root, id, files } = fixture(); mkdirSync(join(root, 'attachments', id), { recursive: true }); const external = join(root, 'private'); writeFileSync(external, 'private'); const name = `${randomUUID()}.txt`; symlinkSync(external, join(root, 'attachments', id, name)); expect(() => files.readBase64(`${id}/${name}`)).toThrow('符号链接') })
})

test('Given 未装配严格引用guard When 旧API请求物理删除 Then failclosed且保留附件', () => {
  const { files, id } = fixture()
  const { attachment } = files.save({ conversationId: id, filename: 'retained.txt', mediaType: 'text/plain', data: 'aGVsbG8=' })
  expect(() => files.remove(attachment.localPath)).toThrow('INCOMPLETE')
  expect(files.readBase64(attachment.localPath)).toBe('aGVsbG8=')
})

import { createRetentionCoordinator, createRetentionPinStore } from '../../../packages/session-store/src/retention-coordinator'
import { existsSync } from 'node:fs'
test('Given Chat上传pin与tombstone hooks When exclusive或已删owner Then BUSY零对象且普通读取拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-upload-pin-')); roots.push(root)
  const id = '12345678-1234-4123-8123-123456789abc'
  const coordinator = createRetentionCoordinator(['chat-upload']); coordinator.registerWriter('chat-upload')
  const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => false })
  let deleted = false
  const files = createCoreChatAttachments(root, value => value === id, { write: { coordinator, pins, writerId: 'chat-upload' }, assertWritable() { if (deleted) throw new Error('deleted') } })
  const input = { conversationId: id, filename: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }
  const exclusive = coordinator.enterExclusive()
  expect(() => files.save(input)).toThrow('BUSY'); expect(existsSync(join(root, 'attachments'))).toBe(false)
  exclusive.release()
  const { attachment } = files.save(input)
  expect(pins.snapshot().pins[0]?.owner).toEqual({ kind: 'chat', id })
  expect(pins.snapshot().pins[0]?.state).toBe('pending')
  deleted = true
  expect(() => files.readBase64(attachment.localPath)).toThrow('deleted')
  expect(() => files.save(input)).toThrow('deleted')
})

test('Given Chat save逐操作token When foreign/released及新async parent Then 同service无全局token且先拒绝无效token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-operation-token-')); roots.push(root)
  const coordinator = createRetentionCoordinator(['chat']); coordinator.registerWriter('chat')
  const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator, assertOwnedObject() {}, verifyTransfer: () => false })
  const old = coordinator.enterWriter('chat'), id = '12345678-1234-4123-8123-123456789abc'
  const files = createCoreChatAttachments(root, () => true, { write: { coordinator, pins, writerId: 'chat', token: old.token } })
  const input = { conversationId: id, filename: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }
  const foreign = createRetentionCoordinator(['chat']); foreign.registerWriter('chat'); const f = foreign.enterWriter('chat')
  expect(() => files.save(input, { retentionToken: f.token })).toThrow('INVALID_TOKEN'); f.release(); old.release()
  expect(() => files.save(input, { retentionToken: old.token })).toThrow('INVALID_TOKEN')
  expect(existsSync(join(root, 'pins'))).toBe(false); expect(existsSync(join(root, 'attachments'))).toBe(false)
  for (let i = 0; i < 2; i++) {
    const parent = coordinator.enterWriter('chat'); await Promise.resolve()
    files.save(input, { retentionToken: parent.token }); parent.release()
  }
  expect(pins.snapshot().pins).toHaveLength(2); expect(coordinator.snapshot().activeWriters).toBe(0)
})
