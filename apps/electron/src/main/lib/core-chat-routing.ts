import { isAbsolute } from 'node:path'
import { namespaceCoreChatId, parseCoreChatId, FILE_PREFIX, decodeFile, mapAttachments } from './core-chat-projection'
export { namespaceCoreChatId, parseCoreChatId, projectCoreChatEvent } from './core-chat-projection'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { CHAT_IPC_CHANNELS, CORE_CHAT_REQUEST_OPERATIONS, CORE_CHAT_REQUESTS_CAPABILITY, supportsCoreChatFeature } from '@profer/shared'
import type { ChatSendInput, CoreChatAdmissionV1, CoreChatRequestStatusInput, CoreChatRequestStatusV1 } from '@profer/shared'
import { CoreClientError } from './core-client'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getLocalCoreClient } from './core-local-bridge'
import { getActiveCoreClient, listCoreTargets, namespaceCoreSessionId, parseCoreSessionId } from './core-target-service'

interface ChatClient {
  chatOperation<T>(operation: string, args: unknown[], assertCurrent?: () => void): Promise<T>
}
export interface ChatRoutingSnapshot {
  targetId: string
  generation: number
  coreId?: string
  ownsBusinessData: boolean
  capabilities: readonly string[]
  client: ChatClient | null
}
function snapshot(): ChatRoutingSnapshot {
  const state = listCoreTargets()
  const selected = state.targets.find(target => target.id === state.currentId)
  return { targetId: state.currentId, generation: state.generation, coreId: selected?.coreId,
    ownsBusinessData: state.currentId !== 'local' || localCoreOwnsBusinessData(),
    capabilities: selected?.capabilities ?? [], client: state.currentId === 'local' ? getLocalCoreClient() : getActiveCoreClient() }
}


const ID_FIRST = new Set<string>([
  CHAT_IPC_CHANNELS.GET_MESSAGES, CHAT_IPC_CHANNELS.GET_RECENT_MESSAGES, CHAT_IPC_CHANNELS.UPDATE_TITLE,
  CHAT_IPC_CHANNELS.REGENERATE_TITLE, CHAT_IPC_CHANNELS.UPDATE_MODEL, CHAT_IPC_CHANNELS.DELETE_CONVERSATION,
  CHAT_IPC_CHANNELS.TOGGLE_PIN, CHAT_IPC_CHANNELS.TOGGLE_ARCHIVE, CHAT_IPC_CHANNELS.STOP_GENERATION,
  CHAT_IPC_CHANNELS.DELETE_MESSAGE, CHAT_IPC_CHANNELS.TRUNCATE_MESSAGES_FROM,
  CHAT_IPC_CHANNELS.GET_BRANCH, CHAT_IPC_CHANNELS.SET_ACTIVE_PATH, CHAT_IPC_CHANNELS.GET_BRANCH_TREE,
  CHAT_IPC_CHANNELS.FORK_BRANCH_AT, CHAT_IPC_CHANNELS.GET_MESSAGE_CONTENT, CHAT_IPC_CHANNELS.UPDATE_CONTEXT_DIVIDERS,
])
const OBJECT_FIRST = new Set<string>([CHAT_IPC_CHANNELS.SEND_MESSAGE, CHAT_IPC_CHANNELS.SUBMIT_REQUEST, CHAT_IPC_CHANNELS.AUTO_TITLE, CHAT_IPC_CHANNELS.SAVE_ATTACHMENT])
const FILE_FIRST = new Set<string>([CHAT_IPC_CHANNELS.READ_ATTACHMENT, CHAT_IPC_CHANNELS.DELETE_ATTACHMENT, CHAT_IPC_CHANNELS.EXTRACT_ATTACHMENT_TEXT, CHAT_IPC_CHANNELS.COPY_IMAGE, CHAT_IPC_CHANNELS.SAVE_IMAGE_AS])
const META_RESULT = new Set<string>([CHAT_IPC_CHANNELS.CREATE_CONVERSATION, CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, CHAT_IPC_CHANNELS.UPDATE_TITLE, CHAT_IPC_CHANNELS.UPDATE_MODEL,
  CHAT_IPC_CHANNELS.TOGGLE_PIN, CHAT_IPC_CHANNELS.TOGGLE_ARCHIVE, CHAT_IPC_CHANNELS.UPDATE_CONTEXT_DIVIDERS,
  CHAT_IPC_CHANNELS.AUTO_TITLE, CHAT_IPC_CHANNELS.REGENERATE_TITLE, CHAT_IPC_CHANNELS.CREATE_WELCOME_CONVERSATION])
const HOST_ONLY = new Set<string>([CHAT_IPC_CHANNELS.GET_TUTORIAL_CONTENT, CHAT_IPC_CHANNELS.GET_FRP_GUIDE_CONTENT,
  CHAT_IPC_CHANNELS.OPEN_FILE_DIALOG, CHAT_IPC_CHANNELS.SAVE_RESOURCE_FILE_AS])
const OPERATIONS = new Set<string>(Object.values(CHAT_IPC_CHANNELS).filter((channel: string) => !channel.startsWith('chat:stream:')))

function scopeOf(value: unknown): { targetId: string; generation: number } | null {
  if (!value || typeof value !== 'object' || !('__proferCoreResourceScope' in value)) return null
  const scope = value.__proferCoreResourceScope
  if (!scope || typeof scope !== 'object' || !('targetId' in scope) || !('generation' in scope)
    || typeof scope.targetId !== 'string' || !Number.isSafeInteger(scope.generation)) throw new Error('Core Chat目标scope无效')
  return scope as { targetId: string; generation: number }
}
function hasOwnedIdentity(channel: string, args: unknown[]): boolean {
  const owned = (value: unknown): boolean => typeof value === 'string' && (value.startsWith('core-chat:') || value.startsWith(FILE_PREFIX))
  if (ID_FIRST.has(channel) || FILE_FIRST.has(channel)) return owned(args[0])
  if (OBJECT_FIRST.has(channel)) {
    const value = args[0]
    return !!value && typeof value === 'object' && 'conversationId' in value && owned(value.conversationId)
  }
  return false
}
function rawId(value: unknown, coreId: string): string {
  const parsed = typeof value === 'string' ? parseCoreChatId(value) : null
  if (!parsed || parsed.coreId !== coreId) throw new Error('Chat对话所属Core与当前目标不一致')
  return parsed.conversationId
}

function rawSessionId(value: unknown, coreId: string, remote: boolean): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('侧聊会话参数无效')
  const parsed = parseCoreSessionId(value)
  if (!parsed) {
    if (value.startsWith('core:') || remote) throw new Error('侧聊会话所属Core无效')
    return value
  }
  if (!remote || parsed.coreId !== coreId) throw new Error('侧聊会话所属Core与当前目标不一致')
  return parsed.sessionId
}

function mapResult(channel: string, value: unknown, coreId: string, remote: boolean): unknown {
  const withAttachments = mapAttachments(value, coreId, false)
  const meta = (item: unknown) => item && typeof item === 'object' && 'id' in item && typeof item.id === 'string'
    ? { ...item, id: namespaceCoreChatId(item.id, coreId),
      ...('sideChatSessionId' in item && typeof item.sideChatSessionId === 'string' && remote
        ? { sideChatSessionId: namespaceCoreSessionId(item.sideChatSessionId, coreId) } : {}) } : item
  if (channel === CHAT_IPC_CHANNELS.LIST_CONVERSATIONS && Array.isArray(withAttachments)) return withAttachments.map(meta)
  if (META_RESULT.has(channel)) return meta(withAttachments)
  if (channel === CHAT_IPC_CHANNELS.SEARCH_MESSAGES && Array.isArray(withAttachments)) return withAttachments.map(item =>
    item && typeof item === 'object' && 'conversationId' in item && typeof item.conversationId === 'string'
      ? { ...item, conversationId: namespaceCoreChatId(item.conversationId, coreId) } : item)
  return withAttachments
}


/** 调用scope、对话所属身份、HTTP前与回执后同时检查，断连不归还桌面写权。 */
export async function routeCoreChat(channel: string, input: unknown[], readSnapshot = snapshot, onDispatch?: () => void): Promise<{ result: unknown } | null> {
  const current = readSnapshot()
  const args = input.slice()
  while (args.length && args.at(-1) === undefined) args.pop()
  const scope = scopeOf(args.at(-1))
  if (scope) args.pop()
  if (scope && (scope.targetId !== current.targetId || scope.generation !== current.generation)) throw new Error('Core已切换，Chat请求目标已过期')
  if (!current.ownsBusinessData) {
    if (channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST || channel === CHAT_IPC_CHANNELS.REQUEST_STATUS) throw new Error('当前桌面入口不支持持久Chat请求；不会回退旧入口')
    if (hasOwnedIdentity(channel, args)) throw new Error('Chat对话所属Core与当前目标不一致')
    return null
  }
  if (!scope) throw new Error('Core Chat请求缺少目标scope')
  if (!current.client || !current.coreId) throw new Error('当前Core未连接，Chat不会回退本机')
  if (!current.capabilities.includes('chat')) throw new Error('当前Core不支持Chat，请更新Core；不会回退本机')
  if (!OPERATIONS.has(channel)) throw new Error(`当前Core不支持Chat操作：${channel}`)
  if (HOST_ONLY.has(channel)) return null
  // Agent的本机图片预览复用同一Chat宿主端口；只读绝对路径沿既有安全目录校验，
  // Chat附件必须携带Core身份，远端或裸相对路径绝不走这条宿主分支。
  if (current.targetId === 'local' && typeof args[0] === 'string' && isAbsolute(args[0])
    && [CHAT_IPC_CHANNELS.READ_ATTACHMENT, CHAT_IPC_CHANNELS.EXTRACT_ATTACHMENT_TEXT, CHAT_IPC_CHANNELS.COPY_IMAGE, CHAT_IPC_CHANNELS.SAVE_IMAGE_AS].some(item => item === channel)) return null
  if (channel === CHAT_IPC_CHANNELS.SEND_MESSAGE || channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST) {
    const request = args[0]
    if (request && typeof request === 'object') {
      if (!supportsCoreChatFeature(current.capabilities, 'tools') && 'enabledToolIds' in request && Array.isArray(request.enabledToolIds) && request.enabledToolIds.length) {
        throw new Error('当前Core不支持Chat工具；不会发送工具请求')
      }
      if (!supportsCoreChatFeature(current.capabilities, 'plugins') && 'pluginRuntimeKey' in request && request.pluginRuntimeKey !== undefined) {
        throw new Error('当前Core不支持Chat插件；不会发送插件请求')
      }
    }
  }
  const coreId = current.coreId
  const assertCurrent = (): void => {
    const latest = readSnapshot()
    if (latest.targetId !== current.targetId || latest.generation !== current.generation || latest.client !== current.client || latest.coreId !== current.coreId) throw new Error('Core已切换，忽略旧Core Chat响应')
  }
  if (channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST) {
    if (!current.capabilities.includes(CORE_CHAT_REQUESTS_CAPABILITY)) throw new Error('当前Core不支持持久Chat请求；不会回退旧入口')
    const input = args[0] as ChatSendInput | undefined
    if (!input || typeof input !== 'object' || typeof input.runId !== 'string') throw new Error('Chat请求参数无效')
    const converted = mapAttachments([{ ...input, conversationId: rawId(input.conversationId, coreId) }], coreId, true) as unknown[]
    onDispatch?.()
    // Delivery may complete after switching workspaces; this receipt names the former Core.
    const admission = await current.client.chatOperation<CoreChatAdmissionV1>(CORE_CHAT_REQUEST_OPERATIONS.SUBMIT, converted, assertCurrent)
    if (!admission || admission.version !== 1 || admission.accepted !== true || admission.runId !== input.runId || admission.conversationId !== rawId(input.conversationId, coreId)) throw new Error('Core Chat受理回执无效；请查询原请求状态')
    return { result: { ...admission, conversationId: namespaceCoreChatId(admission.conversationId, coreId) } }
  }
  if (channel === CHAT_IPC_CHANNELS.REQUEST_STATUS) {
    if (!current.capabilities.includes(CORE_CHAT_REQUESTS_CAPABILITY)) throw new Error('当前Core不支持Chat请求状态查询')
    const input = args[0] as CoreChatRequestStatusInput | undefined
    if (!input || typeof input !== 'object' || typeof input.runId !== 'string') throw new Error('Chat请求状态查询参数无效')
    const rawConversationId = rawId(input.conversationId, coreId)
    const status = await current.client.chatOperation<CoreChatRequestStatusV1>(CORE_CHAT_REQUEST_OPERATIONS.STATUS, [{ conversationId: rawConversationId, runId: input.runId }], assertCurrent)
    assertCurrent()
    if (!status || status.version !== 1 || status.conversationId !== rawConversationId || status.runId !== input.runId) throw new Error('Core Chat状态响应无效')
    return { result: { ...status, conversationId: namespaceCoreChatId(status.conversationId, coreId) } }
  }
  if (channel === CHAT_IPC_CHANNELS.STOP_GENERATION && (!current.capabilities.includes('chat.stop.run.v1') || typeof args[1] !== 'string' || !args[1])) {
    throw new Error('当前 Core 或运行未提供安全的按轮停止能力，请更新 Core 或等待运行同步')
  }
  if (channel === CHAT_IPC_CHANNELS.LIST_CONVERSATIONS && args.length > 1 && args[1] !== undefined) {
    args[1] = rawSessionId(args[1], coreId, current.targetId !== 'local')
  }
  if (channel === CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT) {
    args[0] = rawSessionId(args[0], coreId, current.targetId !== 'local')
  }
  if (ID_FIRST.has(channel)) args[0] = rawId(args[0], coreId)
  if (OBJECT_FIRST.has(channel)) {
    const object = args[0]
    if (!object || typeof object !== 'object' || !('conversationId' in object)) throw new Error('Chat请求缺少对话所属Core身份')
    args[0] = { ...object, conversationId: rawId(object.conversationId, coreId) }
  }
  if (FILE_FIRST.has(channel)) {
    if (typeof args[0] !== 'string') throw new Error('Chat附件路径无效')
    args[0] = decodeFile(args[0], coreId)
  }
  const imageExport = channel === CHAT_IPC_CHANNELS.COPY_IMAGE || channel === CHAT_IPC_CHANNELS.SAVE_IMAGE_AS
  const converted = mapAttachments(args, coreId, true) as unknown[]
  const response = await current.client.chatOperation<unknown>(imageExport ? CHAT_IPC_CHANNELS.READ_ATTACHMENT : channel, imageExport ? converted.slice(0, 1) : converted, assertCurrent)
  assertCurrent()
  return { result: mapResult(channel, response, coreId, current.targetId !== 'local') }
}

export function registerCoreChatHandler(channel: string, fallback: (event: IpcMainInvokeEvent, ...args: never[]) => unknown): void {
  ipcMain.handle(channel, async (event, ...input: unknown[]) => {
    let dispatched = false
    let routed: Awaited<ReturnType<typeof routeCoreChat>>
    try {
      routed = await routeCoreChat(channel, input, snapshot, () => { dispatched = true })
    } catch (error) {
      if (channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST && (!dispatched || error instanceof CoreClientError && error.disposition === 'rejected')) {
        throw new Error(`CHAT_SUBMIT_REJECTED: ${error instanceof Error ? error.message : 'Chat请求未受理'}`)
      }
      throw error
    }
    if (routed) {
      if (channel === CHAT_IPC_CHANNELS.COPY_IMAGE || channel === CHAT_IPC_CHANNELS.SAVE_IMAGE_AS) {
        if (typeof routed.result !== 'string') throw new Error('Core返回的图片数据无效')
        const { clipboard, nativeImage, dialog, BrowserWindow } = await import('electron')
        const image = nativeImage.createFromBuffer(Buffer.from(routed.result, 'base64'))
        if (image.isEmpty()) throw new Error('Core附件不是可用图片')
        if (channel === CHAT_IPC_CHANNELS.COPY_IMAGE) { clipboard.writeImage(image); return true }
        const state = snapshot()
        const filename = typeof input[1] === 'string' ? input[1].replace(/.*[/\\\\]/, '') : 'image.png'
        const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()!, { defaultPath: filename })
        if (result.canceled || !result.filePath) return false
        const latest = snapshot()
        if (latest.targetId !== state.targetId || latest.generation !== state.generation || latest.client !== state.client) throw new Error('Core已切换，取消旧Core图片导出')
        const { writeFileSync } = await import('node:fs')
        writeFileSync(result.filePath, Buffer.from(routed.result, 'base64'))
        return true
      }
      return routed.result
    }
    const args = input.slice()
    if (scopeOf(args.at(-1))) args.pop()
    return fallback(event, ...args as never[])
  })
}
