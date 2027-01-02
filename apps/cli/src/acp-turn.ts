import { methods, RequestError, type AgentContext, type SessionUpdate, type ToolKind, type PromptResponse } from '@agentclientprotocol/sdk/unstable'
import { turnMessageText } from '@profer/agent-host'
import type { SDKMessage, PermissionRequest, SDKToolUseBlock, SDKToolResultBlock } from '@profer/shared'
import type { ProferRun } from '@profer/sdk'
import { contextUpdate } from './acp-mapping'

const kinds: Record<string, ToolKind> = { read: 'read', edit: 'edit', write: 'edit', bash: 'execute', grep: 'search', find: 'search', ls: 'search' }

/** 一轮内只发增量正文；审批和结束状态沿用 SDK 的工具调用 ID。 */
export async function forwardTurn(client: AgentContext, run: ProferRun, signal: AbortSignal, changes?: Map<string, Set<string>>): Promise<PromptResponse> {
  const { sessionId } = run
  const send = (update: SessionUpdate) => client.notify(methods.client.session.update, { sessionId, update })
  const open = new Set<string>()
  let partial = ''
  let limited = false
  const done = new AbortController()
  const cancellationSignal = AbortSignal.any([signal, done.signal])
  // 宿主超时也必须终止对编辑器审批回复的等待。
  const result = run.result().finally(() => done.abort())
  async function start(id: string, name: string, input: unknown) {
    if (open.has(id)) return
    open.add(id)
    await send({ sessionUpdate: 'tool_call', toolCallId: id, title: name, name, kind: kinds[name.toLowerCase()] ?? 'other', status: 'pending', rawInput: input })
  }
  async function finish(id: string, failed: boolean) {
    if (!open.delete(id)) return
    const paths = changes?.get(id)
    changes?.delete(id)
    await send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: failed ? 'failed' : 'completed',
      ...(paths?.size && { locations: Array.from(paths, path => ({ path })) }) })
  }
  for await (const event of run.events) {
    if (event.type === 'message') {
      const message = event.data as { type: string; uuid?: string; _partial?: boolean; message?: { stop_reason?: string; content?: (SDKToolUseBlock | SDKToolResultBlock)[] } }
      const text = turnMessageText(message, 'assistant')
      if (text !== undefined) {
        limited = message.message?.stop_reason === 'length'
        const delta = text.startsWith(partial) ? text.slice(partial.length) : text
        if (delta) await send({ sessionUpdate: 'agent_message_chunk', messageId: message.uuid, content: { type: 'text', text: delta } })
        partial = message._partial ? text : ''
      }
      const context = contextUpdate(event.data as SDKMessage)
      if (context) await send(context)
      const blocks = message.message?.content
      if (message._partial || !Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (block.type === 'tool_use' && message.type === 'assistant') await start(block.id, block.name, block.input)
        if (block.type === 'tool_result' && message.type === 'user') await finish(block.tool_use_id, !!block.is_error)
      }
    } else if (event.type === 'permission_request' && event.requestId) {
      const request = event.data as PermissionRequest
      const id = request.toolUseID ?? event.requestId
      await start(id, request.toolName, request.toolInput)
      if (cancellationSignal.aborted) continue
      const target = request.toolInput.file_path ?? request.toolInput.command ?? request.toolInput.entry
      // 外部 MCP 的描述由服务提供，审批卡片必须显示真实工具名，不能仅用描述代替身份。
      const title = request.toolName.startsWith('mcp__') ? request.toolName
        : typeof target === 'string' ? `${request.toolName}: ${target}` : request.description
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId, toolCall: { toolCallId: id, name: request.toolName, title, rawInput: request.toolInput, status: 'pending' },
        options: [{ optionId: 'allow', name: '仅允许本次', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝本次', kind: 'reject_once' }],
      }, { cancellationSignal, stopWaitingOnCancel: true }).catch(() => undefined)
      if (cancellationSignal.aborted) continue
      const allow = response?.outcome.outcome === 'selected' && response.outcome.optionId === 'allow'
      await run.respond(event.requestId, { decision: allow ? 'allow' : 'deny' })
    } else if (event.type === 'ask_user_request' || event.type === 'exit_plan_mode_request') {
      await run.cancel()
      throw RequestError.internalError(undefined, '当前 ACP 客户端不支持此交互')
    }
  }
  for (const id of open) await finish(id, true)
  const outcome = await result
  if (outcome.status === 'failed') throw RequestError.internalError(undefined, 'Profer 执行失败，请检查模型渠道与目录')
  return { stopReason: outcome.status === 'stopped' ? 'cancelled' : limited ? 'max_tokens' : 'end_turn' }
}
