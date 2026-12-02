/**
 * 回合结束后的「下一句输入建议」——纯逻辑。
 *
 * 只做三件事：
 * 1. 判断这一轮是否应该生成建议（用户发起、正常完成、有窗口、不是子会话/归档会话）；
 * 2. 从会话消息里裁出最近几轮对话，构造一次性模型调用；
 * 3. 清洗模型返回，拒绝空泛、重复、格式化或不可用作输入的文本。
 *
 * 不读文件、不发请求，方便单测；真正的模型调用在 turn-suggestion-service.ts。
 */

import type { AgentEndReason, AgentRunInitiator, ProferPermissionMode } from '@profer/shared'

export interface TurnSuggestionGateInput {
  initiator?: AgentRunInitiator
  stoppedByUser?: boolean
  resultErrors?: string[]
  backgroundTasksPending?: boolean
  endReason?: AgentEndReason
  outcomeStatus?: 'completed' | 'failed' | 'stopped'
  archived?: boolean
  draft?: boolean
  parentSessionId?: string | null
  sourceAutomationId?: string
  permissionMode?: ProferPermissionMode
  hasWindow: boolean
}

/** 只有用户发起、正常结束、会话可输入时才值得花一次模型调用。 */
export function shouldGenerateTurnSuggestion(input: TurnSuggestionGateInput): boolean {
  if (input.initiator !== 'user') return false
  if (input.stoppedByUser) return false
  if (input.backgroundTasksPending) return false
  if (input.resultErrors && input.resultErrors.length > 0) return false
  if (input.outcomeStatus && input.outcomeStatus !== 'completed') return false
  if (input.endReason && input.endReason !== 'completed') return false
  if (input.archived || input.draft) return false
  if (input.parentSessionId) return false
  if (input.sourceAutomationId) return false
  // Plan 模式由 orchestrator 注入「请执行该计划」，不要再用回合建议抢输入框。
  if (input.permissionMode === 'plan') return false
  if (!input.hasWindow) return false
  return true
}

export interface TurnSuggestionMessage {
  role: 'user' | 'assistant'
  content: string
}

const DEFAULT_MAX_MESSAGES = 6
const DEFAULT_PER_MESSAGE_CHARS = 1200
const DEFAULT_TOTAL_CHARS = 4000
/** 与 prompt 的 6–40 字保持一致；中文按 Unicode 码点计数。 */
const MAX_SUGGESTION_CHARS = 40

function compactMessageText(content: string, limit: number): string {
  // 用户消息里可能带附件正文/XML 注入块；建议生成只需要对话语义，去掉明显的大块标签。
  const withoutFileBlocks = content
    .replace(/<file\b[^>]*>[\s\S]*?<\/file>/gi, '[附件]')
    .replace(/<attached[-_]files?[\s\S]*?<\/attached[-_]files?>/gi, '[附件]')
  const normalized = withoutFileBlocks.replace(/\r\n/g, '\n').trim()
  const chars = Array.from(normalized)
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : normalized
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const typed = block as { type?: unknown; text?: unknown }
    if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
  }
  return parts.join('\n')
}

/**
 * 会话消息同时存在两种持久化形态：
 * - AgentMessage：{ role, content: string }
 * - Core / Pi 的 SDKMessage：{ type: 'user' | 'assistant', message: { content: [...] } }
 * 这里统一成 { role, content }，避免只支持一种格式时静默拿不到对话。
 */
function normalizeTurnSuggestionMessage(raw: unknown): TurnSuggestionMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const role: 'user' | 'assistant' | null = record.role === 'user' || record.role === 'assistant'
    ? record.role
    : record.type === 'user' || record.type === 'assistant'
      ? record.type
      : null
  if (!role) return null
  const message = record.message && typeof record.message === 'object'
    ? record.message as Record<string, unknown>
    : undefined
  const content = typeof record.content === 'string'
    ? record.content
    : message
      ? textFromContent(message.content)
      : textFromContent(record.content)
  return content.trim() ? { role, content: content.trim() } : null
}

/**
 * 取最近若干条 user/assistant 消息，按时间顺序返回。
 * 总量超限时优先保留最近的消息，避免旧上下文挤掉当前任务。
 */
export function collectTurnSuggestionMessages(
  messages: readonly unknown[],
  options: { maxMessages?: number; perMessageChars?: number; totalChars?: number } = {},
): TurnSuggestionMessage[] {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES
  const perMessageChars = options.perMessageChars ?? DEFAULT_PER_MESSAGE_CHARS
  const totalChars = options.totalChars ?? DEFAULT_TOTAL_CHARS

  const candidates = messages
    .map(normalizeTurnSuggestionMessage)
    .filter((message): message is TurnSuggestionMessage => message !== null)
    .map((message) => ({
      role: message.role,
      content: compactMessageText(message.content, perMessageChars),
    }))
    .filter((message) => message.content.length > 0)
    .slice(-maxMessages)

  if (!candidates.some((message) => message.role === 'user')) return []
  if (!candidates.some((message) => message.role === 'assistant')) return []

  const selected: TurnSuggestionMessage[] = []
  let used = 0
  for (let index = candidates.length - 1; index >= 0; index--) {
    const message = candidates[index]!
    const cost = message.content.length
    if (selected.length > 0 && used + cost > totalChars) break
    selected.unshift(message)
    used += cost
  }
  return selected
}

export const TURN_SUGGESTION_SYSTEM_PROMPT = [
  '你是 Profer 的「下一句输入建议」生成器。根据最近对话，预测用户接下来最可能输入的一句简短指令。',
  '规则：',
  '1. 只输出这句话本身，不要引号、Markdown、解释、编号或“建议：”前缀。',
  '2. 使用与用户最近一条消息相同的语言。',
  '3. 6–40 个字符，具体、可执行；不要只写“继续”“好的”。',
  '4. 如果对话已经明确结束，或没有合理的下一步，输出空字符串。',
  '5. 不要重复用户最近已经说过的话。',
].join('\n')

export interface TurnSuggestionPrompt {
  system: string
  user: string
}

export function buildTurnSuggestionPrompt(messages: TurnSuggestionMessage[]): TurnSuggestionPrompt | null {
  if (messages.length === 0) return null
  const transcript = messages
    .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`)
    .join('\n\n')
  return {
    system: TURN_SUGGESTION_SYSTEM_PROMPT,
    user: `最近对话：\n${transcript}`,
  }
}

const GENERIC_SUGGESTIONS = new Set([
  '继续', '好的', '好', '可以', '谢谢', '嗯', '没有', '无', 'none', 'n/a',
  'ok', 'okay', 'continue', 'go on', '下一步',
])

function normalizeForComparison(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 清洗模型输出。返回 null 表示这条建议不该展示。
 *
 * 约束比标题生成更严：建议会直接成为输入框里的可发送文本，不能带 Markdown、
 * 编号、引号或「建议：」前缀，也不能是空泛的“继续”。
 */
export function sanitizeTurnSuggestion(raw: string, lastUserText?: string): string | null {
  let text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return null

  // 模型偶尔会包一层代码块；只取第一行正文。
  text = text.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim()
  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean)
  if (!firstLine) return null
  text = firstLine

  text = text.replace(/^(?:[-*•]|\d+[.)、])\s*/, '')
  text = text.replace(/^(?:建议|下一步|下一个问题|你可以|可以试试|建议你|suggestion|next)\s*[：:]\s*/i, '')
  text = text.replace(/\*\*|__|`/g, '')
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
  text = text.replace(/\s+/g, ' ').trim()
  text = text.replace(/[。.!！?？;；]+$/u, '').trim()

  if (!text) return null
  if (text.length < 2) return null

  const chars = Array.from(text)
  if (chars.length > MAX_SUGGESTION_CHARS) {
    const clipped = chars.slice(0, MAX_SUGGESTION_CHARS).join('')
    const lastSpace = clipped.lastIndexOf(' ')
    text = (lastSpace > 20 ? clipped.slice(0, lastSpace) : clipped).trim()
  }
  if (!text) return null

  if (/^[{\[]/.test(text) || /<[a-z][^>]*>/i.test(text)) return null
  if (GENERIC_SUGGESTIONS.has(normalizeForComparison(text))) return null
  if (lastUserText && normalizeForComparison(text) === normalizeForComparison(lastUserText)) return null

  return text
}

/** 最近一条用户消息，用于清洗时避免建议复读用户原话。 */
export function lastUserMessageText(messages: TurnSuggestionMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === 'user') return message.content
  }
  return undefined
}
