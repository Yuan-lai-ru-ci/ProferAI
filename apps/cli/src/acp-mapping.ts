import { methods, RequestError, type AgentContext, type ContentBlock, type McpServer, type SessionConfigOption, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { RunInputBlock, TerminalCatalog } from '@profer/agent-host'
import { normalizeAgentContextBreakdown, type SDKAssistantMessage, type SDKMessage } from '@profer/shared'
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
      if (s.type === 'acp') throw new Error('不支持 ACP 代理传输')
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

export type ModelState = { revision: number; channelId?: string; modelId?: string; models: TerminalCatalog['models']; permission: TerminalCatalog['permission'] }
export function modelValue(row: { channelId: string; modelId: string }) {
  return createHash('sha256').update(JSON.stringify([row.channelId, row.modelId])).digest('base64url')
}
export function configOptions(state: ModelState): SessionConfigOption[] {
  const current = state.models.find(m => m.channelId === state.channelId && m.modelId === state.modelId)
  const result: SessionConfigOption[] = []
  if (current) {
    const options = state.models.map(m => ({ value: modelValue(m), name: `${m.channelName} · ${m.name || m.modelId}` }))
    result.push({ id: 'model', category: 'model', type: 'select', name: '模型', currentValue: modelValue(current), options })
  }
  const names = { auto: '逐次审批', plan: '计划（只读）', bypassPermissions: '完全自动（免审批）' }
  const { mode, options } = state.permission
  if (mode) result.push({ id: 'mode', category: 'mode', type: 'select', name: '权限模式', currentValue: mode,
    options: options.map(value => ({ value, name: names[value] })) })
  return result
}

// yuyu-code 的扩展方法只允许插入纯文本。图片、命令等必须整条交回普通 prompt，不能丢掉部分内容。
export function steeringInput(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('sessionId' in raw) || typeof raw.sessionId !== 'string'
    || !('prompt' in raw) || !Array.isArray(raw.prompt)) throw new Error('需要会话 ID 和消息内容')
  const { sessionId } = raw
  let text = ''
  for (const block of raw.prompt) {
    if (block?.type !== 'text' || typeof block.text !== 'string') return { sessionId }
    text += block.text
  }
  return { sessionId, text: text.trim() && !text.trimStart().startsWith('/') ? text : undefined }
}

/** ACP 的 used 是本次主模型输入（含缓存），不能用 result 的多轮累计值代替。 */
export function contextUpdate(row: SDKMessage): SessionUpdate | undefined {
  if (row.type !== 'assistant' || row.parent_tool_use_id || row.isReplay || row.error
    || ('_partial' in row && row._partial) || ('isSynthetic' in row && row.isSynthetic)) return
  const { message, _contextWindow: size, _contextBreakdown } = row as SDKAssistantMessage
  const usage = message?.usage
  if (!usage || message.stop_reason === 'error' || !size || !Number.isSafeInteger(size) || size <= 0) return
  const inputs = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0]
  if (!inputs.every(n => Number.isSafeInteger(n) && n >= 0)) return
  const used = inputs.reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(used) || used === 0) return
  const contextBreakdown = normalizeAgentContextBreakdown(_contextBreakdown, used)
  return { sessionUpdate: 'usage_update', used, size,
    ...(contextBreakdown && { _meta: { profer: { contextBreakdown, estimated: true } } }) }
}

// 只回放可见正文、工具生命周期和最近的上下文数字，不转发原始工具载荷。
export async function replay(client: AgentContext, sessionId: string, messages: SDKMessage[], signal: AbortSignal) {
  async function send(update: SessionUpdate) {
    signal.throwIfAborted()
    await client.notify(methods.client.session.update, { sessionId, update })
  }
  let latest: SessionUpdate | undefined
  const calls = new Set<string>()
  for (const row of messages) {
    if ((row.type !== 'user' && row.type !== 'assistant') || row.parent_tool_use_id || ('_partial' in row && row._partial)
      || ('isSynthetic' in row && row.isSynthetic) || ('isReplay' in row && row.isReplay)) continue
    if (row.type === 'assistant' && !row.error) latest = contextUpdate(row)
    const messageId = 'uuid' in row && typeof row.uuid === 'string' ? row.uuid : undefined
    const message = row.message
    if (!message || typeof message !== 'object' || !('content' in message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        await send({ sessionUpdate: row.type === 'user' ? 'user_message_chunk' : 'agent_message_chunk', messageId, content: { type: 'text', text: block.text } })
      } else if (row.type === 'user' && block.type === 'image' && block.proferImageRef) {
        await send({ sessionUpdate: 'user_message_chunk', messageId, content: { type: 'text', text: '[图片]' } })
      } else if (row.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        calls.add(block.id)
        await send({ sessionUpdate: 'tool_call', toolCallId: block.id, title: block.name, name: block.name, status: 'pending' })
      } else if (row.type === 'user' && block.type === 'tool_result' && calls.delete(block.tool_use_id)) {
        await send({ sessionUpdate: 'tool_call_update', toolCallId: block.tool_use_id, status: block.is_error ? 'failed' : 'completed' })
      }
    }
  }
  if (latest) await send(latest)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined
}

export function hiddenSession(meta: unknown) {
  return record(record(meta)?.profer)?.hidden === true
}

export function forkPoint(meta: unknown) {
  const value = record(record(record(meta)?.jetbrains)?.air)?.fork
  if (value === undefined) return undefined
  const p = record(value)
  if (p?.version !== 1 || typeof p.messageId !== 'string' || !p.messageId || typeof p.messageFingerprint !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(p.messageFingerprint) || typeof p.messageOccurrence !== 'number'
    || !Number.isSafeInteger(p.messageOccurrence) || p.messageOccurrence < 1) throw RequestError.invalidParams(undefined, '分叉定位无效')
  return { messageId: p.messageId, messageFingerprint: p.messageFingerprint, messageOccurrence: p.messageOccurrence }
}

function sessionInput(raw: unknown) {
  const sessionId = record(raw)?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('缺少会话 ID')
  return { sessionId }
}

export function rewindInput(raw: unknown) {
  const fields = record(raw)
  if (typeof fields?.ref !== 'string' || !fields.ref || typeof fields.cwd !== 'string' || typeof fields.restoreFiles !== 'boolean') {
    throw new Error('缺少回退锚点、目录或文件恢复选择')
  }
  return { ...sessionInput(raw), ref: fields.ref, cwd: fields.cwd, restoreFiles: fields.restoreFiles }
}
