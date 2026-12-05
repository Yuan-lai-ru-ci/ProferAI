/** 从一轮消息里收集「图片工具 → 图片附件」，供渲染层区分正文配图与过程缩略图。 */
import type { SDKAssistantMessage, SDKMessage, SDKUserMessage } from '@profer/shared'
import {
  isAgentContextImageToolName,
  isAgentImageOutputToolName,
  parseAgentImageAttachmentDetails,
  type ParsedAgentImageAttachment,
} from './image-attachment-marker'

function collectImageToolUseIds(messages: SDKMessage[], accepts: (name: string) => boolean): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.type !== 'assistant') continue
    const assistantMessage = message as SDKAssistantMessage
    // 子 Agent 的图片调用留在它自己的工具块内，不提升到主回复。
    if (assistantMessage.parent_tool_use_id) continue
    for (const block of assistantMessage.message?.content ?? []) {
      if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
      if (accepts(block.name)) ids.add(block.id)
    }
  }
  return ids
}

/**
 * 图片只认工具结果顶层的结构化 details，不依赖模型在正文里回显标记。
 * 返回 Map 的顺序不参与渲染；渲染顺序由工具调用在消息里的位置决定。
 */
function collectImagesByToolUseId(
  messages: SDKMessage[],
  accepts: (name: string) => boolean,
): Map<string, ParsedAgentImageAttachment[]> {
  const imageToolUseIds = collectImageToolUseIds(messages, accepts)
  if (imageToolUseIds.size === 0) return new Map()

  const outputs = new Map<string, ParsedAgentImageAttachment[]>()
  for (const message of messages) {
    if (message.type !== 'user') continue
    const userMessage = message as SDKUserMessage
    if (userMessage.parent_tool_use_id) continue
    const content = userMessage.message?.content
    if (!Array.isArray(content)) continue

    const rawMessage = userMessage as unknown as Record<string, unknown>
    const images = parseAgentImageAttachmentDetails(rawMessage.tool_use_result ?? rawMessage.toolUseResult)
    if (images.length === 0) continue

    for (const block of content) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      if (imageToolUseIds.has(block.tool_use_id)) outputs.set(block.tool_use_id, images)
    }
  }
  return outputs
}

/** 交付型图片（generate_image）：本轮尾部可提升为正文配图。 */
export function collectTurnImageOutputs(messages: SDKMessage[]): Map<string, ParsedAgentImageAttachment[]> {
  return collectImagesByToolUseId(messages, isAgentImageOutputToolName)
}

/** 上下文型图片（send_local_image）：只供模型查看，留在过程组内渲染。 */
export function collectTurnContextImageOutputs(messages: SDKMessage[]): Map<string, ParsedAgentImageAttachment[]> {
  return collectImagesByToolUseId(messages, isAgentContextImageToolName)
}
