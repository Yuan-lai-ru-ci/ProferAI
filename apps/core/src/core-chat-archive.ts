import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ChatMessage, ConversationMeta, DiscardedSegmentRecord, FileAttachment } from '@profer/shared'
import { SESSION_BLOB_REFS_FIELD, validateSessionBlobRefs } from '@profer/shared'
import { RetentionError, type CoreRetentionWritePorts } from '../../../packages/session-store/src/retention-coordinator'
import type { SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { assertResourcePath } from './resource-paths'
import { syncDirectoryBestEffortSync } from '../../../packages/session-store/src/atomic-write'

// The existing bounded JSON route caps the complete wire request at ~2 MiB.
const LIMIT = 1_800_000
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\.[a-z0-9]{1,12})?$/i
const digest = (raw: string | Buffer) => createHash('sha256').update(raw).digest('hex')
const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
function read(path: string): Buffer | undefined {
  try {
    const checked = assertResourcePath(path), stat = lstatSync(checked)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) throw new Error('CHAT_ARCHIVE_FILE_UNSAFE')
    const fd = openSync(checked, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const raw = readFileSync(fd), current = lstatSync(assertResourcePath(path))
      if (raw.length !== stat.size || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs) throw new Error('CHAT_ARCHIVE_CONFLICT')
      return raw
    } finally { closeSync(fd) }
  } catch (e) { if (!absent(e)) throw e }
}
function write(path: string, raw: string | Buffer, replace = false) {
  const dir = dirname(assertResourcePath(path)), staging = `${path}.${randomUUID()}.tmp`
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    const fd = openSync(staging, 'wx', 0o600)
    try { writeFileSync(fd, raw); fsyncSync(fd) } finally { closeSync(fd) }
    if (replace) renameSync(staging, path)
    else { linkSync(staging, path); unlinkSync(staging) }
    for (const parent of [dir, dirname(dir)]) syncDirectoryBestEffortSync(parent)
  } finally { try { unlinkSync(staging) } catch (e) { if (!absent(e)) throw e } }
}
type Asset = { file: string; sha256: string; base64: string }
type ArchiveData = { format: 'profer.core.chat-archive.v1'; sourceId: string; title: string; archived: boolean; activePath: string[]; contextDividers: string[]; messages: ChatMessage[]; discarded: DiscardedSegmentRecord[]; assets: Asset[] }
export type CoreChatArchive = ArchiveData & { checksum: string }
interface Intent { version: 1; fingerprint: string; id: string; ts: number; completed: boolean }
function dataFor(value: Partial<CoreChatArchive>): ArchiveData {
  const { format, sourceId, title, archived, activePath, contextDividers, messages, discarded, assets } = value
  if (format !== 'profer.core.chat-archive.v1' || typeof sourceId !== 'string' || !UUID.test(sourceId) || typeof title !== 'string' || !title || title.length > 500
    || typeof archived !== 'boolean' || !Array.isArray(activePath) || !Array.isArray(contextDividers) || !Array.isArray(messages) || !Array.isArray(discarded) || !Array.isArray(assets)) throw new Error('CHAT_ARCHIVE_INVALID')
  return { format, sourceId, title, archived, activePath, contextDividers, messages, discarded, assets }
}
function storedOnly(message: ChatMessage): ChatMessage {
  const next = { ...message }
  Reflect.deleteProperty(next, SESSION_BLOB_REFS_FIELD)
  return next
}
function messagesIn(data: ArchiveData): ChatMessage[] {
  const historic = data.discarded.flatMap(seg => {
    if (!seg || typeof seg.entryId !== 'string' || !Number.isFinite(seg.discardedAt) || !['inline-edit', 'edit-resend', 'resend'].includes(seg.reason)
      || typeof seg.anchorMessageId !== 'string' || !Array.isArray(seg.segment)) throw new Error('CHAT_ARCHIVE_INVALID')
    return seg.segment
  })
  return [...data.messages, ...historic]
}
function attachmentName(owner: string, attachment: FileAttachment) {
  if (!attachment || typeof attachment.localPath !== 'string' || !attachment.localPath.startsWith(`${owner}/`) || typeof attachment.id !== 'string'
    || typeof attachment.mediaType !== 'string' || typeof attachment.filename !== 'string' || !attachment.filename || !Number.isSafeInteger(attachment.size) || attachment.size < 1) throw new Error('CHAT_ARCHIVE_ATTACHMENT_INVALID')
  const name = attachment.localPath.slice(owner.length + 1)
  if (!FILE.test(name) || name.split('.')[0] !== attachment.id) throw new Error('CHAT_ARCHIVE_ATTACHMENT_INVALID')
  return name
}
function validate(data: ArchiveData): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>(), needs = new Set<string>()
  if (Buffer.byteLength(JSON.stringify(data)) > LIMIT) throw new Error('CHAT_ARCHIVE_SIZE_LIMIT')
  for (const asset of data.assets) {
    if (!asset || typeof asset.file !== 'string' || !FILE.test(asset.file) || bytes.has(asset.file) || typeof asset.base64 !== 'string') throw new Error('CHAT_ARCHIVE_ATTACHMENT_INVALID')
    const raw = Buffer.from(asset.base64, 'base64')
    if (!raw.length || raw.toString('base64') !== asset.base64 || digest(raw) !== asset.sha256) throw new Error('CHAT_ARCHIVE_ATTACHMENT_INVALID')
    bytes.set(asset.file, raw)
  }
  for (const message of messagesIn(data)) {
    if (!message || typeof message.id !== 'string' || !message.id || !['user', 'assistant', 'system'].includes(message.role) || typeof message.content !== 'string'
      || !Number.isFinite(message.createdAt) || (message.parentId !== null && typeof message.parentId !== 'string')
      || Object.hasOwn(message, SESSION_BLOB_REFS_FIELD) || (message.attachments !== undefined && !Array.isArray(message.attachments))) throw new Error('CHAT_ARCHIVE_INVALID')
    for (const ref of message.attachments ?? []) {
      const name = attachmentName(data.sourceId, ref)
      if (bytes.get(name)?.length !== ref.size) throw new Error('CHAT_ARCHIVE_ATTACHMENT_MISSING')
      needs.add(name)
    }
  }
  if (needs.size !== bytes.size) throw new Error('CHAT_ARCHIVE_UNREFERENCED_ASSET')
  const byId = new Map(data.messages.map(message => [message.id, message]))
  if (byId.size !== data.messages.length || data.contextDividers.some(id => !byId.has(id))) throw new Error('CHAT_ARCHIVE_TREE_INVALID')
  const proved = new Set<string>()
  for (const message of data.messages) {
    const seen = new Set<string>(); let current: ChatMessage | undefined = message
    while (current && !proved.has(current.id)) {
      if (seen.has(current.id)) throw new Error('CHAT_ARCHIVE_TREE_INVALID')
      seen.add(current.id)
      if (current.parentId === null) break
      current = byId.get(current.parentId)
      if (!current) throw new Error('CHAT_ARCHIVE_TREE_INVALID')
    }
    for (const id of seen) proved.add(id)
  }
  let parent: string | null = null
  const active = new Set<string>()
  for (const id of data.activePath) {
    if (active.has(id) || byId.get(id)?.parentId !== parent) throw new Error('CHAT_ARCHIVE_TREE_INVALID')
    active.add(id); parent = id
  }
  return bytes
}

/** Session-scoped asset archive. The import journal reserves an identity before any bytes are written. */
export function createCoreChatArchive(input: {
  configDir: string
  codec: SessionPayloadCodec<ChatMessage>
  writer: CoreRetentionWritePorts
  meta(id: string): ConversationMeta | undefined
  busy(id: string): boolean
  deleted(id: string): boolean
  acceptsWorkspace(workspaceId: string): boolean
  publish(meta: ConversationMeta): void
}) {
  const messagesPath = (id: string) => join(input.configDir, 'conversations', `${id}.jsonl`)
  const discardedPath = (id: string) => join(input.configDir, 'conversations', `${id}.discarded.jsonl`)
  const attachmentPath = (id: string, name: string) => join(input.configDir, 'attachments', id, name)
  const lines = (raw: Buffer | undefined): unknown[] => {
    if (!raw) return []
    const text = raw.toString('utf8')
    if (!Buffer.from(text).equals(raw)) throw new Error('CHAT_ARCHIVE_INVALID_UTF8')
    return text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  }
  async function exportArchive(id: unknown): Promise<CoreChatArchive> {
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('INVALID_DOMAIN_REQUEST')
    const meta = input.meta(id)
    if (!meta || input.deleted(id)) throw new Error('CHAT_NOT_FOUND')
    if (input.busy(id)) throw new Error('CHAT_ARCHIVE_BUSY')
    const source = read(messagesPath(id)), sidecar = read(discardedPath(id)), snapshots = new Map<string, Buffer>()
    let budget = 0
    async function hydrate(value: unknown) {
      const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const result = input.codec.parseStored({ kind: 'chat', id: id as string }, JSON.stringify(raw))
      if (!result.ok || result.issues.length || !validateSessionBlobRefs(result.message).ok) throw new Error('CHAT_ARCHIVE_INVALID')
      const full = await input.codec.hydrate({ kind: 'chat', id: id as string }, result.message)
      if (full.issues.length) throw new Error('CHAT_ARCHIVE_MISSING_PAYLOAD')
      const message = storedOnly(full.message)
      budget += Buffer.byteLength(JSON.stringify(message))
      if (budget > LIMIT) throw new Error('CHAT_ARCHIVE_SIZE_LIMIT')
      return message
    }
    const messages: ChatMessage[] = [], discarded: DiscardedSegmentRecord[] = []
    for (const row of lines(source)) messages.push(await hydrate(row))
    for (const row of lines(sidecar)) {
      const segment = row as DiscardedSegmentRecord
      if (!Array.isArray(segment?.segment)) throw new Error('CHAT_ARCHIVE_INVALID')
      const entries: ChatMessage[] = []
      for (const message of segment.segment) entries.push(await hydrate(message))
      discarded.push({ ...segment, segment: entries })
    }
    const payload: ArchiveData = { format: 'profer.core.chat-archive.v1', sourceId: id, title: meta.title, archived: Boolean(meta.archived), activePath: meta.activePath ?? [], contextDividers: meta.contextDividers ?? [], messages, discarded, assets: [] }
    for (const message of messagesIn(payload)) for (const ref of message.attachments ?? []) {
      const name = attachmentName(id, ref), path = attachmentPath(id, name)
      if (snapshots.has(path)) continue
      const bytes = read(path)
      if (!bytes) throw new Error('CHAT_ARCHIVE_ATTACHMENT_MISSING')
      budget += Math.ceil(bytes.length / 3) * 4
      if (budget > LIMIT) throw new Error('CHAT_ARCHIVE_SIZE_LIMIT')
      snapshots.set(path, bytes); payload.assets.push({ file: name, sha256: digest(bytes), base64: bytes.toString('base64') })
    }
    const same = (a: Buffer | undefined, b: Buffer | undefined) => a?.toString('base64') === b?.toString('base64')
    if (input.busy(id) || input.deleted(id) || JSON.stringify(input.meta(id)) !== JSON.stringify(meta) || !same(read(messagesPath(id)), source) || !same(read(discardedPath(id)), sidecar)
      || [...snapshots].some(([path, raw]) => !same(read(path), raw))) throw new Error('CHAT_ARCHIVE_CONFLICT')
    validate(payload)
    return { ...payload, checksum: digest(JSON.stringify(payload)) }
  }
  function importArchive(value: unknown, workspaceId: unknown, operationId: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || (workspaceId !== null && (typeof workspaceId !== 'string' || !input.acceptsWorkspace(workspaceId)))
      || typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(operationId)) throw new Error('INVALID_DOMAIN_REQUEST')
    const archive = value as CoreChatArchive, data = dataFor(archive), assets = validate(data)
    if (archive.checksum !== digest(JSON.stringify(data))) throw new Error('CHAT_ARCHIVE_INVALID_CHECKSUM')
    const fingerprint = digest(JSON.stringify([archive.checksum, workspaceId]))
    const journal = join(input.configDir, 'core-layout-transfers', `chat-${digest(operationId)}.json`)
    const lease = input.writer.coordinator.enterWriter(input.writer.writerId)
    try {
      const existing = read(journal)
      const intent: Intent = existing ? JSON.parse(existing.toString('utf8')) : { version: 1, fingerprint, id: randomUUID(), ts: Date.now(), completed: false }
      if (!intent || intent.version !== 1 || intent.fingerprint !== fingerprint || !UUID.test(intent.id) || !Number.isFinite(intent.ts) || typeof intent.completed !== 'boolean') throw new Error('CHAT_ARCHIVE_CONFLICT')
      if (input.deleted(intent.id)) throw new Error('CHAT_ARCHIVE_CONFLICT')
      const current = input.meta(intent.id)
      if (intent.completed) { if (!current) throw new Error('CHAT_ARCHIVE_CONFLICT'); return current }
      if (!existing) write(journal, JSON.stringify(intent))
      const meta: ConversationMeta = { id: intent.id, title: data.title, archived: data.archived, createdAt: intent.ts, updatedAt: intent.ts, activePath: data.activePath, contextDividers: data.contextDividers, ...(workspaceId !== null ? { workspaceId } : {}) }
      const rewrite = (stored: ChatMessage): ChatMessage => ({ ...stored, ...(stored.attachments ? { attachments: stored.attachments.map(ref => ({ ...ref, localPath: `${intent.id}/${attachmentName(data.sourceId, ref)}` })) } : {}) })
      const encode = (items: readonly unknown[]) => items.map(item => JSON.stringify(item) + '\n').join('')
      function ensure(path: string, raw: Buffer) {
        const prior = read(path)
        if (prior) { if (!prior.equals(raw)) throw new Error('CHAT_ARCHIVE_CONFLICT'); return }
        if (current) throw new Error('CHAT_ARCHIVE_CONFLICT')
        write(path, raw)
      }
      if (current && (current.workspaceId !== meta.workspaceId || current.createdAt !== meta.createdAt)) throw new Error('CHAT_ARCHIVE_CONFLICT')
      const pins = input.writer.pins.snapshot()
      if (pins.blockers.length) throw new RetentionError('PIN_BLOCKED')
      for (const [name, bytes] of assets) {
        const path = attachmentPath(intent.id, name), objectId = `${intent.id}/${name}`, sha256 = digest(bytes)
        if (!pins.pins.some(pin => pin.writerId === input.writer.writerId && pin.owner.kind === 'chat' && pin.owner.id === intent.id && pin.objects.some(o => o.path === path && o.objectId === objectId && o.sha256 === sha256 && o.bytes === bytes.length))) {
          if (current) throw new Error('CHAT_ARCHIVE_CONFLICT')
          input.writer.pins.create({ owner: { kind: 'chat', id: intent.id }, writerId: input.writer.writerId, objects: [{ path, objectId, sha256, bytes: bytes.length }] }, lease.token)
        }
        ensure(path, bytes)
      }
      ensure(messagesPath(intent.id), Buffer.from(encode(data.messages.map(rewrite))))
      if (data.discarded.length) ensure(discardedPath(intent.id), Buffer.from(encode(data.discarded.map(segment => ({ ...segment, segment: segment.segment.map(rewrite) })))))
      if (!current) input.publish(meta)
      write(journal, JSON.stringify({ ...intent, completed: true }), true)
      return input.meta(intent.id) ?? meta
    } finally { lease.release() }
  }
  return { exportArchive, importArchive }
}
