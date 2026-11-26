import type { CoreClient, CoreHostIncomingRequest } from './core-client'

interface ChatWindowBinding { windowId: number; coreId: string; conversationId: string; runId: string; isCurrent(): boolean }
type WindowClient = Pick<CoreClient, 'addStatusListener'>
interface Entry { binding: ChatWindowBinding; signal: AbortSignal; dispose(): void }
const byClient = new WeakMap<WindowClient, Map<string, Entry>>()
const keyOf = (conversationId: string, runId: string) => JSON.stringify([conversationId, runId])

export function registerChatHostWindow(client: WindowClient, binding: ChatWindowBinding, disconnectSignal?: AbortSignal): () => void {
  const entries = byClient.get(client) ?? new Map<string, Entry>()
  byClient.set(client, entries)
  const key = keyOf(binding.conversationId, binding.runId)
  if (entries.has(key) || entries.size >= 256) throw new Error('Chat 桌面宿主运行重复或额度已满')
  const controller = new AbortController()
  const entry: Entry = { binding, signal: controller.signal, dispose }
  const timer = setTimeout(dispose, 60 * 60_000)
  const off = client.addStatusListener(status => { if (status === 'closed' || status === 'error') dispose() })
  function dispose() {
    clearTimeout(timer); off(); disconnectSignal?.removeEventListener('abort', dispose)
    if (entries.get(key) === entry) entries.delete(key)
    controller.abort()
  }
  entries.set(key, entry)
  disconnectSignal?.addEventListener('abort', dispose, { once: true })
  if (disconnectSignal?.aborted) dispose()
  return dispose
}
function resolve(client: WindowClient, request: CoreHostIncomingRequest): Entry | undefined {
  const entry = byClient.get(client)?.get(keyOf(request.sessionId, request.runId))
  if (!entry || entry.binding.coreId !== request.coreId) return undefined
  if (!entry.binding.isCurrent()) { entry.dispose(); return undefined }
  return entry
}
export function resolveChatHostWindowId(client: WindowClient, request: CoreHostIncomingRequest): number | undefined {
  return resolve(client, request)?.binding.windowId
}
export function resolveChatHostWindowSignal(client: WindowClient, request: CoreHostIncomingRequest): AbortSignal | undefined {
  return resolve(client, request)?.signal
}
