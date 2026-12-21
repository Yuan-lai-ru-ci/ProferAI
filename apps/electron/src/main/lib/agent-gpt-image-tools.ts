import { getToolState } from './chat-tool-config'
import { isGptImageAvailable } from './chat-tools/gpt-image-tool'
import type { generateAgentGptImage } from './agent-gpt-image-service'
import { AGENT_IMAGE_OUTPUT_TEXT_RULE, GENERATE_IMAGE_TOOL_NAME } from './agent-image-output-contract'

export const AGENT_GPT_IMAGE_TOOL_NAME = GENERATE_IMAGE_TOOL_NAME

const DESCRIPTION = 'Generate one image from a prompt, edit 1–4 authorized local PNG/JPEG/GIF/WebP reference files, or edit the latest successful image generated in this current Agent session with useLastGeneratedImage. useLastGeneratedImage cannot be combined with referenceImagePaths. Official mode charges 5 Profer credits only after successful delivery. Profer displays the delivered image automatically; do not output Markdown images, file:// links, HTML img tags, or internal image protocol markers.'

type ToolResult = { content: Array<{ type: 'text'; text: string }>; details?: unknown; isError?: boolean }

export function isAgentGptImageAvailable(): boolean {
  return getToolState('gpt-image').enabled && isGptImageAvailable()
}


function toolResult(result: Awaited<ReturnType<typeof generateAgentGptImage>>): ToolResult {
  if (!result.ok) return { content: [{ type: 'text', text: result.error }], details: result, isError: true }
  const chargeHint = result.mode === 'official' ? '，已扣 5 积分' : ''
  return {
    content: [{
      type: 'text',
      text: `图片已成功${result.edited ? '编辑' : '生成'}（1 张）${chargeHint}，已附加到本轮回复。文件相对路径：${result.output.image.relativePath}。${result.revisedPrompt ? `\n修订后的提示词：${result.revisedPrompt}` : ''}\n如需将图片用于皮肤壁纸等后续文件工作流，请使用该相对路径。${AGENT_IMAGE_OUTPUT_TEXT_RULE}`,
    }],
    details: result.output,
  }
}

export function formatAgentGptImageToolResult(result: Awaited<ReturnType<typeof generateAgentGptImage>>): ToolResult {
  return toolResult(result)
}

export const AGENT_GPT_IMAGE_DESCRIPTION = DESCRIPTION
