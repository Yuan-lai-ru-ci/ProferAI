import type { sendAgentLocalImage } from './agent-image-output-service'
import { formatSendLocalImageToolResultText } from './agent-image-output-contract'

type ToolResult = { content: Array<{ type: 'text'; text: string }>; details?: unknown }

function result(payload: Awaited<ReturnType<typeof sendAgentLocalImage>>): ToolResult {
  return {
    content: [{
      text: formatSendLocalImageToolResultText(payload.image.relativePath),
      type: 'text',
    }],
    // 结构化 details 由 Profer UI 直接消费；不再要求模型回显 marker。
    details: payload,
  }
}

export function formatAgentImageOutputToolResult(payload: Awaited<ReturnType<typeof sendAgentLocalImage>>): ToolResult {
  return result(payload)
}
