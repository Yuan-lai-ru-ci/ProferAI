import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RetentionError, type RetentionCoordinator, type RetentionToken, type RetentionWriteContext } from '../../../packages/session-store/src/retention-coordinator'
import { syncDirectoryBestEffortSync } from '../../../packages/session-store/src/atomic-write'
export const CHAT_DELETION_WRITER_ID = 'core-chat-deletion'
export interface ChatTombstoneHooks { isDeleted(conversationId: string): boolean; assertWritable(conversationId: string): void }
export interface ChatDeletionPorts { hideConversation(conversationId: string, token: RetentionToken): void }
export interface ChatDeletionReceipt {
  conversationId: string; operationId: string; workspaceId?: string; status: 'pending' | 'completed' | 'failed'; reclaim: 'deferred'; revision: number; error?: string
}
const chatId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
const workspaceKey = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.endsWith('.')
/** 专用Chat UUID墓碑。只做逻辑删除意图和hook，不物理删历史/附件，不包含C2 apply。 */
export function createChatDeletionService(options: { configDir: string; coordinator: RetentionCoordinator; writerId: string; token?: RetentionToken }) {
  const path = join(options.configDir, 'core-chat-deletions.json')
  const enrollment = join(options.configDir, 'core-chat-deletions.enrolled')
  let rootIdentity = existsSync(options.configDir) ? `${realpathSync(options.configDir)}:${lstatSync(options.configDir).dev}:${lstatSync(options.configDir).ino}` : undefined
  function checkRoot(): void {
    if (!existsSync(options.configDir)) { if (rootIdentity) throw new RetentionError('INCOMPLETE', 'Chat墓碑根丢失'); return }
    if (lstatSync(options.configDir).isSymbolicLink() || !lstatSync(options.configDir).isDirectory()) throw new RetentionError('INCOMPLETE', 'Chat墓碑根身份异常')
    if (rootIdentity && `${realpathSync(options.configDir)}:${lstatSync(options.configDir).dev}:${lstatSync(options.configDir).ino}` !== rootIdentity) throw new RetentionError('INCOMPLETE', 'Chat墓碑根已替换')
  }
  let observedLedger = existsSync(path)
  function read(): ChatDeletionReceipt[] {
    checkRoot()
    if (!existsSync(path)) { if (observedLedger || existsSync(enrollment)) throw new RetentionError('INCOMPLETE', 'Chat墓碑ledger丢失'); return [] }
    observedLedger = true
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) throw new RetentionError('INCOMPLETE', 'Chat墓碑路径身份异常')
    const value = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; records?: unknown }
    if (value?.version !== 1 || !Array.isArray(value.records)) throw new RetentionError('INCOMPLETE', 'Chat墓碑schema损坏')
    const operations = new Set<string>(), conversations = new Set<string>()
    for (const record of value.records as ChatDeletionReceipt[]) {
      if (!record || !chatId(record.conversationId) || typeof record.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(record.operationId)
        || (record.workspaceId !== undefined && !workspaceKey(record.workspaceId))
        || operations.has(record.operationId) || conversations.has(record.conversationId) || !['pending', 'completed', 'failed'].includes(record.status)
        || record.reclaim !== 'deferred' || !Number.isSafeInteger(record.revision) || record.revision < 1 || (record.error !== undefined && typeof record.error !== 'string')) throw new RetentionError('INCOMPLETE', 'Chat墓碑条目损坏')
      operations.add(record.operationId); conversations.add(record.conversationId)
    }
    return value.records as ChatDeletionReceipt[]
  }
  read() // 启动损坏不能降级为空
  function persist(records: ChatDeletionReceipt[]): void {
    if (existsSync(options.configDir) && lstatSync(options.configDir).isSymbolicLink()) throw new RetentionError('INCOMPLETE', 'Chat墓碑根身份异常')
    read()
    mkdirSync(options.configDir, { recursive: true, mode: 0o700 }); checkRoot()
    rootIdentity ??= `${realpathSync(options.configDir)}:${lstatSync(options.configDir).dev}:${lstatSync(options.configDir).ino}`
    const temporary = `${path}.${randomUUID()}.tmp`
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
    let committed = false
    try {
      try { writeFileSync(fd, JSON.stringify({ version: 1, records })); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temporary, path)
      committed = true
    } finally {
      if (!committed) { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
    }
    observedLedger = true
    // ledger 先提交、enrollment 后写：反过来会在两次写入之间留下“有标记无 ledger”，
    // 启动时被 read() 误判为墓碑丢失，Core 直接起不来。
    if (!existsSync(enrollment)) {
      try {
        const marker = openSync(enrollment, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
        try { writeFileSync(marker, '1'); fsyncSync(marker) } finally { closeSync(marker) }
      } catch {
        // ledger 已提交；enrollment 只是首次初始化标记，读取路径可从 ledger 自身证明存在。
      }
    }
    syncDirectoryBestEffortSync(options.configDir)
  }
  const hooks: ChatTombstoneHooks = {
    isDeleted(id) { if (!chatId(id)) throw new RetentionError('INCOMPLETE', 'Chat ID无效'); return read().some(record => record.conversationId === id) },
    assertWritable(id) { if (hooks.isDeleted(id)) throw new RetentionError('CONFLICT', 'Chat conversation deleted') },
  }
  const service = { ...hooks,
    snapshot() { const records = read(); return { records: structuredClone(records), revision: createHash('sha256').update(JSON.stringify(records)).digest('hex') } },
    /** The ordinary IPC supplies only a conversation ID; reuse its original intent on retry. */
    requestConversation(conversationId: string, ports: ChatDeletionPorts, workspaceId?: string) {
      const previous = read().find(item => item.conversationId === conversationId)
      const operationId = previous?.operationId ?? randomUUID()
      return service.request({ conversationId, operationId, workspaceId: workspaceId ?? previous?.workspaceId }, ports)
    },
    recover(ports: ChatDeletionPorts) {
      for (const item of read().filter(record => record.status === 'pending')) service.request(item, ports)
    },
    request(input: { conversationId: string; operationId: string; workspaceId?: string }, ports: ChatDeletionPorts, context?: RetentionWriteContext): ChatDeletionReceipt {
      const lease = options.coordinator.enterWriter(options.writerId, context?.retentionToken ?? options.token)
      try {
        if (!chatId(input.conversationId) || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.operationId) || (input.workspaceId !== undefined && !workspaceKey(input.workspaceId))) throw new RetentionError('CONFLICT', 'Chat删除身份无效')
        const records = read(), prior = records.find(record => record.operationId === input.operationId || record.conversationId === input.conversationId)
        if (prior && (prior.operationId !== input.operationId || prior.conversationId !== input.conversationId || prior.workspaceId !== input.workspaceId)) throw new RetentionError('CONFLICT', 'Chat删除请求不一致')
        if (prior?.status === 'completed') return structuredClone(prior)
        const record: ChatDeletionReceipt = prior ?? { ...input, status: 'pending', reclaim: 'deferred', revision: 1 }
        if (!prior) records.push(record)
        else { record.status = 'pending'; delete record.error; record.revision++ }
        persist(records) // 任何hide/append拒绝语义之前的权威意图
        try {
          ports.hideConversation(input.conversationId, lease.token)
          const current = read(), committed = current.find(item => item.operationId === input.operationId && item.conversationId === input.conversationId)
          if (!committed) throw new RetentionError('CONFLICT', 'Chat删除意图丢失')
          committed.status = 'completed'; committed.revision++; persist(current)
          return structuredClone(committed)
        } catch (error) {
          const current = read(), failed = current.find(item => item.operationId === input.operationId && item.conversationId === input.conversationId)
          if (!failed) throw new RetentionError('CONFLICT', 'Chat删除意图丢失')
          failed.status = 'failed'; failed.revision++; failed.error = error instanceof Error ? error.message : String(error)
          persist(current); throw error
        }
      } finally { lease.release() }
    },
  }
  return service
}
