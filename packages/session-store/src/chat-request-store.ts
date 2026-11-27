import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, lstatSync, openSync, closeSync, fsyncSync, unlinkSync, constants } from 'node:fs'
import { join } from 'node:path'
import type { PayloadWriteContext } from './payload-codec'
import { syncDirectoryBestEffortSync } from './atomic-write'
import type { ChatMessage } from '@profer/shared'

export interface ChatRequestAdmission {
  beforeActivePath: string[]
  afterActivePath: string[]
  userMessage: ChatMessage
  ownsUserNode: boolean
  assistantMessageId: string
  attachmentDigests: Array<{ localPath: string; sha256: string }>
}
export interface ChatRequestTerminal {
  status: 'completed' | 'stopped' | 'failed' | 'interrupted'
  messageId?: string
  errorCode?: string
  finishedAt: number
}
export interface ChatRequestRecord {
  version: 1
  conversationId: string
  runId: string
  fingerprint: string
  phase: 'prepared' | 'branch_committed' | 'running' | 'terminal'
  acceptedAt: number
  updatedAt: number
  /** Ordered first-admission byte hashes; not live filesystem references. */
  acceptedAttachmentHashes?: string[]
  userMessageId?: string
  admission?: ChatRequestAdmission
  terminal?: ChatRequestTerminal
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/
export const chatRequestHash = (value: string): string => createHash('sha256').update(value).digest('hex')
/** Stable JSON only: no prototypes, undefined values, nonfinite numbers or alternate key order. */
export function canonicalChatValue(value: unknown): string {
  function normalize(value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (Array.isArray(value)) return value.map(item => { if (item === undefined) throw new Error('Chat规范字段无效'); return normalize(item) })
    if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      const result: Record<string, unknown> = Object.create(null)
      for (const key of Object.keys(value).sort()) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Chat规范字段无效')
        if ((value as Record<string, unknown>)[key] !== undefined) result[key] = normalize((value as Record<string, unknown>)[key])
      }
      return result
    }
    throw new Error('Chat规范字段无效')
  }
  return JSON.stringify(normalize(value))
}
function validate(record: ChatRequestRecord): void {
  if (!record || record.version !== 1 || !UUID.test(record.conversationId) || typeof record.runId !== 'string' || !record.runId || record.runId.length > 200 || !HASH.test(record.fingerprint)
    || !['prepared', 'branch_committed', 'running', 'terminal'].includes(record.phase) || !Number.isFinite(record.acceptedAt) || !Number.isFinite(record.updatedAt)) throw new Error('Chat请求记录无效或版本不支持')
  if (record.acceptedAttachmentHashes !== undefined && (!Array.isArray(record.acceptedAttachmentHashes) || record.acceptedAttachmentHashes.some(hash => !HASH.test(hash)))) throw new Error('Chat请求附件摘要无效')
  if (record.phase === 'terminal') {
    if (!record.terminal || !['completed', 'stopped', 'failed', 'interrupted'].includes(record.terminal.status) || !Number.isFinite(record.terminal.finishedAt)) throw new Error('Chat请求终态无效')
  } else if (!record.admission) throw new Error('Chat请求缺少准入记录')
  if (record.admission) {
    const a = record.admission
    if (!Array.isArray(a.beforeActivePath) || !Array.isArray(a.afterActivePath) || [...a.beforeActivePath, ...a.afterActivePath].some(id => typeof id !== 'string' || !id)
      || new Set(a.beforeActivePath).size !== a.beforeActivePath.length || new Set(a.afterActivePath).size !== a.afterActivePath.length
      || !a.userMessage || a.userMessage.role !== 'user' || typeof a.userMessage.id !== 'string' || typeof a.userMessage.content !== 'string'
      || !Number.isFinite(a.userMessage.createdAt) || (a.userMessage.parentId !== null && typeof a.userMessage.parentId !== 'string')
      || (record.userMessageId !== undefined && record.userMessageId !== a.userMessage.id)
      || typeof a.ownsUserNode !== 'boolean' || typeof a.assistantMessageId !== 'string' || !a.assistantMessageId || a.afterActivePath.at(-1) !== a.userMessage.id
      || !Array.isArray(a.attachmentDigests) || a.attachmentDigests.some(item => typeof item.localPath !== 'string' || !HASH.test(item.sha256))) throw new Error('Chat请求准入记录无效')
  }
}
/** Dedicated per-request WAL; terminal identity tombstones survive retirement of large refs. */
export function createChatRequestStore(root: string, options: { write?: (path: string, bytes: string, context?: PayloadWriteContext) => void } = {}) {
  /** 只有真正ENOENT才是缺失；悬空链接、非目录及I/O错误不能冒充未受理。 */
  function checkedPath(file: string, kind: 'directory' | 'file'): boolean {
    let stat: ReturnType<typeof lstatSync>
    try { stat = lstatSync(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    if (stat.isSymbolicLink() || !(kind === 'directory' ? stat.isDirectory() : stat.isFile())) throw new Error('Chat请求路径无效')
    return true
  }
  function directory(id: string): string {
    if (!UUID.test(id)) throw new Error('Chat请求对话身份无效')
    checkedPath(root, 'directory')
    const dir = join(root, id)
    checkedPath(dir, 'directory')
    return dir
  }
  function path(id: string, runId: string) {
    if (typeof runId !== 'string' || !runId || runId.length > 200) throw new Error('Chat runId无效')
    const file = join(directory(id), `${chatRequestHash(runId)}.json`)
    for (const p of [file, `${file}.tmp`]) checkedPath(p, 'file')
    return file
  }
  function read(id: string, runId: string): ChatRequestRecord | undefined {
    const file = path(id, runId)
    // Incomplete atomic temp isn't a committed record, but never dispatch over an unexplained temp.
    if (!checkedPath(file, 'file')) { if (checkedPath(`${file}.tmp`, 'file')) throw new Error('Chat请求临时文件待恢复'); return }
    const value = JSON.parse(readFileSync(file, 'utf8')) as ChatRequestRecord
    validate(value)
    if (value.conversationId !== id || value.runId !== runId) throw new Error('Chat请求身份不一致')
    return value
  }
  function write(record: ChatRequestRecord, context?: PayloadWriteContext): void {
    validate(record)
    const file = path(record.conversationId, record.runId)
    const previous = read(record.conversationId, record.runId)
    if (previous) {
      const phases = ['prepared', 'branch_committed', 'running', 'terminal']
      if (previous.fingerprint !== record.fingerprint || previous.acceptedAt !== record.acceptedAt
        || phases.indexOf(record.phase) < phases.indexOf(previous.phase)
        || canonicalChatValue(previous.acceptedAttachmentHashes ?? []) !== canonicalChatValue(record.acceptedAttachmentHashes ?? [])
        || (previous.userMessageId && previous.userMessageId !== record.userMessageId)
        || (previous.admission && record.admission && canonicalChatValue(previous.admission) !== canonicalChatValue(record.admission))
        || (previous.phase === 'terminal' && canonicalChatValue(previous.terminal) !== canonicalChatValue(record.terminal))) throw new Error('Chat请求持久身份或阶段冲突')
    }
    mkdirSync(directory(record.conversationId), { recursive: true, mode: 0o700 })
    const bytes = canonicalChatValue(record)
    if (options.write) options.write(file, bytes, context)
    else {
      const temporary = `${file}.tmp`
      let committed = false
      try {
        const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
        try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(temporary, file)
        committed = true
      } finally {
        if (!committed) { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
      }
      syncDirectoryBestEffortSync(directory(record.conversationId))
    }
  }

  /**
   * 启动/准入前清理固定名临时记录：崩溃、ENOSPC 或 fsync 失败留下的 .tmp 不能永久阻断整个 Chat。
   * 只删除 <uuid>/<64hex>.json.tmp 的普通文件，不跟随符号链接。
   */
  function sweepTemporary(): number {
    if (!checkedPath(root, 'directory')) return 0
    let removed = 0
    for (const id of readdirSync(root)) {
      if (!UUID.test(id)) continue
      const dir = join(root, id)
      let dirStat
      try { dirStat = lstatSync(dir) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue
      for (const name of readdirSync(dir)) {
        if (!/^[a-f0-9]{64}\.json\.tmp$/.test(name)) continue
        const path = join(dir, name)
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        unlinkSync(path)
        removed++
      }
    }
    return removed
  }
  function list(): ChatRequestRecord[] {
    if (!checkedPath(root, 'directory')) return []
    const result: ChatRequestRecord[] = []
    for (const id of readdirSync(root)) {
      const dir = directory(id)
      if (!lstatSync(dir).isDirectory()) throw new Error('Chat请求目录无效')
      for (const name of readdirSync(dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Chat请求残留或未知文件待恢复')
        const file = join(dir, name)
        if (lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile()) throw new Error('Chat请求文件无效')
        const record = JSON.parse(readFileSync(file, 'utf8')) as ChatRequestRecord
        validate(record)
        if (record.conversationId !== id || name !== `${chatRequestHash(record.runId)}.json`) throw new Error('Chat请求路径身份不一致')
        result.push(record)
      }
    }
    return result
  }
  function retireAdmission(id: string, runId: string, context?: PayloadWriteContext): void {
    const record = read(id, runId)
    if (!record || record.phase !== 'terminal') throw new Error('Chat请求仍需保留准入引用')
    const { admission: _, ...tombstone } = record
    write(tombstone, context)
  }
  return { read, write, list, sweepTemporary, retireAdmission }
}
