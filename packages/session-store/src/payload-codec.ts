import { createHash } from 'node:crypto'
import type { RetentionToken } from './retention-coordinator'
import type { ChatMessage, SDKMessage } from '@profer/shared'
import { SESSION_BLOB_REFS_FIELD as REFS, SESSION_BLOB_MISSING_FIELD as MISSING, parseSessionBlobPath, validateSessionBlobRefs, type SessionBlobRef, type SessionPayloadIssue } from '../../shared/src/constants/session-storage'

export const MAX_SESSION_PAYLOAD_LENGTH = 256 * 1024
export type PayloadOwner = { kind: 'agent' | 'chat'; id: string }
/** Explicit host-issued write context. Routing only: the protected host validates token identity/liveness. */
export interface PayloadWriteContext { retentionToken?: RetentionToken }
export type PayloadIssue = SessionPayloadIssue
export type PayloadParseResult<T> = { ok: true; message: T; issues: readonly PayloadIssue[] } | { ok: false; issues: readonly PayloadIssue[] }
export interface PayloadBlobPorts {
  write(owner: PayloadOwner, content: string, context?: PayloadWriteContext): { hash: string; bytes: number }
  read(owner: PayloadOwner, ref: SessionBlobRef): Promise<string | null>
}
export interface SessionPayloadCodec<T extends object> {
  serialize(owner: PayloadOwner, message: T, context?: PayloadWriteContext): string
  externalizeLine(owner: PayloadOwner, rawLine: string, context?: PayloadWriteContext): string
  parseStored(owner: PayloadOwner, line: string): PayloadParseResult<T>
  hydrate(owner: PayloadOwner, stored: T): Promise<{ message: T; issues: readonly PayloadIssue[] }>
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = (value: string) => `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
function stringSlot(root: object, path: string): { parent: Record<string, unknown>; key: string; value: string } | undefined {
  const tokens = parseSessionBlobPath(path)
  if (!tokens) return undefined
  let node: unknown = root
  for (let i = 0; i < tokens.length; i++) {
    const key = tokens[i]!
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined
    if (Array.isArray(node) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= node.length)) return undefined
    const parent = node as Record<string, unknown>
    if (i === tokens.length - 1) return typeof parent[key] === 'string' ? { parent, key, value: parent[key] } : undefined
    node = parent[key]
  }
}
export function getPayloadStringAtPath(root: object, path: string): string | undefined { return stringSlot(root, path)?.value }
export function setPayloadStringAtPath(root: object, path: string, value: string): boolean {
  const slot = stringSlot(root, path)
  if (!slot) return false
  slot.parent[slot.key] = value; return true
}
function fail(code: string): never { throw new Error(code) }

export function createSessionPayloadCodec<T extends object>(ports: PayloadBlobPorts, options: { isMessage(value: unknown): value is T; maxLength?: number }): SessionPayloadCodec<T> {
  const max = options.maxLength ?? MAX_SESSION_PAYLOAD_LENGTH
  if (!Number.isSafeInteger(max) || max < 1) fail('INVALID_PAYLOAD_BUDGET')
  const parseStored = (_owner: PayloadOwner, line: string): PayloadParseResult<T> => {
    let message: unknown
    try { message = JSON.parse(line) } catch { return { ok: false, issues: [{ path: '', code: 'INVALID_JSON' }] } }
    if (!record(message) || !options.isMessage(message)) return { ok: false, issues: [{ path: '', code: 'INVALID_MESSAGE' }] }
    const checked = validateSessionBlobRefs(message)
    const issues: PayloadIssue[] = checked.ok ? checked.refs.filter(ref => !stringSlot(message, ref.path)).map(ref => ({ path: ref.path, code: 'INVALID_TARGET' })) : [...checked.issues]
    return { ok: true, message, issues }
  }
  const externalizeLine = (owner: PayloadOwner, raw: string, context?: PayloadWriteContext): string => {
    if (Buffer.from(raw, 'utf8').toString('utf8') !== raw) fail('NON_LOSSLESS_UTF8')
    const parsed = parseStored(owner, raw)
    if (!parsed.ok || parsed.issues.length) fail(`INVALID_PAYLOAD: ${parsed.issues.map(i => i.code).join(',')}`)
    if (Buffer.byteLength(raw, 'utf8') <= max) return raw
    const newline = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : ''
    const message = parsed.message
    const checked = validateSessionBlobRefs(message)
    if (!checked.ok) fail('INVALID_REFS')
    const refs = [...checked.refs]
    const serialize = () => JSON.stringify(refs.length ? { ...message, [REFS]: refs } : message) + newline
    let serialized = serialize()
    if (Buffer.byteLength(serialized, 'utf8') <= max) return serialized
    const candidates: Array<{ path: string; value: string }> = []
    const walk = (value: unknown, path: string, depth: number) => {
      if (depth > 64) fail('PAYLOAD_DEPTH_EXCEEDED')
      if (typeof value === 'string') {
        if (value.length > 512) {
          if (!parseSessionBlobPath(path) || !stringSlot(message, path)) fail('UNREPRESENTABLE_PAYLOAD_PATH')
          candidates.push({ path, value })
        }
      } else if (Array.isArray(value)) value.forEach((child, i) => walk(child, `${path}[${i}]`, depth + 1))
      else if (record(value)) for (const [key, child] of Object.entries(value)) {
        if (!path && (key === REFS || key === MISSING)) continue
        // Legacy string paths cannot losslessly name literal punctuation keys.
        if (/[.\[\]]/.test(key)) { if (JSON.stringify(child).length > 512) fail('UNREPRESENTABLE_PAYLOAD_PATH'); continue }
        walk(child, path ? `${path}.${key}` : key, depth + 1)
      }
    }
    walk(message, '', 0)
    candidates.sort((a, b) => b.value.length - a.value.length)
    for (const preview of [2000, 200]) {
      for (const candidate of candidates) {
        if (Buffer.byteLength(serialized, 'utf8') <= max) return serialized
        const slot = stringSlot(message, candidate.path)!
        if (slot.value.length <= preview || (preview === 200 && slot.value.length <= 512 && !refs.some(ref => ref.path === candidate.path))) continue
        if (!refs.some(ref => ref.path === candidate.path)) {
          const value = slot.value
          if (Buffer.from(value, 'utf8').toString('utf8') !== value) fail('NON_LOSSLESS_UTF8')
          const written = ports.write(owner, value, context)
          if (written.hash !== digest(value) || written.bytes !== Buffer.byteLength(value, 'utf8')) fail('BLOB_WRITE_INTEGRITY')
          refs.push({ path: candidate.path, hash: written.hash, bytes: written.bytes, chars: value.length })
        }
        // Avoid splitting surrogate pair in preview; original is in the verified blob.
        let text = slot.value.slice(0, preview)
        if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1)
        slot.parent[slot.key] = text
        serialized = serialize()
      }
    }
    if (Buffer.byteLength(serialized, 'utf8') > max) fail('PAYLOAD_NOT_EXTERNALIZABLE')
    return serialized
  }
  return {
    parseStored, externalizeLine,
    serialize: (owner, message, context) => externalizeLine(owner, JSON.stringify(message), context),
    async hydrate(owner, stored) {
      const checked = validateSessionBlobRefs(stored)
      if (!checked.ok) return { message: stored, issues: checked.issues }
      if (!checked.refs.length) return { message: stored, issues: [] }
      const message: T = JSON.parse(JSON.stringify(stored)), issues: PayloadIssue[] = []
      const reads = new Map<string, Promise<string | null>>()
      for (const ref of checked.refs) {
        if (!stringSlot(message, ref.path)) { issues.push({ path: ref.path, code: 'INVALID_TARGET' }); continue }
        let content: string | null
        try {
          let read = reads.get(ref.hash)
          if (!read) { read = ports.read(owner, ref); reads.set(ref.hash, read) }
          content = await read
        } catch { issues.push({ path: ref.path, code: 'BLOB_IO_ERROR' }); continue }
        if (content === null) { issues.push({ path: ref.path, code: 'BLOB_MISSING' }); continue }
        if (Buffer.from(content, 'utf8').toString('utf8') !== content || content.length !== ref.chars || Buffer.byteLength(content, 'utf8') !== ref.bytes || digest(content) !== ref.hash) { issues.push({ path: ref.path, code: 'BLOB_CORRUPT' }); continue }
        setPayloadStringAtPath(message, ref.path, content)
      }
      if (issues.length) Object.assign(message, { [MISSING]: issues.map(issue => issue.path) })
      else delete (message as Record<string, unknown>)[MISSING]
      return { message, issues }
    },
  }
}
export function createAgentPayloadCodec(ports: PayloadBlobPorts): SessionPayloadCodec<SDKMessage> {
  return createSessionPayloadCodec(ports, { isMessage: (value): value is SDKMessage => record(value) && typeof value.type === 'string' })
}
export function createChatPayloadCodec(ports: PayloadBlobPorts, options: { maxLength?: number } = {}): SessionPayloadCodec<ChatMessage> {
  return createSessionPayloadCodec(ports, { isMessage: (value): value is ChatMessage => record(value) && typeof value.id === 'string' && ['user', 'assistant', 'system'].includes(String(value.role)) && typeof value.content === 'string' && (value.parentId === null || typeof value.parentId === 'string') && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt), ...(options.maxLength === undefined ? {} : { maxLength: options.maxLength }) })
}
