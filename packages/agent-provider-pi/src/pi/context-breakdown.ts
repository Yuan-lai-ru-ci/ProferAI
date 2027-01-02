/**
 * Pi 模型请求的上下文构成估算。
 *
 * Pi 0.86 的 AgentContext / StreamFn 只带 messages：系统提示词、追加的项目/角色指令
 * 和工具声明都由 transcript 里的 system 消息承载（AgentState.systemPrompt 是从
 * system 消息回放出的只读视图）。这里对 streamFunction 实际收到的、已经过
 * transformContext + convertToLlm + normalizeContext 的 Context 估算四类权重，
 * 再按同一条 assistant 消息实测的含缓存 inputTokens 配成非负整数明细。
 *
 * 只读估算，不改动任何发给模型的内容；只产出四个数字，不保留消息、附件或 base64。
 */
import type { AgentContextBreakdown, SDKAssistantMessage } from '@profer/shared'
import type { Message, SystemMessage } from '@earendil-works/pi-ai'

export type PiContextBreakdownWeights = AgentContextBreakdown

/** Pi 自带的上下文计量/回放函数；pi-ai 是纯 ESM，只能通过动态 import 在运行时取用。 */
export interface PiContextMeter {
  estimateMessageTokens(message: Message): number
  estimateTextTokens(text: string): number
  getCurrentSystemMessage(messages: readonly { role: string }[]): SystemMessage | undefined
  getSystemMessageText(message: SystemMessage): string
}

export async function loadPiContextMeter(): Promise<PiContextMeter> {
  const [estimate, transcript, text] = await Promise.all([
    import('@earendil-works/pi-ai/utils/estimate'),
    import('@earendil-works/pi-ai/utils/transcript'),
    import('@earendil-works/pi-ai/utils/text'),
  ])
  return {
    estimateMessageTokens: estimate.estimateMessageTokens,
    estimateTextTokens: estimate.estimateTextTokens,
    getCurrentSystemMessage: transcript.getCurrentSystemMessage,
    getSystemMessageText: text.getSystemMessageText,
  }
}

const BREAKDOWN_KEYS = ['systemInstructions', 'toolDefinitions', 'messages', 'toolResults'] as const

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * 按实际发送的 Pi Context 估算四类内容权重（token 估算，非最终配额）。
 * - systemInstructions：回放后的系统提示词 + 追加的 system 指令（项目指令、收尾提示）
 * - toolDefinitions：当前生效的工具声明（名称、说明、参数 schema）
 * - messages：user / assistant 文本、思考、附件与 assistant 的 toolCall 参数
 * - toolResults：toolResult 内容（图片按固定权重，不序列化 base64）
 */
export function estimatePiContextBreakdownWeights(
  context: { messages: readonly Message[] },
  meter: PiContextMeter,
): PiContextBreakdownWeights {
  const messages = context.messages
  let messagesTokens = 0
  let toolResultsTokens = 0
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'assistant') {
      messagesTokens += meter.estimateMessageTokens(message)
    } else if (message.role === 'toolResult') {
      toolResultsTokens += meter.estimateMessageTokens(message)
    }
  }
  const currentSystem = meter.getCurrentSystemMessage(messages)
  const systemInstructions = currentSystem ? meter.estimateTextTokens(meter.getSystemMessageText(currentSystem)) : 0
  // 回放后的 system 只含当前文本与生效工具，复用 Pi 对声明的估算，避免再次回放。
  const toolDefinitions = currentSystem ? meter.estimateMessageTokens(currentSystem) - systemInstructions : 0
  return {
    systemInstructions,
    toolDefinitions,
    messages: messagesTokens,
    toolResults: toolResultsTokens,
  }
}

/** 与 Electron 读取快照同口径：含缓存读写的实测输入，非法或为 0 时视为缺少来源。 */
function measuredSdkInputTokens(usage: SDKAssistantMessage['message']['usage'] | undefined): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const parts = [
    usage.input_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
    usage.cache_creation_input_tokens ?? 0,
  ]
  if (!parts.every(isNonNegativeSafeInteger)) return undefined
  const total = parts.reduce((sum, value) => sum + value, 0)
  if (!Number.isSafeInteger(total) || total <= 0) return undefined
  return total
}

/**
 * 用最大余数法把实测 inputTokens 按权重分给四项：非负安全整数，合计严格等于
 * inputTokens；权重或总量无效时返回 undefined（调用方只保留原有总量）。
 */
export function allocateContextBreakdown(
  weights: PiContextBreakdownWeights,
  inputTokens: number,
): AgentContextBreakdown | undefined {
  if (!weights || !Number.isSafeInteger(inputTokens) || inputTokens <= 0) return undefined
  const values = BREAKDOWN_KEYS.map(key => weights[key])
  if (!values.every(isNonNegativeSafeInteger)) return undefined
  const totalWeight = values.reduce((total, value) => total + value, 0)
  if (!Number.isSafeInteger(totalWeight) || totalWeight <= 0) return undefined

  const denominator = BigInt(totalWeight)
  const breakdown: AgentContextBreakdown = { systemInstructions: 0, toolDefinitions: 0, messages: 0, toolResults: 0 }
  let remaining = inputTokens
  const order = BREAKDOWN_KEYS.map(key => {
    const numerator = BigInt(inputTokens) * BigInt(weights[key])
    breakdown[key] = Number(numerator / denominator)
    remaining -= breakdown[key]
    return { key, remainder: Number(numerator % denominator) }
  }).sort((a, b) => b.remainder - a.remainder)
  for (const { key } of order.slice(0, remaining)) breakdown[key]++
  return breakdown
}

/**
 * 为一条最终 assistant 消息生成明细：只认有效消息（无错误、非失败终态）且实测
 * 含缓存输入有效的情况；其余情况返回 undefined，不携带任何数字。
 */
export function contextBreakdownForAssistantMessage(
  message: Pick<SDKAssistantMessage, 'message' | 'error'>,
  weights: PiContextBreakdownWeights | undefined,
): AgentContextBreakdown | undefined {
  if (!weights || !message || message.error) return undefined
  if (message.message?.stop_reason === 'error') return undefined
  const inputTokens = measuredSdkInputTokens(message.message?.usage)
  if (inputTokens === undefined) return undefined
  return allocateContextBreakdown(weights, inputTokens)
}
