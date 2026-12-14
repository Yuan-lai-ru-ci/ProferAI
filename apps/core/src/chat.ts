import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { CHAT_IPC_CHANNELS as C, CORE_CHAT_REQUEST_OPERATIONS as R, CORE_CHAT_TOOL_OPERATIONS, CORE_CHAT_TOOLS_CAPABILITY, CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY, CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY, isChannelEnabledForChat } from '@profer/shared'
import type { Channel, ChatSendInput, AttachmentSaveInput, ChatMessage, ConversationMeta, CoreChatRequestStatusInput, CoreChatRequestStatusV1 } from '@profer/shared'
import { projectChatAdmission, projectChatRequestStatus } from './chat-public'
import { getAdapter } from '../../../packages/core/src/providers/index'
import { createChatRuntime } from '../../../packages/core/src/chat-runtime'
import type { ConversationStorePorts } from '../../../packages/session-store/src/conversation-store'
import type { SessionPayloadCodec, PayloadWriteContext } from '../../../packages/session-store/src/payload-codec'
import { createConversationStore, DEFAULT_CONVERSATION_TITLE } from '../../../packages/session-store/src/conversation-store'
import * as titlePolicy from '@profer/agent-runtime/session-title-policy'
import type { CoreAccountService } from './account-service'
import type { CoreChannelConfig } from './config'
import { createHash } from 'node:crypto'
import { createCoreChatAttachmentParser, isCoreChatAttachmentType } from './chat-attachment-parser'
import { normalizedChatRequest, createChatRequestService, type DurableChatSendInput } from './chat-request-service'
import type { CoreChatPayloadHost } from './chat-payload-host'
import { assertChatId, createCoreChatAttachments, type ChatAttachmentRetentionPorts } from './chat-attachments'
import type { createCoreChatTools } from './chat-tools'

declare const __PROFER_BUILD_TARGET__: 'oss' | 'commercial'

export class ChatRequestRejectedError extends Error {}

export interface CoreChatOptions {
  account?: CoreAccountService
  defaultSelection?: () => { channelId?: string; modelId?: string }
  configDir: string
  listChannels(): CoreChannelConfig[]
  emit(conversationId: string, channel: string, payload: unknown): void
  fetch?: typeof globalThis.fetch
  /** Deterministic storage failure/checkpoint ports; production uses atomic request files. */
  requestWrite?: (path: string, bytes: string, context?: PayloadWriteContext) => void
  requestCheckpoint?: (phase: string) => void
  payloadCodec?: SessionPayloadCodec<ChatMessage>
  payloadHost?: CoreChatPayloadHost
  attachmentRetention?: ChatAttachmentRetentionPorts
  /** 管理员配置的 PDF 文本提取器；未配置时 PDF 明确报错，绝不把二进制当正文。 */
  pdfTextParser?: (bytes: Uint8Array) => Promise<string>
  conversationHooks?: Pick<ConversationStorePorts, 'isConversationDeleted' | 'assertConversationWritable' | 'withConversationWrite'>
  /** C-owned durable deletion host: persist intent before invoking hide. */
  deleteConversation?: (id: string, hide: () => void) => unknown
  recoverDeletedConversations?: (hide: (id: string) => void) => void
  /** Chat 工具由 Core 自持；未装配时保持旧的「不支持工具」语义。 */
  tools?: ReturnType<typeof createCoreChatTools>
  withRequestWrite?<T>(id: string, write: (context?: PayloadWriteContext) => T, parent?: PayloadWriteContext): T
}
export function createCoreChat(options: CoreChatOptions) {
  const dir = join(options.configDir, 'conversations')
  mkdirSync(dir, { recursive: true })
  // 删除JSONL时不猜测附件归属；仅显式delete-attachment可删除安全校验后的单个附件。
  const assertIndexVersion = () => {
    for (const suffix of ['', '.tmp', '.bak']) {
      const path = join(options.configDir, `conversations.json${suffix}`)
      if (!existsSync(path)) continue
      let value: unknown
      try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { continue }
      if (value && typeof value === 'object' && 'version' in value && value.version !== 1) throw new Error('Chat索引版本不受支持，拒绝读取或覆盖')
    }
  }
  const store = createConversationStore({
    ...options.conversationHooks,
    withConversationWrite: options.conversationHooks?.withConversationWrite ?? options.payloadHost?.withConversationWrite,
    payloadCodec: options.payloadHost?.codec ?? options.payloadCodec,
    assertWritable: assertIndexVersion,
    getConversationsIndexPath: () => join(options.configDir, 'conversations.json'),
    getConversationsDir: () => dir,
    getConversationMessagesPath: (id: string) => { assertChatId(id); return join(dir, `${id}.jsonl`) },
    getConversationDiscardedPath: (id: string) => { assertChatId(id); return join(dir, `${id}.discarded.jsonl`) },
    deleteConversationAttachments: () => {}, deleteAttachment: () => {},
  })
  const attachments = createCoreChatAttachments(options.configDir, id => Boolean(store.getConversationMeta(id)), options.attachmentRetention)
  const parseAttachmentText = createCoreChatAttachmentParser(attachments, options.pdfTextParser)
  const channels = (): Channel[] => options.listChannels().map(channel => ({ ...channel, baseUrl: channel.baseUrl ?? '', enabled: channel.enabled ?? true, models: channel.models ?? [], createdAt: 0, updatedAt: 0 }))
  const unsupported = (): never => { throw new Error('Core Chat未装配桌面工具、插件或系统对话框能力') }
  const engine = createChatRuntime({
    emit: options.emit, conversations: { ...store, DEFAULT_CONVERSATION_TITLE }, titlePolicy,
    routePluginModel: (_key, input) => input,
    listChannels: channels,
    decryptApiKey: id => { const channel = options.listChannels().find(item => item.id === id); if (!channel) throw new Error('渠道不存在'); return channel.apiKey },
    readAttachmentAsBase64: attachments.readBase64,
    isImageAttachment: type => type.startsWith('image/'), isDocumentAttachment: type => !type.startsWith('image/'),
    extractTextFromAttachment: parseAttachmentText,
    getEffectiveProxyUrl: async () => undefined, getFetchFn: () => options.fetch ?? globalThis.fetch,
    getEnabledTools: ids => options.tools ? options.tools.getEnabledTools(ids) : (ids?.length ? unsupported() : { tools: [] }),
    executeToolCalls: async (calls, context) => options.tools ? await options.tools.executeToolCalls(calls, context) : unsupported(),
    editionProviders: typeof __PROFER_BUILD_TARGET__ !== 'undefined' && __PROFER_BUILD_TARGET__ === 'oss'
      ? { credentials: { shouldUseManagedRoute: () => false, managedPath: () => { throw new Error('开源版不提供代管渠道') } }, account: { getSession: async () => null, recoverSession: async () => null }, errors: { detectInsufficientCredits: () => null } }
      : { credentials: { shouldUseManagedRoute: channel => channel.serverManaged === true && !channel.directDataPlane, managedPath: kind => kind === 'messages' ? '/v1/proxy/messages' : '/v1/proxy/chat' }, account: { getSession: async () => await options.account?.operation('teamAuth') as never ?? null, recoverSession: async () => { await options.account?.refresh(); return await options.account?.operation('teamAuth') as never ?? null } }, errors: { detectInsufficientCredits: () => null } },
    syncRecoveredChannels: async () => {}, resolveEditionBearerToken: auth => auth.proxyToken || auth.token,
    normalizeChatStreamError: (_provider, error) => ({ message: error instanceof Error ? error.message : String(error) }),
  })
  const requests = createChatRequestService({ configDir: options.configDir, store, writeRecord: options.requestWrite ?? options.payloadHost?.writeRequest, checkpoint: options.requestCheckpoint, isConversationDeleted: options.conversationHooks?.isConversationDeleted, withWrite: options.withRequestWrite ?? options.payloadHost?.withRequestWrite })
  options.payloadHost?.recover()
  options.recoverDeletedConversations?.(key => store.hideConversation(key))
  requests.recover()
  const active = new Map<string, { runId: string; promise: Promise<void>; controller: AbortController }>()
  let closed = false
  const text = (value: unknown): string => { if (typeof value !== 'string' || value.length > 1_000_000) throw new Error('Chat文本参数无效'); return value }
  const defaults = () => options.defaultSelection?.() ?? {}
  const id = (value: unknown): string => { assertChatId(value); if (!store.getConversationMeta(value)) throw new Error('Chat对话不存在'); return value }
  const model = (channelId: unknown, modelId: unknown) => {
    const channel = channels().find(item => item.id === channelId)
    if (!channel || !isChannelEnabledForChat(channel) || !channel.models.some(item => item.id === modelId && item.enabled) || channel.credentialMode === 'oauth') throw new Error('Chat渠道或模型不可用；不会自动回退')
    getAdapter(channel.provider, channel.apiProtocol, channel.baseUrl)
    if (!channel.apiKey && channel.provider !== 'ollama') throw new Error('Chat渠道缺少API Key')
  }
  const files = (value: unknown, conversationId: string) => {
    if (value === undefined) return
    if (!Array.isArray(value) || value.length > 20) throw new Error('Chat附件参数无效')
    for (const file of value) {
      if (!file || typeof file !== 'object' || typeof file.localPath !== 'string' || !file.localPath.startsWith(`${conversationId}/`) || !isCoreChatAttachmentType(file.mediaType)) throw new Error('Chat附件归属或类型无效')
      if (typeof file.id !== 'string' || typeof file.filename !== 'string' || !file.filename || typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) throw new Error('Chat附件元数据无效')
      attachments.validate(file.localPath)
    }
  }
  async function operation(operation: string, args: unknown[]): Promise<unknown> {
    if (closed) throw new Error('Core Chat正在关闭')
    // Chat 工具目录、开关与凭据属于 Core 自持配置；不读对话索引，也不触发任何恢复。
    if (operation === CORE_CHAT_TOOL_OPERATIONS.LIST || operation === CORE_CHAT_TOOL_OPERATIONS.UPDATE_STATE || operation === CORE_CHAT_TOOL_OPERATIONS.UPDATE_CREDENTIALS) {
      if (!options.tools) throw new Error('当前 Core 未装配 Chat 工具')
      if (!Array.isArray(args)) throw new Error('Chat工具参数无效')
      const mapped = operation === CORE_CHAT_TOOL_OPERATIONS.LIST ? 'list' : operation === CORE_CHAT_TOOL_OPERATIONS.UPDATE_STATE ? 'update_state' : 'update_credentials'
      return options.tools.operation(mapped, args)
    }
    if (operation === CORE_CHAT_TOOL_OPERATIONS.TEST) {
      if (!options.tools) throw new Error('当前 Core 未装配 Chat 工具')
      if (!Array.isArray(args)) throw new Error('Chat工具参数无效')
      return await options.tools.test(args)
    }
    // Public query validates its exact input before owner/ledger reads. Never invoke recovery here.
    if (operation === R.STATUS) {
      let input: CoreChatRequestStatusInput
      try {
        if (!Array.isArray(args) || args.length !== 1) throw new Error()
        const value = args[0]
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error()
        const keys = Reflect.ownKeys(value)
        if (keys.length !== 2 || !keys.includes('conversationId') || !keys.includes('runId')) throw new Error()
        const descriptors = Object.getOwnPropertyDescriptors(value)
        if (!('value' in descriptors.conversationId!) || !('value' in descriptors.runId!)) throw new Error()
        const conversationId: unknown = descriptors.conversationId!.value
        const runId: unknown = descriptors.runId!.value
        assertChatId(conversationId)
        if (typeof runId !== 'string' || !runId || runId.length > 200) throw new Error()
        input = { conversationId, runId }
      } catch { throw new Error('chat_request_status_invalid') }
      try {
        assertIndexVersion()
        if (!store.getConversationMeta(input.conversationId)) throw new Error()
        const record = requests.records.read(input.conversationId, input.runId)
        if (!record) return { version: 1, found: false, ...input } satisfies CoreChatRequestStatusV1
        const userMessageSaved = record.phase !== 'prepared' && record.terminal?.errorCode !== 'chat_conversation_deleted' && Boolean(record.userMessageId)
        return projectChatRequestStatus(record, active.get(input.conversationId)?.runId === input.runId, userMessageSaved)
      } catch { throw new Error('chat_request_status_unavailable') }
    }
    if (!Array.isArray(args) || args.length > 5) throw new Error('Chat参数无效')
    assertIndexVersion()
    // JSON数组中的undefined会编码为null；只还原契约声明的可选位置。
    const optionalSlots: Record<string, number[]> = { [C.CREATE_CONVERSATION]: [0, 1, 2], [C.CREATE_SIDE_CHAT]: [1, 2], [C.LIST_CONVERSATIONS]: [0], [C.UPDATE_MODEL]: [1, 2], [C.REGENERATE_TITLE]: [1, 2], [C.TRUNCATE_MESSAGES_FROM]: [2] }
    const normalized = args.map((value, index) => value === null && optionalSlots[operation]?.includes(index) ? undefined : value)
    const [a, b, c] = normalized
    switch (operation) {
      case C.LIST_CONVERSATIONS: if (a !== undefined && typeof a !== 'boolean') throw new Error('Chat归档参数无效'); if (b !== undefined && (typeof b !== 'string' || !b.trim() || b.length > 200)) throw new Error('侧聊会话参数无效'); return store.listConversations(a ?? false, b as string | undefined)
      case C.CREATE_CONVERSATION: if (b !== undefined || c !== undefined) model(c ?? defaults().channelId, b ?? defaults().modelId); return store.createConversation(a === undefined ? undefined : text(a), b as string | undefined ?? defaults().modelId, c as string | undefined ?? defaults().channelId)
      case C.CREATE_SIDE_CHAT: if (typeof a !== 'string' || !a.trim() || a.length > 200) throw new Error('侧聊会话参数无效'); if (b !== undefined || c !== undefined) model(c ?? defaults().channelId, b ?? defaults().modelId); return store.createConversation(undefined, b as string | undefined ?? defaults().modelId, c as string | undefined ?? defaults().channelId, undefined, a)
      case C.GET_MESSAGES: return store.getConversationMessagesFull(id(a))
      case C.GET_RECENT_MESSAGES: if (!Number.isInteger(b) || Number(b) < 1 || Number(b) > 10000) throw new Error('Chat分页参数无效'); return store.getRecentMessagesFull(id(a), Number(b))
      case C.GET_BRANCH: return store.getConversationBranch(id(a))
      case C.GET_BRANCH_TREE: return store.getBranchTree(id(a))
      case C.GET_MESSAGE_CONTENT: return store.getMessageContentFull(id(a), text(b))
      case C.UPDATE_TITLE: return store.updateConversationMeta(id(a), { title: text(b), titleLockedAt: Date.now() })
      case C.UPDATE_MODEL: { const key = id(a); const meta = store.getConversationMeta(key)!; if (b !== undefined) text(b); if (c !== undefined) text(c); if (b !== undefined || c !== undefined) model(c ?? meta.channelId, b ?? meta.modelId); return store.updateConversationMeta(key, { modelId: b as string | undefined, channelId: c as string | undefined }) }
      case C.TOGGLE_PIN: { const key = id(a); const meta = store.getConversationMeta(key)!; return store.updateConversationMeta(key, { pinned: !meta.pinned, ...(!meta.pinned ? { archived: false } : {}) }, { touchUpdatedAt: false }) }
      case C.TOGGLE_ARCHIVE: { const key = id(a); const meta = store.getConversationMeta(key)!; return store.updateConversationMeta(key, { archived: !meta.archived, ...(!meta.archived ? { pinned: false } : {}) }, { touchUpdatedAt: false }) }
      case C.SEARCH_MESSAGES: return store.searchConversationMessages(text(a))
      case C.SET_ACTIVE_PATH: if (active.has(id(a))) throw new Error('Chat正在生成'); if (!Array.isArray(b) || b.some(value => typeof value !== 'string')) throw new Error('Chat分支路径无效'); store.setActivePath(id(a), b); return store.getConversationBranch(id(a))
      case C.UPDATE_CONTEXT_DIVIDERS: if (!Array.isArray(b) || b.some(value => typeof value !== 'string')) throw new Error('Chat分隔线无效'); return store.updateContextDividers(id(a), b)
      case C.FORK_BRANCH_AT: { const key = id(a); if (active.has(key)) throw new Error('Chat正在生成'); if (!c || typeof c !== 'object' || !('content' in c) || !('role' in c) || c.role !== 'user') throw new Error('Chat分支消息无效'); const payload = c as { role: 'user'; content: string; attachments?: ChatSendInput['attachments'] }; text(payload.content); files(payload.attachments, key); return store.forkBranchAt(key, text(b), payload as Parameters<typeof store.forkBranchAt>[2]) }
      case C.DELETE_MESSAGE: if (active.has(id(a))) throw new Error('Chat正在生成'); return store.deleteMessage(id(a), text(b))
      case C.TRUNCATE_MESSAGES_FROM: if (c !== undefined && typeof c !== 'boolean') throw new Error('Chat截断参数无效'); if (active.has(id(a))) throw new Error('Chat正在生成'); return store.truncateMessagesFrom(id(a), text(b), c === true)
      case C.DELETE_CONVERSATION: {
        assertChatId(a)
        if (active.has(a)) throw new Error('Chat正在生成')
        if (options.deleteConversation && options.conversationHooks?.isConversationDeleted?.(a)) return options.deleteConversation(a, () => store.hideConversation(a))
        const key = id(a)
        return options.deleteConversation ? options.deleteConversation(key, () => store.hideConversation(key)) : store.deleteConversation(key)
      }
      case C.SAVE_ATTACHMENT: if (!a || typeof a !== 'object') throw new Error('Chat附件参数无效'); return attachments.save(a as AttachmentSaveInput)
      case C.READ_ATTACHMENT: return attachments.readBase64(text(a))
      case C.DELETE_ATTACHMENT: return attachments.remove(text(a))
      case C.EXTRACT_ATTACHMENT_TEXT: return attachments.extractText(text(a))
      case C.STOP_GENERATION: {
        const key = id(a)
        if (b !== undefined && (typeof b !== 'string' || !b || b.length > 200)) throw new Error('Chat停止目标无效')
        const entry = active.get(key)
        if (!entry || (b !== undefined && entry.runId !== b)) return { stopped: false }
        entry.controller.abort()
        engine.stopGeneration(key, entry.runId)
        await entry.promise
        const result = requests.records.read(key, entry.runId)
        if (result?.phase !== 'terminal') throw new Error('Chat停止结果未知，请查询原请求')
        return { stopped: result.terminal?.status === 'stopped' }
      }
      case R.SUBMIT:
      case C.SEND_MESSAGE: {
        if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Chat发送参数无效')
        const allowed = new Set(['conversationId', 'runId', 'userMessage', 'messageHistory', 'channelId', 'modelId', 'systemMessage', 'contextLength', 'contextDividers', 'attachments', 'thinkingEnabled', 'enabledToolIds', 'pendingUserMessageId', 'fork', 'pluginRuntimeKey'])
        if (Object.keys(a).some(key => !allowed.has(key))) throw new Error('Core Chat发送包含未支持的选项')
        normalizedChatRequest(a as DurableChatSendInput)
        // Detach mutable in-process callers and apply the same defaults used by the fingerprint.
        const input = JSON.parse(JSON.stringify(a)) as DurableChatSendInput
        input.contextLength ??= 'infinite'
        input.contextDividers ??= []
        input.thinkingEnabled ??= false
        input.enabledToolIds ??= []
        input.attachments ??= []
        assertChatId(input.conversationId)
        text(input.userMessage);
        const existing = requests.lookup(input)
        if (existing) return operation === R.SUBMIT ? projectChatAdmission(existing) : requests.admissionResult(existing)
        const key = id(input.conversationId)
        text(input.userMessage); if (!input.runId || typeof input.runId !== 'string' || input.runId.length > 200) throw new Error('Chat runId无效')
        model(input.channelId, input.modelId)
        if (active.has(key)) {
          if (operation === R.SUBMIT) throw new ChatRequestRejectedError('Chat正在生成')
          throw new Error('Chat正在生成')
        }
        if (input.enabledToolIds !== undefined && (!Array.isArray(input.enabledToolIds) || input.enabledToolIds.some(value => typeof value !== 'string'))) throw new Error('Chat工具参数无效')
        if (!input.userMessage.trim() && !input.attachments?.length && !input.pendingUserMessageId) throw new Error('Chat消息不能为空')
        if (input.pluginRuntimeKey !== undefined) unsupported()
        if (input.enabledToolIds?.length) {
          if (!options.tools) throw new Error('当前 Core 不支持所选 Chat 工具')
          // 受理前校验：未知工具、未启用或未配置的联网搜索都在落盘前拒绝，不进入运行后才失败。
          options.tools.getEnabledTools(input.enabledToolIds)
        }
        if (input.thinkingEnabled !== undefined && typeof input.thinkingEnabled !== 'boolean') throw new Error('Chat思考参数无效')
        if (input.systemMessage !== undefined) text(input.systemMessage)
        if (input.contextLength !== undefined && input.contextLength !== 'infinite' && (!Number.isInteger(input.contextLength) || input.contextLength < 0)) throw new Error('Chat上下文参数无效')
        if (input.contextDividers !== undefined && (!Array.isArray(input.contextDividers) || input.contextDividers.some(item => typeof item !== 'string'))) throw new Error('Chat上下文分隔线无效')
        if (input.fork && Object.keys(input.fork).some(field => !['anchorMessageId', 'expectedActiveTailId'].includes(field))) throw new Error('Chat fork字段无效')
        files(input.attachments, key)
        const history = store.getAuthoritativeBranch(key)
        if (input.fork && (input.fork.expectedActiveTailId !== (history.at(-1)?.id ?? null)
          || !history.some(message => message.role === 'user' && message.id === input.fork!.anchorMessageId))) {
          if (operation === R.SUBMIT) throw new ChatRequestRejectedError('Chat fork预期尾节点或编辑锚点已变化')
          throw new Error('Chat fork预期尾节点或编辑锚点已变化')
        }
        for (const message of history) files(message.attachments, key)
        if (input.pendingUserMessageId !== undefined && (typeof input.pendingUserMessageId !== 'string' || !input.pendingUserMessageId)) throw new Error('Chat待发送消息ID无效')
        const digests = (input.attachments ?? []).map(file => ({ localPath: file.localPath, sha256: createHash('sha256').update(readFileSync(attachments.validate(file.localPath))).digest('hex') }))
        const selectedChannel = structuredClone(channels().find(channel => channel.id === input.channelId)!)
        const record = requests.running(requests.prepare(input, digests))
        const admission = record.admission!
        // Registration precedes engine invocation, including its first await.
        const entry = { runId: input.runId, promise: Promise.resolve(), controller: new AbortController() }
        active.set(key, entry)
        entry.promise = Promise.resolve().then(async () => {
          if (admission.ownsUserNode) options.emit(key, C.STREAM_USER, { conversationId: key, runId: input.runId, message: admission.userMessage })
          await engine.sendMessage({ ...input, pendingUserMessageId: admission.userMessage.id, messageHistory: history }, {
            channel: selectedChannel,
            signal: entry.controller.signal,
            preparedUserMessageId: admission.userMessage.id,
            assistantMessageId: admission.assistantMessageId,
            loadHistory: () => store.getConversationBranchFull(key),
            beforeDispatch: () => {
              if (store.getAuthoritativeBranch(key).at(-1)?.id !== admission.userMessage.id) throw new Error('Chat请求尾节点已变化')
              for (const expected of admission.attachmentDigests) {
                const actual = createHash('sha256').update(readFileSync(attachments.validate(expected.localPath))).digest('hex')
                if (actual !== expected.sha256) throw new Error('Chat附件字节在准入后发生变化')
              }
            },
            persistAssistant: message => store.commitRequestAssistant(key, admission, message),
            beforeTerminal: result => requests.terminal(record, result),
          })
        }).catch(() => {
          // Unknown storage outcome remains durable running; never emit success or dispatch again.
          // 仅记录固定诊断；原始错误可能含路径、请求正文或凭据。
          try {
            console.error('[Core] Chat请求异常结束（详情已隐藏）')
          } catch {
            // 诊断失败不能阻断固定错误事件与请求排空。
          }
          options.emit(key, C.STREAM_ERROR, { conversationId: key, runId: input.runId, error: 'Chat请求保存失败；请查询原请求状态', code: 'chat_request_storage_failed' })
        }).finally(() => { if (active.get(key) === entry) active.delete(key) })
        return operation === R.SUBMIT ? projectChatAdmission(record) : requests.admissionResult(record)
      }
      case C.GENERATE_TITLE: { const input = a as Parameters<typeof engine.generateTitle>[0]; if (!input || typeof input !== 'object') throw new Error('Chat标题参数无效'); model(input.channelId, input.modelId); text(input.userMessage); return engine.generateTitle(input) }
      case C.AUTO_TITLE: { const input = a as Parameters<typeof engine.autoTitleConversation>[0]; id(input?.conversationId); model(input.channelId, input.modelId); return engine.autoTitleConversation(input) }
      case C.REGENERATE_TITLE: { const key = id(a); const meta = store.getConversationMeta(key)!; if (b !== undefined) text(b); if (c !== undefined) text(c); model(b || meta.channelId, c || meta.modelId); return engine.regenerateConversationTitle(key, b as string | undefined, c as string | undefined) }
      default: return unsupported()
    }
  }
  return { operation, requestProtocolVersion: 1 as const,
    /** 只有装配了工具目录才广告；configure 表示允许写入开关状态，credentials 表示允许写入凭据并测试连接。 */
    chatToolCapabilities: options.tools ? [CORE_CHAT_TOOLS_CAPABILITY, CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY, CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY] : [] as string[],
    requestStatus: (conversationId: string, runId: string) => requests.records.read(conversationId, runId),
    listRequestRecords: requests.records.list,
    /** 领域操作（Chat 归档、工作区绑定、迁移到 Agent）使用的对话索引入口，必须与 Chat 本体共用同一 store。 */
    getConversationMeta: (conversationId: string) => store.getConversationMeta(conversationId),
    getConversationMessages: (conversationId: string): ChatMessage[] => store.getConversationMessages(conversationId),
    getConversationMessagesFull: (conversationId: string): Promise<ChatMessage[]> => store.getConversationMessagesFull(conversationId),
    bindConversationWorkspace: (conversationId: string, workspaceId: string, expectedWorkspaceId: string | null): ConversationMeta =>
      store.bindConversationWorkspace(conversationId, workspaceId, expectedWorkspaceId),
    publishImportedConversation: (meta: ConversationMeta): void => store.publishImportedConversation(meta),
    /** 生成中的对话不能作为归档导出或布局迁移来源。 */
    hasActiveRun: (conversationId: string) => active.has(conversationId),
    retireRequestAdmission: (id: string, runId: string) => options.payloadHost
      ? options.payloadHost.retireAdmission(id, runId, context => requests.records.retireAdmission(id, runId, context))
      : options.withRequestWrite ? options.withRequestWrite(id, context => requests.records.retireAdmission(id, runId, context)) : requests.records.retireAdmission(id, runId),
    snapshot: () => { assertIndexVersion(); return ({ conversations: store.listConversations(true), activeRuns: [...active].map(([conversationId, run]) => ({ conversationId, runId: run.runId })) }) },
    shutdown: async () => { closed = true; for (const run of active.values()) run.controller.abort(); engine.stopAllGenerations(); await Promise.all([...active.values()].map(run => run.promise)) },
    deleteSideChatsForSession: async (sessionId: string) => {
      assertChatId(sessionId)
      for (const conversation of store.listConversations(true, sessionId)) await operation(C.DELETE_CONVERSATION, [conversation.id])
    } }
}
export type CoreChat = ReturnType<typeof createCoreChat>
