import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import type { StreamFn, AgentEvent } from '@earendil-works/pi-agent-core'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'

function firstKind(event: AssistantMessageEvent) {
  if (event.type === 'text_delta' && event.delta) return 'text'
  if (event.type === 'thinking_delta' && event.delta) return 'thinking'
  if (event.type === 'toolcall_start' || event.type === 'toolcall_delta') {
    const block = event.partial.content[event.contentIndex]
    if (block?.type === 'toolCall' && block.name) return 'tool-name'
    if (event.type === 'toolcall_delta' && event.delta) return 'tool-argument'
  }
}

/** 每个 Agent run 独立创建；不挂全局 fetch，不读取、复制或 tee HTTP body。 */
export function createPiProviderTiming(path: string) {
  const runId = randomUUID()
  const tools = new Map<string, { requestId: string; attempt: number; toolId: string }>()
  let writable = true
  function emit(kind: string, ids: { requestId: string; attempt: number; toolId?: string }, atMs = performance.timeOrigin + performance.now()) {
    if (!writable) return
    try {
      appendFileSync(path, JSON.stringify({ runId, ...ids, kind, atMs }) + '\n', { mode: 0o600 })
    } catch {
      writable = false
      console.warn('[Pi SDK] 计时文件不可写，已停止本轮采样')
    }
  }
  function wrap(stream: StreamFn): StreamFn {
    return async (model, context, options) => {
      const requestId = randomUUID()
      let attempt = 0
      let first = false
      let ended = false
      const transport = options?.fetch ?? globalThis.fetch
      const fetch = ((...args: Parameters<typeof transport>) => {
        // CacheWarmer 可在请求结束后重用 options；后台重放不是本次推理的重试。
        if (ended) return transport(...args)
        const ids = { requestId, attempt: ++attempt }
        const atMs = performance.timeOrigin + performance.now()
        try { return transport(...args) } finally { emit('fetch', ids, atMs) }
      }) as typeof transport
      const events = await stream(model, context, { ...options, fetch })
      const iterate = events[Symbol.asyncIterator].bind(events)
      events[Symbol.asyncIterator] = async function* () {
        const source = { [Symbol.asyncIterator]: iterate }
        for await (const event of source) {
          if (!first && attempt) {
            const kind = firstKind(event)
            if (kind) { first = true; emit(kind, { requestId, attempt }) }
          }
          if (event.type === 'toolcall_end') {
            const ids = { requestId, attempt, toolId: randomUUID() }
            tools.set(event.toolCall.id, ids)
            emit('tool-args-ready', ids)
          }
          if (event.type === 'done' || event.type === 'error') ended = true
          if (event.type === 'done') {
            for (const block of event.message.content) {
              if (block.type === 'toolCall' && !tools.has(block.id)) tools.set(block.id, { requestId, attempt, toolId: randomUUID() })
            }
          } else if (event.type === 'error') {
            emit(event.error.stopReason === 'aborted' ? 'aborted' : 'error', { requestId, attempt })
          }
          yield event
        }
      }
      return events
    }
  }
  function toolEvent(event: AgentEvent) {
    if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return
    const ids = tools.get(event.toolCallId)
    if (!ids) return
    if (event.type === 'tool_execution_start') emit('tool-start', ids)
    else {
      emit(event.isError ? 'tool-error' : 'tool-end', ids)
      tools.delete(event.toolCallId)
    }
  }
  return { runId, wrap, toolEvent }
}
