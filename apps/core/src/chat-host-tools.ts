import { createHash } from 'node:crypto'
import type { ToolCall, ToolDefinition, ToolResult } from '@profer/core/providers'

export const CHAT_HOST_TOOL_IDS = ['chat-preview-attachment', 'chat-clipboard-write'] as const
export type ChatHostOperation = 'chat.preview.open' | 'chat.clipboard.write'
export interface ChatHostRun { conversationId: string; runId: string; connectionId: string; signal: AbortSignal }
export interface ChatHostToolPorts {
  isCurrent(run: ChatHostRun): boolean
  readAttachment(relativePath: string): string
  request(run: ChatHostRun, operation: ChatHostOperation, payload: unknown): Promise<unknown>
}
const TOOLS: Record<typeof CHAT_HOST_TOOL_IDS[number], ToolDefinition> = {
  'chat-preview-attachment': { name: 'chat_preview_attachment', description: 'Ask the desktop user before opening a read-only preview of an attachment present in this Chat run.', parameters: { type: 'object', properties: { attachment: { type: 'string', description: 'Exact attachment filename from this Chat run.' } }, required: ['attachment'] } },
  'chat-clipboard-write': { name: 'chat_write_clipboard', description: 'Ask the desktop user before replacing their clipboard with text. Only use when the user requests copying.', parameters: { type: 'object', properties: { text: { type: 'string', description: 'Text to copy.' } }, required: ['text'] } },
}
export function chatHostDefinitions(ids: readonly string[]) {
  return CHAT_HOST_TOOL_IDS.filter(id => ids.includes(id)).map(id => TOOLS[id])
}

/** The caller supplies run-owned attachments, never a model-provided path or client-supplied permission. */
export async function executeChatHostTool(ports: ChatHostToolPorts, run: ChatHostRun, selectedIds: readonly string[], files: readonly { filename: string; localPath: string }[], call: ToolCall): Promise<ToolResult> {
  const assertCurrent = () => { run.signal.throwIfAborted(); if (!ports.isCurrent(run)) throw new Error('Chat 运行或桌面连接已失效') }
  try {
    assertCurrent()
    const input = call.arguments
    if (call.name === TOOLS['chat-clipboard-write'].name && selectedIds.includes('chat-clipboard-write')) {
      if (typeof input.text !== 'string' || !input.text || Buffer.byteLength(input.text) > 64 * 1024) throw new Error('剪贴板文本无效或超长')
      await ports.request(run, 'chat.clipboard.write', { text: input.text })
    } else if (call.name === TOOLS['chat-preview-attachment'].name && selectedIds.includes('chat-preview-attachment')) {
      const matches = files.filter(file => file.filename === input.attachment)
      if (matches.length !== 1) throw new Error('附件不存在或文件名不唯一')
      const file = matches[0]!
      if (!file.localPath.startsWith(`${run.conversationId}/`) || !/^[^\\/:\x00-\x1f]{1,240}$/.test(file.filename) || file.filename === '.' || file.filename === '..' || !/\.(?:pdf|docx|pptx|xlsx|png|jpe?g|gif|webp|md|txt)$/i.test(file.filename)) throw new Error('所选附件不能作为桌面预览')
      const bytes = Buffer.from(ports.readAttachment(file.localPath), 'base64')
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error('预览附件为空或超长')
      assertCurrent()
      await ports.request(run, 'chat.preview.open', { content: { name: file.filename, byteLength: bytes.length, base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') } })
    } else throw new Error('本轮未选择此桌面工具')
    assertCurrent()
    return { toolCallId: call.id, content: '桌面已完成操作' }
  } catch (error) { return { toolCallId: call.id, isError: true, content: error instanceof Error ? error.message : '桌面操作失败' } }
}
