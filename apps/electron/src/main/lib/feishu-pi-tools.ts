/**
 * 飞书群聊历史 → Pi 原生 ToolDefinition 的调用期注册表。
 *
 * 群聊轮次的 Agent 需要能主动翻页拉取更早的群消息。过去这条能力挂在 Claude SDK 的
 * in-process MCP server 上（`feishu_chat`），但 Pi 不消费 SDK 内存对象，且那条路径是
 * 最后一个仍会加载 `@anthropic-ai/claude-agent-sdk` 的运行时入口。
 *
 * 这里改为按 **sessionId** 在调用期注册只读历史提供者：
 * - `buildPiBuiltinTools(ctx)` 只按 `ctx.sessionId` 取，拿不到就完全不注册工具；
 * - 提供者绑定的是建会话时写入 `ctx.chatId` 的授权群与读历史闭包，模型参数不能改群；
 * - 工具 execute 时再次按当前 run 的会话核对，防止跨会话/并发串读。
 *
 * 不通过外部配置传函数，也不落盘任何状态；桥停止或会话解绑时按 `sessionId` 清理。
 */

import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { FeishuChatMessage } from '@profer/shared'
import type { PiBuiltinToolsContext } from './adapters/pi-builtin-tools'

/** 群聊历史工具的名字与命名空间（与旧 `feishu_chat` MCP server 保持一致的工具全名）。 */
export const FEISHU_CHAT_HISTORY_TOOL_NAME = 'mcp__feishu_chat__fetch_group_chat_history'

/** 单次最多拉取的消息数量（与 feishu-bridge 的 im/v1/messages 分页上限一致）。 */
export const FEISHU_CHAT_HISTORY_MAX_LIMIT = 50
/** 默认拉取的消息数量。 */
export const FEISHU_CHAT_HISTORY_DEFAULT_LIMIT = 20

/** 宿主在群聊轮次开始前提供的只读历史读取器。 */
export interface FeishuGroupChatHistorySource {
  /** 授权群（飞书 chat_id）。工具参数不能覆盖它。 */
  chatId: string
  /** 桥会话 ID；与 `PiBuiltinToolsContext.sessionId` 比对后才能执行。 */
  sessionId: string
  /** 真实分页拉取群历史；`beforeTimestamp` 是毫秒时间戳游标。 */
  fetchHistory(options: { pageSize?: number; beforeTimestamp?: number }): Promise<FeishuChatMessage[]>
}

const sources = new Map<string, FeishuGroupChatHistorySource>()

/** 登记一次群聊轮次的历史源；同一会话覆盖（后到的轮次绑定最新授权群）。 */
export function registerFeishuGroupChatHistory(source: FeishuGroupChatHistorySource): void {
  if (!source.sessionId || !source.chatId) return
  sources.set(source.sessionId, { ...source })
}

/** 会话解绑/桥停止时撤销历史源。 */
export function unregisterFeishuGroupChatHistory(sessionId: string): void {
  sources.delete(sessionId)
}

/** 清空全部历史源（桥 stop 使用）。 */
export function clearFeishuGroupChatHistory(): void {
  sources.clear()
}

export function getFeishuGroupChatHistory(sessionId: string): FeishuGroupChatHistorySource | undefined {
  return sources.get(sessionId)
}

function textResult(text: string, details?: unknown): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details } as AgentToolResult<unknown>
}

/** 与旧 feishu-bridge 的 `formatChatHistoryContext` 输出一致，供模型按时间阅读。 */
export function formatFeishuChatHistoryContext(messages: FeishuChatMessage[]): string {
  if (messages.length === 0) return ''
  const lines = messages.map((msg) => {
    const time = new Date(msg.createTime).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const sender = msg.senderName ?? msg.senderId.slice(0, 8)
    const role = msg.senderType === 'app' ? 'Bot' : sender
    return `[${time}] ${role}: ${msg.content}`
  })
  return ['--- 群聊历史消息（最近） ---', ...lines, '--- 历史消息结束 ---'].join('\n')
}

function clampLimit(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : FEISHU_CHAT_HISTORY_DEFAULT_LIMIT
  return Math.min(FEISHU_CHAT_HISTORY_MAX_LIMIT, Math.max(1, n))
}

/**
 * 构造 Pi 原生 ToolDefinition（仅当该会话登记了群聊历史源）。
 *
 * 返回 `undefined` 表示当前轮不是授权群聊，不注册任何历史工具（私聊/桌面轮次不受影响）。
 */
export function buildFeishuChatHistoryPiTools(sdk: { defineTool(tool: unknown): unknown }, ctx: Pick<PiBuiltinToolsContext, 'sessionId' | 'disabledToolGroups' | 'disabledTools'>): ToolDefinition[] {
  if (ctx.disabledToolGroups?.includes('im')) return []
  const disabled = new Set(ctx.disabledTools ?? [])
  if (disabled.has('fetch_group_chat_history') || disabled.has(FEISHU_CHAT_HISTORY_TOOL_NAME)) return []
  const source = sources.get(ctx.sessionId)
  if (!source) return []

  const tool = sdk.defineTool({
    name: FEISHU_CHAT_HISTORY_TOOL_NAME,
    label: '拉取群聊历史',
    description: '获取飞书群聊的历史消息。当你需要了解更多群聊上下文来完成任务时使用此工具。返回指定数量的历史消息，包含发送者、时间和内容。',
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: FEISHU_CHAT_HISTORY_MAX_LIMIT, description: '要获取的消息数量（默认 20，最多 50）' })),
      before_timestamp: Type.Optional(Type.Number({ description: '获取此时间戳（毫秒）之前的消息，用于向前翻页' })),
    }),
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as { limit?: unknown; before_timestamp?: unknown }
      // 执行期再次按当前会话核对：授权群在登记时冻结，工具参数不能改群。
      const current = sources.get(ctx.sessionId)
      if (!current) {
        return textResult('当前会话没有授权访问任何飞书群聊历史。')
      }
      const beforeTimestamp = typeof args.before_timestamp === 'number' && Number.isFinite(args.before_timestamp)
        ? Math.max(0, Math.floor(args.before_timestamp))
        : undefined
      const messages = await current.fetchHistory({ pageSize: clampLimit(args.limit), beforeTimestamp })
      if (messages.length === 0) return textResult('没有更多历史消息。')
      const formatted = formatFeishuChatHistoryContext(messages)
      const oldestTimestamp = messages[0]?.createTime ?? 0
      return textResult(`${formatted}\n\n（如需更早的消息，使用 before_timestamp: ${oldestTimestamp}）`)
    },
  })

  return [tool as ToolDefinition]
}
