import type { PayloadWriteContext } from '../../../packages/session-store/src/payload-codec'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { SESSION_BLOB_REFS_FIELD, readSessionBlobRefs, type ChatMessage, type ChatSendInput } from '@profer/shared'
import { canonicalChatValue, chatRequestHash, createChatRequestStore, type ChatRequestRecord, type ChatRequestTerminal } from '../../../packages/session-store/src/chat-request-store'
import type { ConversationStore } from '../../../packages/session-store/src/conversation-store'

export interface DurableChatSendInput extends ChatSendInput {
  pluginRuntimeKey?: string
}
export function normalizedChatRequest(input: DurableChatSendInput): string {
  return canonicalChatValue({ version: 1, conversationId: input.conversationId, runId: input.runId,
    userMessage: input.userMessage, channelId: input.channelId, modelId: input.modelId,
    systemMessage: input.systemMessage, contextLength: input.contextLength ?? 'infinite',
    contextDividers: input.contextDividers ?? [], thinkingEnabled: input.thinkingEnabled ?? false,
    enabledToolIds: input.enabledToolIds ?? [], attachments: input.attachments ?? [],
    pendingUserMessageId: input.pendingUserMessageId,
    fork: input.fork, pluginRuntimeKey: input.pluginRuntimeKey,
  })
}
export function createChatRequestService(options: {
  configDir: string
  store: Pick<ConversationStore, 'normalizeMessageForStorage' | 'getAuthoritativeBranch' | 'getConversationMeta' | 'getConversationMessages' | 'commitRequestAdmission' | 'commitRequestAssistant'>
  writeRecord?: (path: string, bytes: string, context?: PayloadWriteContext) => void
  checkpoint?: (phase: string) => void
  isConversationDeleted?: (id: string) => boolean
  withWrite?<T>(id: string, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T
}) {
  const records = createChatRequestStore(join(options.configDir, 'chat-requests'), { write: options.writeRecord })
  const checkpoint = (phase: string) => options.checkpoint?.(phase)
  const admissionResult = (record: ChatRequestRecord) => ({ accepted: true as const, runId: record.runId })
  function lookup(input: DurableChatSendInput): ChatRequestRecord | undefined {
    const record = records.read(input.conversationId, input.runId)
    if (record && record.fingerprint !== chatRequestHash(normalizedChatRequest(input))) throw new Error('chat_request_conflict: 同一runId输入已变化')
    return record
  }
  function terminal(record: ChatRequestRecord, result: Omit<ChatRequestTerminal, 'finishedAt'>, context?: PayloadWriteContext): void {
    records.write({ ...record, phase: 'terminal', updatedAt: Date.now(), terminal: { ...result, finishedAt: Date.now() } }, context)
    checkpoint('terminal')
  }
  function recoverOne(record: ChatRequestRecord, context?: PayloadWriteContext): void {
    if (record.phase === 'terminal') return
    if (options.isConversationDeleted?.(record.conversationId)) { terminal(record, { status: 'interrupted', errorCode: 'chat_conversation_deleted' }, context); return }
    if (!record.admission) throw new Error('Chat请求缺少恢复记录')
    if (record.phase !== 'running') options.store.commitRequestAdmission(record.conversationId, record.admission, context)
    let assistantMessageId: string | undefined
    if (record.phase === 'running') {
      const assistant = options.store.getConversationMessages(record.conversationId, context).find(message => message.id === record.admission!.assistantMessageId)
      if (assistant) {
        options.store.commitRequestAssistant(record.conversationId, record.admission, assistant, context)
        assistantMessageId = assistant.id
      }
    }
    // A running process may have committed its assistant before losing the terminal record.
    // Never replay dispatch, even if running was persisted before the actual network call.
    terminal(record, { status: 'interrupted', errorCode: 'chat_request_interrupted', ...(assistantMessageId ? { messageId: assistantMessageId } : {}) }, context)
  }
  function prepare(input: DurableChatSendInput, attachmentDigests: Array<{ localPath: string; sha256: string }>, context?: PayloadWriteContext): ChatRequestRecord {
    // 先清掉上次崩溃/写盘失败留下的 .tmp，避免一条残留让所有新请求被拒。
    records.sweepTemporary()
    const found = lookup(input)
    if (found) return found
    if (records.list().some(record => record.conversationId === input.conversationId && record.phase !== 'terminal')) throw new Error('Chat请求尚未恢复，拒绝新准入')
    const history = options.store.getAuthoritativeBranch(input.conversationId, context)
    const beforeActivePath = history.map(message => message.id)
    let user: ChatMessage
    let afterActivePath: string[]
    let ownsUserNode = true
    if (input.pendingUserMessageId) {
      if (input.fork) throw new Error('Chat pending与fork不能并用')
      user = history.at(-1)!
      if (!user || user.id !== input.pendingUserMessageId || user.role !== 'user') throw new Error('Chat待发送消息必须为一致的唯一active尾节点')
      // A preview is not full pending content. Recompute its content ref from the submitted
      // complete string instead of carrying the old content ref over a changed string.
      const candidate = { ...user, content: input.userMessage,
        attachments: input.attachments?.length ? input.attachments : undefined,
      }
      const otherRefs = readSessionBlobRefs(user).filter(ref => ref.path !== 'content')
      if (otherRefs.length) Object.assign(candidate, { [SESSION_BLOB_REFS_FIELD]: otherRefs })
      else Reflect.deleteProperty(candidate, SESSION_BLOB_REFS_FIELD)
      if (canonicalChatValue(user) !== canonicalChatValue(options.store.normalizeMessageForStorage(input.conversationId, candidate, context))
        || canonicalChatValue(user.attachments ?? []) !== canonicalChatValue(input.attachments ?? [])) throw new Error('Chat待发送消息必须为一致的唯一active尾节点')
      if (records.list().some(record => record.conversationId === input.conversationId && (record.userMessageId ?? record.admission?.userMessage.id) === user.id)) throw new Error('Chat pending消息已消费')
      ownsUserNode = false
      afterActivePath = beforeActivePath
    } else {
      let parentId = history.at(-1)?.id ?? null
      afterActivePath = [...beforeActivePath]
      if (input.fork) {
        if (typeof input.fork !== 'object' || input.fork.expectedActiveTailId !== parentId || typeof input.fork.anchorMessageId !== 'string') throw new Error('Chat fork预期尾节点已变化')
        const index = history.findIndex(message => message.id === input.fork!.anchorMessageId)
        if (index < 0 || history[index]!.role !== 'user') throw new Error('Chat fork anchor无效')
        parentId = history[index]!.parentId
        afterActivePath = beforeActivePath.slice(0, index)
      }
      user = { id: randomUUID(), parentId, createdAt: Date.now(), role: 'user', content: input.userMessage,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      }
      afterActivePath.push(user.id)
    }
    const record: ChatRequestRecord = { version: 1, conversationId: input.conversationId, runId: input.runId,
      acceptedAttachmentHashes: attachmentDigests.map(item => item.sha256),
      userMessageId: user.id, fingerprint: chatRequestHash(normalizedChatRequest(input)), phase: 'prepared', acceptedAt: Date.now(), updatedAt: Date.now(),
      admission: { beforeActivePath, afterActivePath, userMessage: user, ownsUserNode, assistantMessageId: randomUUID(), attachmentDigests },
    }
    checkpoint('before_prepared')
    records.write(record, context); checkpoint('prepared')
    options.store.commitRequestAdmission(input.conversationId, record.admission!, context)
    checkpoint('branch_applied')
    const committed: ChatRequestRecord = { ...record, phase: 'branch_committed', updatedAt: Date.now() }
    records.write(committed, context); checkpoint('branch_committed')
    return committed
  }
  function running(record: ChatRequestRecord, context?: PayloadWriteContext): ChatRequestRecord {
    const next: ChatRequestRecord = { ...record, phase: 'running', updatedAt: Date.now() }
    records.write(next, context); checkpoint('running')
    return next
  }
  const write = <T>(id: string, fn: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T => options.withWrite ? options.withWrite(id, fn, parent) : fn(parent)
  return { records, lookup,
    prepare: (input: DurableChatSendInput, digests: Array<{ localPath: string; sha256: string }>, parent?: PayloadWriteContext) => write(input.conversationId, context => prepare(input, digests, context), parent),
    running: (record: ChatRequestRecord) => write(record.conversationId, context => running(record, context)),
    terminal: (record: ChatRequestRecord, result: Omit<ChatRequestTerminal, 'finishedAt'>) => write(record.conversationId, context => terminal(record, result, context)),
    recover: () => {
      records.sweepTemporary()
      for (const record of records.list()) {
        if (record.phase !== 'terminal') write(record.conversationId, context => recoverOne(record, context))
      }
    }, admissionResult,
  }
}
