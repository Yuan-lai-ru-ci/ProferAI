import type { SDKMessage, SDKUserMessage, SDKAssistantMessage } from '@profer/shared'
import { isUserInputMessage } from '@profer/session-core'

type Call = { id: string; name: string; status: '已返回' | '报错' | '无结果' }

/** 只收集当前转录窗口内可归属的调用，不保留工具参数或返回正文。 */
export function collectWorkReceipt(messages: readonly SDKMessage[]) {
  let start = messages.length - 1
  for (; start >= 0; start--) {
    const message = messages[start]!
    if (message.type === 'user' && isUserInputMessage(message as SDKUserMessage)) break
  }
  const input = messages[start]
  if (input?.type !== 'user') return null
  const calls = new Map<string, Call>()
  let status = '未记录终态'
  for (const message of messages.slice(start + 1)) {
    if (message.type === 'result') {
      const reason = message.terminal_reason
      if (reason === 'cancelled' || reason === 'aborted' || reason === 'interrupted') status = '已取消'
      else if (String(message.subtype).startsWith('error') || reason === 'failed') status = '运行失败'
      else if (message.subtype === 'success' && (!reason || reason === 'completed')) status = '运行结束'
      else status = '其他终态'
      break
    }
    if (message.type === 'system' && (message.subtype === 'task_trigger' || message.subtype === 'task_notification')) break
    if (message.type !== 'user' && message.type !== 'assistant') continue
    if (message.parent_tool_use_id || message.isReplay) continue
    if (message.type === 'assistant' && message.error) status = '运行失败'
    const blocks = (message as SDKAssistantMessage | SDKUserMessage).message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' && !calls.has(block.id)) {
        calls.set(block.id, { id: block.id, name: block.name, status: '无结果' })
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const call = calls.get(block.tool_use_id)
        if (call) call.status = block.is_error ? '报错' : '已返回'
      }
    }
  }
  return { uuid: input.uuid, status, calls: [...calls.values()] }
}
