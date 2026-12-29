import { methods, RequestError, type AgentContext, type ContentBlock, type McpServer, type SessionConfigOption, type SessionUpdate } from '@agentclientprotocol/sdk'
import type { RunInputBlock, TerminalCatalog } from '@profer/agent-host'
import type { SDKMessage } from '@profer/sdk'
import { validateClientServers, validateImages, type ClientServer } from '@profer/sdk/embedded'
import { createHash, randomUUID } from 'node:crypto'

function pairs(rows: { name: string; value: string }[], headers: boolean) {
  const seen = new Set<string>()
  return Object.fromEntries(rows.map(({ name, value }) => {
    const key = headers ? name.toLowerCase() : name
    if (seen.has(key) || !name || (!headers && name.includes('='))) throw new Error('重复或无效的字段')
    seen.add(key)
    return [name, value]
  }))
}

export function clientServers(rows: McpServer[]) {
  try {
    const servers = rows.map((s): ClientServer => {
      if ('command' in s) return { name: s.name, type: 'stdio', command: s.command, args: s.args, env: pairs(s.env, false) }
      if (!/^https?:\/\//i.test(s.url)) throw new Error('无效地址')
      return { name: s.name, type: s.type, url: s.url, headers: pairs(s.headers, true) }
    })
    validateClientServers(servers)
    return servers
  } catch { throw RequestError.invalidParams(undefined, 'MCP 名称冲突、保留名或连接参数无效') }
}

export function promptInput(blocks: ContentBlock[]) {
  const ordered = blocks.map((block): RunInputBlock => {
    if (block.type === 'text') return { type: 'text', text: block.text }
    if (block.type === 'resource_link') return { type: 'text', text: `\n引用资源：${block.name} <${block.uri}>\n` }
    if (block.type === 'image') return { type: 'image', data: block.data, mimeType: block.mimeType }
    throw RequestError.invalidParams(undefined, '仅支持文本、资源链接和内联图片')
  })
  const prompt = ordered.map(b => b.type === 'text' ? b.text : '').join('')
  if (ordered.some(b => b.type === 'image')) {
    try { validateImages(ordered) }
    catch { throw RequestError.invalidParams(undefined, '图片格式、编码、大小或数量不符合要求') }
    return { prompt, blocks: ordered }
  }
  if (!prompt.trim()) throw RequestError.invalidParams(undefined, '提示不能为空')
  return { prompt }
}

export function approveResource(client: AgentContext, sessionId: string, stop: AbortSignal) {
  return async (title: string, signal: AbortSignal) => {
    const cancel = AbortSignal.any([signal, stop, AbortSignal.timeout(60000)])
    if (cancel.aborted) return false
    const reply = await client.request(methods.client.session.requestPermission, {
      sessionId, toolCall: { toolCallId: randomUUID(), title, status: 'pending', kind: 'other' },
      options: [{ optionId: 'allow', name: '仅允许本轮', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }],
    }, { cancellationSignal: cancel, stopWaitingOnCancel: true }).catch(() => undefined)
    return !cancel.aborted && reply?.outcome.outcome === 'selected' && reply.outcome.optionId === 'allow'
  }
}

export type ModelState = { revision: number; channelId?: string; modelId?: string; models: TerminalCatalog['models'] }
export function modelValue(row: { channelId: string; modelId: string }) {
  return createHash('sha256').update(JSON.stringify([row.channelId, row.modelId])).digest('base64url')
}
export function configOptions(state: ModelState): SessionConfigOption[] {
  const current = state.models.find(m => m.channelId === state.channelId && m.modelId === state.modelId)
  if (!current) return []
  const options = state.models.map(m => ({ value: modelValue(m), name: `${m.channelName} · ${m.name || m.modelId}` }))
  return [{ id: 'model', category: 'model', type: 'select', name: '模型', currentValue: modelValue(current), options }]
}

// 仅投影可见正文和工具生命周期，绝不转发历史 rawInput、权限请求、内部事件或工具原始载荷。
export async function replay(client: AgentContext, sessionId: string, messages: SDKMessage[], signal: AbortSignal) {
  async function send(update: SessionUpdate) {
    signal.throwIfAborted()
    await client.notify(methods.client.session.update, { sessionId, update })
  }
  const calls = new Set<string>()
  for (const row of messages) {
    if ((row.type !== 'user' && row.type !== 'assistant') || row.parent_tool_use_id || ('_partial' in row && row._partial)
      || ('isSynthetic' in row && row.isSynthetic) || ('isReplay' in row && row.isReplay)) continue
    const message = row.message
    if (!message || typeof message !== 'object' || !('content' in message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        await send({ sessionUpdate: row.type === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: block.text } })
      } else if (row.type === 'user' && block.type === 'image' && block.proferImageRef) {
        await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[图片]' } })
      } else if (row.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        calls.add(block.id)
        await send({ sessionUpdate: 'tool_call', toolCallId: block.id, title: block.name, name: block.name, status: 'pending' })
      } else if (row.type === 'user' && block.type === 'tool_result' && calls.delete(block.tool_use_id)) {
        await send({ sessionUpdate: 'tool_call_update', toolCallId: block.tool_use_id, status: block.is_error ? 'failed' : 'completed' })
      }
    }
  }
}
