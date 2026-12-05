import { createHash } from 'node:crypto'
import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ChatMessage } from '@profer/shared'
import { CHAT_INLINE_PAYLOAD_MAX_LENGTH, validateSessionBlobRefs, parseSessionBlobPath } from '@profer/shared'
import { createChatPayloadCodec, type PayloadWriteContext, type SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { RetentionError, type CoreRetentionWritePorts, type RetentionCoordinator, type RetentionPin, type RetentionPinStore, type RetentionToken } from '../../../packages/session-store/src/retention-coordinator'
import { blobPath, readBlob, readBlobSync, writeBlobSync } from '../../../packages/session-store/src/blob-store'
import { syncDirectoryBestEffortSync } from '../../../packages/session-store/src/atomic-write'

export const CHAT_PAYLOAD_WRITER_ID = 'core-chat-payload'
export const CHAT_CONVERSATION_WRITER_ID = 'core-chat-conversation'
export const CHAT_REQUEST_WRITER_ID = 'core-chat-request'
export const CHAT_PAYLOAD_WRITERS = [CHAT_PAYLOAD_WRITER_ID, CHAT_CONVERSATION_WRITER_ID, CHAT_REQUEST_WRITER_ID] as const

export interface CoreChatPayloadOperation {
  readonly context: PayloadWriteContext
  complete(evidence: { sourceId: string; revision: string }): void
  release(): void
}

export interface CoreChatPayloadHost {
  readonly codec: SessionPayloadCodec<ChatMessage>
  readonly coordinator: RetentionCoordinator
  readonly pins: RetentionPinStore
  readonly writerIds: typeof CHAT_PAYLOAD_WRITERS
  begin(writerId: typeof CHAT_CONVERSATION_WRITER_ID | typeof CHAT_REQUEST_WRITER_ID, conversationId: string, parent?: PayloadWriteContext): CoreChatPayloadOperation
  withConversationWrite<T>(conversationId: string | undefined, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T
  withRequestWrite<T>(conversationId: string, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T
  completeFromFile(operation: CoreChatPayloadOperation, sourceId: string): void
  writeRequest(path: string, bytes: string, context?: PayloadWriteContext): void
  retireAdmission(conversationId: string, runId: string, retire: (context: PayloadWriteContext) => void): void
  recover(): string[]
  retentionValidator(): {
    assertOwnedObject(object: { objectId: string; path: string; sha256?: string; bytes?: number }, owner: { kind: 'agent' | 'chat'; id: string }, writerId: string): void
    verifyTransfer(pin: RetentionPin, evidence: { sourceId: string; revision: string }): boolean
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

/** Owns admission and blob pins; caller supplies the shared runtime coordinator and pin store. */
export function createCoreChatPayloadHost(options: {
  configDir: string
  coordinator: RetentionCoordinator
  pins: RetentionPinStore
  writeBlob?: (content: string) => { hash: string; bytes: number }
  readBlob?: (hash: string) => Promise<string | null>
}) : CoreChatPayloadHost {
  const root = resolve(options.configDir)
  const blobRoot = join(root, 'blobs')
  const operations = new Map<RetentionToken, { conversationId: string; pins: string[]; writerId: typeof CHAT_CONVERSATION_WRITER_ID | typeof CHAT_REQUEST_WRITER_ID }>()
  const requestTokens = new Map<RetentionToken, RetentionToken>()
  for (const writerId of CHAT_PAYLOAD_WRITERS) options.coordinator.registerWriter(writerId)
  function assertOwned(object: { objectId: string; path: string; sha256?: string; bytes?: number }, owner: { kind: 'agent' | 'chat'; id: string }, writerId: string): void {
    if (writerId !== CHAT_PAYLOAD_WRITER_ID || owner.kind !== 'chat' || !UUID.test(owner.id)
      || !/^[0-9a-f]{64}$/.test(object.sha256 ?? '') || !Number.isSafeInteger(object.bytes) || object.bytes! < 0) throw new RetentionError('PIN_BLOCKED', 'invalid Chat payload ownership')
    const expected = blobPath({ blobsDir: blobRoot }, `sha256:${object.sha256}`)
    if (object.objectId !== `sha256:${object.sha256}` || resolve(object.path) !== expected) throw new RetentionError('PIN_BLOCKED', 'Chat payload path is not host-owned')
  }
  const codec = createChatPayloadCodec({
    write(owner, content, context) {
      if (owner.kind !== 'chat' || !UUID.test(owner.id)) throw new RetentionError('PIN_BLOCKED', 'invalid Chat payload owner')
      const token = context?.retentionToken
      if (!token) throw new RetentionError('INVALID_TOKEN', 'Chat payload write requires an admitted writer')
      options.coordinator.assertWriter(token)
      const operation = operations.get(token)
      if (!operation || operation.conversationId !== owner.id) throw new RetentionError('INVALID_TOKEN', 'Chat payload owner does not match writer')
      const ref = { hash: `sha256:${digest(content)}`, bytes: Buffer.byteLength(content, 'utf8') }
      const path = blobPath({ blobsDir: blobRoot }, ref.hash)
      const pin = options.pins.create({ owner: { kind: 'chat', id: owner.id }, writerId: CHAT_PAYLOAD_WRITER_ID,
        objects: [{ objectId: ref.hash, path, sha256: ref.hash.slice(7), bytes: ref.bytes }] }, token)
      operation.pins.push(pin.pinId)
      const written = (options.writeBlob ?? (value => writeBlobSync({ blobsDir: blobRoot }, value)))(content)
      if (written.hash !== ref.hash || written.bytes !== ref.bytes) throw new RetentionError('PIN_BLOCKED', 'Chat blob integrity mismatch')
      return written
    },
    read: (owner, ref) => {
      if (owner.kind !== 'chat' || !UUID.test(owner.id)) throw new RetentionError('PIN_BLOCKED', 'invalid Chat payload owner')
      return (options.readBlob ?? (hash => readBlob({ blobsDir: blobRoot }, hash)))(ref.hash)
    },
    // Chat 目前没有 payload resolve 通道；保持行内写入，已有引用仍可被显式 hydrate。
  }, { maxLength: CHAT_INLINE_PAYLOAD_MAX_LENGTH })
  function begin(writerId: typeof CHAT_CONVERSATION_WRITER_ID | typeof CHAT_REQUEST_WRITER_ID, conversationId: string, parent?: PayloadWriteContext): CoreChatPayloadOperation {
    if (!UUID.test(conversationId)) throw new Error('Chat对话身份无效')
    if (parent?.retentionToken) {
      options.coordinator.assertWriter(parent.retentionToken)
      const parentOperation = operations.get(parent.retentionToken)
      if (!parentOperation || parentOperation.conversationId !== conversationId) throw new RetentionError('INVALID_TOKEN', 'Chat owner differs from live parent operation')
    }
    const roleLease = options.coordinator.enterWriter(writerId, parent?.retentionToken)
    let lease: ReturnType<RetentionCoordinator['enterWriter']>
    try { lease = options.coordinator.enterWriter(CHAT_PAYLOAD_WRITER_ID, roleLease.token) }
    catch (error) { roleLease.release(); throw error }
    operations.set(lease.token, { conversationId, pins: [], writerId })
    if (writerId === CHAT_REQUEST_WRITER_ID) requestTokens.set(lease.token, roleLease.token)
    let completed = false
    let released = false
    return {
      context: { retentionToken: lease.token },
      complete(evidence) {
        if (completed || released) throw new RetentionError('INVALID_TOKEN', 'Chat operation already finished')
        options.coordinator.assertWriter(lease.token, CHAT_PAYLOAD_WRITER_ID)
        const state = operations.get(lease.token)!
        for (const pinId of state.pins) options.pins.transfer(pinId, evidence, lease.token)
        for (const pinId of state.pins) options.pins.retireTransferred(pinId, lease.token)
        state.pins.length = 0
        completed = true
      },
      release() {
        if (released) return
        released = true
        operations.delete(lease.token)
        requestTokens.delete(lease.token)
        lease.release()
        roleLease.release()
      },
    }
  }
  function completeFromFile(operation: CoreChatPayloadOperation, sourceId: string): void {
    const state = operations.get(operation.context.retentionToken!)
    if (!state?.pins.length) return
    const expected = join(root, 'conversations', `${state.conversationId}.jsonl`)
    if (resolve(sourceId) !== expected) throw new RetentionError('PIN_BLOCKED', 'Chat source path is not host-owned')
    assertRegularNoSymlink(root, sourceId)
    const raw = readFileSync(sourceId, 'utf8')
    operation.complete({ sourceId, revision: digest(raw) })
  }
  function withConversationWrite<T>(conversationId: string | undefined, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T {
    if (conversationId === undefined) {
      if (parent?.retentionToken) {
        options.coordinator.assertWriter(parent.retentionToken)
        if (!operations.has(parent.retentionToken)) throw new RetentionError('INVALID_TOKEN', 'Chat index parent is not live')
      }
      const roleLease = options.coordinator.enterWriter(CHAT_CONVERSATION_WRITER_ID, parent?.retentionToken)
      try { return write({ retentionToken: roleLease.token }) } finally { roleLease.release() }
    }
    const operation = begin(CHAT_CONVERSATION_WRITER_ID, conversationId, parent)
    try {
      const value = write(operation.context)
      completeFromFile(operation, join(root, 'conversations', `${conversationId}.jsonl`))
      return value
    } finally { operation.release() }
  }
  function withRequestWrite<T>(conversationId: string, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T {
    const operation = begin(CHAT_REQUEST_WRITER_ID, conversationId, parent)
    try { return write(operation.context) } finally { operation.release() }
  }
  function writeRequest(file: string, bytes: string, context?: PayloadWriteContext): void {
    const token = context?.retentionToken
    if (!token) throw new RetentionError('INVALID_TOKEN', 'Chat request write requires an admitted writer')
    options.coordinator.assertWriter(token, CHAT_PAYLOAD_WRITER_ID)
    const operation = operations.get(token)
    const requestToken = requestTokens.get(token)
    if (!operation || operation.writerId !== CHAT_REQUEST_WRITER_ID || !requestToken) throw new RetentionError('INVALID_TOKEN', 'Chat request writer is not active')
    options.coordinator.assertWriter(requestToken, CHAT_REQUEST_WRITER_ID)
    let record: { conversationId?: unknown; runId?: unknown }
    try { record = JSON.parse(bytes) } catch { throw new RetentionError('PIN_BLOCKED', 'invalid Chat request record') }
    if (record.conversationId !== operation.conversationId || typeof record.runId !== 'string' || !record.runId || record.runId.length > 200) throw new RetentionError('PIN_BLOCKED', 'Chat request owner mismatch')
    const expected = join(root, 'chat-requests', operation.conversationId, `${createHash('sha256').update(record.runId).digest('hex')}.json`)
    if (resolve(file) !== expected) throw new RetentionError('PIN_BLOCKED', 'Chat request path is not host-owned')
    const directory = join(root, 'chat-requests', operation.conversationId)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = `${file}.tmp`
    let committed = false
    try {
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
      try { writeFileSync(fd, bytes, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temporary, file)
      committed = true
    } finally {
      if (!committed) { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
    }
    syncDirectoryBestEffortSync(directory)
  }
  function retireAdmission(conversationId: string, runId: string, retire: (context: PayloadWriteContext) => void): void {
    if (!runId || runId.length > 200) throw new RetentionError('PIN_BLOCKED', 'invalid Chat runId')
    withRequestWrite(conversationId, context => {
      if (!context) throw new RetentionError('INVALID_TOKEN', 'Chat request writer context is missing')
      retire(context)
    })
  }
  function recover(): string[] {
    const lease = options.coordinator.enterWriter(CHAT_PAYLOAD_WRITER_ID)
    try {
      const recovered: string[] = []
      for (const pin of options.pins.snapshot().pins.filter(item => item.writerId === CHAT_PAYLOAD_WRITER_ID && item.state === 'pending')) {
        if (pin.owner.kind !== 'chat' || !UUID.test(pin.owner.id)) continue
        const sourceId = join(root, 'conversations', `${pin.owner.id}.jsonl`)
        let raw: string
        try { assertRegularNoSymlink(root, sourceId); raw = readFileSync(sourceId, 'utf8') } catch { continue }
        const evidence = { sourceId, revision: digest(raw) }
        try {
          assertChatPayloadTransfer(root, pin, evidence, raw)
          options.pins.transfer(pin.pinId, evidence, lease.token)
          recovered.push(pin.pinId)
        } catch { /* Unreferenced or ambiguous pending pins remain blockers. */ }
      }
      // 恢复后仍待处理的 Chat payload pin 表示上一进程在写盘中途退出；其对象必须仍完整。
      // 对象丢失/损坏时无法判定这次写入是否需要它，失败关闭，不能带着损坏状态继续启动。
      for (const pin of options.pins.snapshot().pins.filter(item => item.writerId === CHAT_PAYLOAD_WRITER_ID && item.state === 'pending')) {
        if (pin.owner.kind !== 'chat' || !UUID.test(pin.owner.id)) continue
        for (const object of pin.objects) {
          let content: string | null = null
          try { content = readBlobSync({ blobsDir: blobRoot }, object.objectId) } catch { content = null }
          if (content === null || (object.bytes !== undefined && Buffer.byteLength(content, 'utf8') !== object.bytes)) {
            throw new RetentionError('PIN_BLOCKED', `Chat payload object missing or corrupt: ${pin.pinId}`)
          }
        }
      }
      options.pins.recoverTransfers(CHAT_PAYLOAD_WRITER_ID, lease.token)
      return recovered
    } finally { lease.release() }
  }
  return { codec, coordinator: options.coordinator, pins: options.pins, writerIds: CHAT_PAYLOAD_WRITERS, begin, withConversationWrite, withRequestWrite, completeFromFile, writeRequest, retireAdmission, recover,
    retentionValidator: () => ({ assertOwnedObject: assertOwned, verifyTransfer: (pin, evidence) => {
      try { assertRegularNoSymlink(root, evidence.sourceId); return assertTransferEvidence(root, pin, evidence, readFileSync(evidence.sourceId, 'utf8')) } catch { return false }
    } }),
  }
}

function assertRegularNoSymlink(root: string, path: string): void {
  if (lstatSync(root).isSymbolicLink()) throw new RetentionError('PIN_BLOCKED', 'Chat config root is a symlink')
  const absolute = resolve(path)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new RetentionError('PIN_BLOCKED', 'Chat source path is outside config root')
  const segments = rel.split(sep).filter(Boolean)
  let current = root
  for (const segment of segments) {
    current = join(current, segment)
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) throw new RetentionError('PIN_BLOCKED', 'Chat source path contains symlink')
  }
  if (!lstatSync(absolute).isFile()) throw new RetentionError('PIN_BLOCKED', 'Chat source is not a regular file')
  const canonicalRoot = realpathSync(root)
  if (realpathSync(absolute) !== join(canonicalRoot, ...segments)) throw new RetentionError('PIN_BLOCKED', 'Chat source is not a regular host file')
}

export function chatPayloadRevision(bytes: string): string { return digest(bytes) }
export function chatPayloadEvidence(sourceId: string, bytes: string): { sourceId: string; revision: string } {
  if (!sourceId || !bytes) throw new RetentionError('INCOMPLETE', 'missing durable Chat source evidence')
  return { sourceId, revision: chatPayloadRevision(bytes) }
}
export function assertChatPayloadTransfer(configDir: string, pin: RetentionPin, evidence: { sourceId: string; revision: string }, sourceBytes: string): void {
  if (!assertTransferEvidence(configDir, pin, evidence, sourceBytes)) throw new RetentionError('PIN_BLOCKED', 'Chat transfer lacks a matching durable JSONL reference')
}

function assertTransferEvidence(configDir: string, pin: RetentionPin, evidence: { sourceId: string; revision: string }, sourceBytes: string): boolean {
  const expectedSource = join(resolve(configDir), 'conversations', `${pin.owner.id}.jsonl`)
  if (pin.owner.kind !== 'chat' || !UUID.test(pin.owner.id) || pin.writerId !== CHAT_PAYLOAD_WRITER_ID
    || resolve(evidence.sourceId) !== expectedSource || evidence.revision !== digest(sourceBytes)) return false
  const referenced = new Set<string>()
  for (const line of sourceBytes.split(/\r?\n/)) {
    if (!line) continue
    let value: unknown
    try { value = JSON.parse(line) } catch { continue }
    const checked = validateSessionBlobRefs(value)
    if (!checked.ok) continue
    for (const ref of checked.refs) {
      const tokens = parseSessionBlobPath(ref.path)
      if (!tokens || !readOwnPath(value, tokens)) continue
      if (pin.objects.some(object => `sha256:${object.sha256}` === ref.hash && object.bytes === ref.bytes)) referenced.add(`${ref.hash}:${ref.bytes}`)
    }
  }
  return pin.objects.every(object => referenced.has(`${object.objectId}:${object.bytes}`))
}

function readOwnPath(value: unknown, tokens: readonly string[]): boolean {
  let current: unknown = value
  for (const token of tokens) {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, token)) return false
    current = (current as Record<string, unknown>)[token]
  }
  return typeof current === 'string'
}
export function chatPayloadBlobObject(configDir: string, hash: string): { objectId: string; path: string; sha256: string } {
  if (!/^sha256:[a-f0-9]{64}$/.test(hash)) throw new RetentionError('PIN_BLOCKED', 'invalid payload hash')
  return { objectId: hash, path: blobPath({ blobsDir: join(resolve(configDir), 'blobs') }, hash), sha256: hash.slice(7) }
}
export type { CoreRetentionWritePorts }
