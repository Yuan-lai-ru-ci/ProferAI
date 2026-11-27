import { mkdir } from 'node:fs/promises'
import { z } from 'zod'
import { Type } from 'typebox'
import type { AnyZodRawShape } from '@anthropic-ai/claude-agent-sdk'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { SEND_LOCAL_IMAGE_TOOL_DESCRIPTION, SEND_LOCAL_IMAGE_TOOL_NAME, formatSendLocalImageToolResultText } from '@profer/shared'
import { sendAgentLocalImage } from '@profer/agent-runtime/image-output'

export const CORE_IMAGE_OUTPUT_MCP_SERVER_NAME = 'agent-image-output'
export const CORE_IMAGE_OUTPUT_CLAUDE_TOOL_NAME = `mcp__${CORE_IMAGE_OUTPUT_MCP_SERVER_NAME}__${SEND_LOCAL_IMAGE_TOOL_NAME}`

export interface CoreImageOutputToolContext {
  /** 会话工作目录：相对路径基准与授权根。 */
  agentCwd: string
  /** 会话私有存储根（Core 的 session-workspaces/<id>），图片产物唯一落点。 */
  storageDir: string
  /** 用户授权的附加目录（来自会话/工作区配置）。 */
  allowedRoots: readonly string[]
  signal: AbortSignal
  disabledTools?: readonly string[]
}

const schema = z.object({ path: z.string().min(1).max(4096) })

function enabled(context: CoreImageOutputToolContext): boolean {
  return context.disabledTools?.includes(SEND_LOCAL_IMAGE_TOOL_NAME) !== true
    && context.disabledTools?.includes(CORE_IMAGE_OUTPUT_CLAUDE_TOOL_NAME) !== true
}

async function execute(context: CoreImageOutputToolContext, input: unknown) {
  context.signal.throwIfAborted()
  const { path } = schema.parse(input)
  // 存储根是 Core 自己算出来的会话目录：缺失时先创建，再交给共享实现校验与写入。
  await mkdir(context.storageDir, { recursive: true, mode: 0o700 })
  const payload = await sendAgentLocalImage({ path }, { agentCwd: context.agentCwd, storageDir: context.storageDir, allowedRoots: [...context.allowedRoots] })
  context.signal.throwIfAborted()
  return {
    content: [{ type: 'text' as const, text: formatSendLocalImageToolResultText(payload.image.relativePath) }],
    details: payload,
  }
}

/** Pi 与 Claude 共用同一工具与结果契约；预设禁用时不注入。 */
export async function loadCorePiImageOutputTools(context: CoreImageOutputToolContext): Promise<ToolDefinition[]> {
  if (!enabled(context)) return []
  const sdk = await import('@earendil-works/pi-coding-agent')
  return [sdk.defineTool({
    // Pi 的自定义工具直接使用裸名（与桌面 Pi 注入一致）；Claude 走 MCP 全名。
    name: SEND_LOCAL_IMAGE_TOOL_NAME,
    label: SEND_LOCAL_IMAGE_TOOL_NAME,
    description: SEND_LOCAL_IMAGE_TOOL_DESCRIPTION,
    parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(schema)),
    async execute(_id, input) {
      return await execute(context, input)
    },
  })]
}

export async function createCoreClaudeImageOutputMcpServer(
  sdk: Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'tool' | 'createSdkMcpServer'>,
  context: CoreImageOutputToolContext,
) {
  return sdk.createSdkMcpServer({
    name: CORE_IMAGE_OUTPUT_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: enabled(context) ? [sdk.tool(
      SEND_LOCAL_IMAGE_TOOL_NAME, SEND_LOCAL_IMAGE_TOOL_DESCRIPTION, schema.shape as AnyZodRawShape,
      async input => await execute(context, input),
    )] : [],
  })
}
