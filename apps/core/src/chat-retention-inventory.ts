import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validateSessionBlobRefs, type ChatMessage } from '@profer/shared'
import type { SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import type { RetentionInventory, RetentionRawReferences } from './retention-collector'
import { assertResourcePath } from './resource-paths'

const idPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const chatId = new RegExp(`^${idPattern}$`, 'i')
const filename = new RegExp(`^${idPattern}(?:\\.[a-z0-9]{1,12})?$`, 'i')
const chatFile = new RegExp(`^(${idPattern})(\\.discarded)?\\.jsonl$`, 'i')
const MAX_FILE_BYTES = 128 * 1024 * 1024
const MAX_ITEMS = 50_000
function children(path: string): string[] {
  assertResourcePath(path)
  try { if (!lstatSync(path).isDirectory()) throw new Error('CHAT_RETENTION_ROOT_INVALID') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const directory = readdirSync(path).sort()
  if (directory.length > MAX_ITEMS) throw new Error('CHAT_RETENTION_INVENTORY_LIMIT')
  return directory
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CHAT_RETENTION_FORMAT_UNKNOWN')
  return value as Record<string, unknown>
}
/** Root-local portion only; consumers combine it with Agent/native/rewind/backup inventories.
 * Tombstoned histories are still references until archived by an independently proved transaction.
 */
export function readCoreChatRetentionInventory(configDir: string, codec: SessionPayloadCodec<ChatMessage>): RetentionInventory {
  const root = resolve(configDir), rootId = 'core-config', attachments = join(root, 'attachments')
  const inventory: RetentionInventory = { roots: [{ rootId, path: root }], coverage: ['chat', 'request'], sources: [], candidates: [], blockers: [] }
  function add(path: string): void {
    const stat = lstatSync(assertResourcePath(path))
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error('CHAT_RETENTION_FILE_UNSAFE')
    if (inventory.sources.length + inventory.candidates.length >= MAX_ITEMS) throw new Error('CHAT_RETENTION_INVENTORY_LIMIT')
  }
  const appendAttachment = (localPath: unknown, refs: RetentionRawReferences): void => {
    if (typeof localPath !== 'string') throw new Error('CHAT_RETENTION_ATTACHMENT_INVALID')
    const [id, file, ...extra] = localPath.split('/')
    if (!id || !file || extra.length || !chatId.test(id) || !filename.test(file)) throw new Error('CHAT_RETENTION_ATTACHMENT_INVALID')
    refs.paths.push(join(attachments, id, file))
  }
  function appendMessage(value: unknown, owner: string, refs: RetentionRawReferences): void {
    // 旧线性 Chat 记录没有 parentId；conversation-store 读取时会补 null，保留清单必须同样兼容。
    const normalized = value && typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value, 'parentId')
      ? { ...value, parentId: null }
      : value
    const parsed = codec.parseStored({ kind: 'chat', id: owner }, JSON.stringify(normalized))
    if (!parsed.ok || parsed.issues.length) throw new Error('CHAT_RETENTION_MESSAGE_INVALID')
    const hashes = validateSessionBlobRefs(parsed.message)
    if (!hashes.ok) throw new Error('CHAT_RETENTION_BLOB_REFS_INVALID')
    refs.hashes.push(...hashes.refs.map(ref => ref.hash))
    if (parsed.message.attachments !== undefined && !Array.isArray(parsed.message.attachments)) throw new Error('CHAT_RETENTION_ATTACHMENT_INVALID')
    for (const item of parsed.message.attachments ?? []) appendAttachment(object(item).localPath, refs)
  }
  const reader = (read: (line: string, refs: RetentionRawReferences) => void) => (bytes: Buffer): RetentionRawReferences => {
    const text = bytes.toString('utf8'), refs: RetentionRawReferences = { hashes: [], paths: [], issues: [] }
    if (!Buffer.from(text).equals(bytes)) return { ...refs, issues: ['invalid-utf8'] }
    for (const [index, line] of text.split('\n').entries()) if (line.trim()) {
      try { read(line, refs) } catch (error) { refs.issues.push(`line:${index + 1}:${error instanceof Error ? error.message : String(error)}`) }
    }
    return refs
  }
  const messages = join(root, 'conversations')
  for (const file of children(messages)) {
    const match = chatFile.exec(file)
    if (!match) { inventory.blockers.push(`unclassified-chat-entry:${file}`); continue }
    const owner = match[1]!, discarded = !!match[2]
    const path = join(messages, file)
    add(path)
    inventory.sources.push({ sourceId: path, kind: 'chat', rootId, path, readReferences: reader((line, refs) => {
      const value: unknown = JSON.parse(line)
      if (!discarded) return appendMessage(value, owner, refs)
      const segment = object(value).segment
      if (!Array.isArray(segment)) throw new Error('CHAT_RETENTION_DISCARDED_INVALID')
      for (const item of segment) appendMessage(item, owner, refs)
    }) })
  }
  const requests = join(root, 'chat-requests')
  for (const owner of children(requests)) {
    if (!chatId.test(owner)) { inventory.blockers.push(`unclassified-chat-request-owner:${owner}`); continue }
    const dir = join(requests, owner)
    for (const file of children(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) { inventory.blockers.push(`unclassified-chat-request:${owner}/${file}`); continue }
      const path = join(dir, file)
      add(path)
      inventory.sources.push({ sourceId: path, kind: 'request', rootId, path, readReferences: bytes => {
        const text = bytes.toString('utf8')
        if (!Buffer.from(text).equals(bytes)) throw new Error('CHAT_RETENTION_INVALID_UTF8')
        const refs: RetentionRawReferences = { hashes: [], paths: [], issues: [] }
        const record = object(JSON.parse(text))
        if (record.version !== 1 || record.conversationId !== owner || !['prepared', 'branch_committed', 'running', 'terminal'].includes(String(record.phase))) throw new Error('CHAT_RETENTION_REQUEST_INVALID')
        if (record.admission === undefined && record.phase === 'terminal') return refs
        const admission = object(record.admission)
        if (!Array.isArray(admission.attachmentDigests)) throw new Error('CHAT_RETENTION_REQUEST_INVALID')
        appendMessage(admission.userMessage, owner, refs)
        for (const entry of admission.attachmentDigests) appendAttachment(object(entry).localPath, refs)
        return refs
      } })
    }
  }
  for (const owner of children(attachments)) {
    if (!chatId.test(owner)) { inventory.blockers.push(`unclassified-chat-attachment-owner:${owner}`); continue }
    const dir = join(attachments, owner)
    for (const file of children(dir)) {
      if (!filename.test(file)) { inventory.blockers.push(`unclassified-chat-attachment:${owner}/${file}`); continue }
      const path = join(dir, file)
      add(path)
      inventory.candidates.push({ objectId: `${owner}/${file}`, rootId, path })
    }
  }
  return inventory
}
