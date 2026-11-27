import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Type } from 'typebox'
import type { AnyZodRawShape } from '@anthropic-ai/claude-agent-sdk'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  INSPECT_VISUALIZATION_DESCRIPTION,
  PRESENT_VISUALIZATION_DESCRIPTION,
  type PresentVisualizationInput,
  type VisualizationContext,
  type VisualizationRecord,
} from '@profer/shared'
import { presentVisualization, readVisualization } from '@profer/session-store/visualization-records'

export const CORE_VISUALIZATION_MCP_SERVER_NAME = 'visualization'
export const CORE_VISUALIZATION_TOOL_NAMES = ['present_visualization', 'inspect_visualization'] as const
export type CoreVisualizationToolName = typeof CORE_VISUALIZATION_TOOL_NAMES[number]

export interface CoreVisualizationToolContext {
  /** 由 Core 会话推导的可视化上下文（工作目录 + 会话存储根）。 */
  context: VisualizationContext
  signal: AbortSignal
  /** 预设禁用的单个工具（短名或 mcp__visualization__ 全名）。 */
  disabledTools?: readonly string[]
  /** 记录更新广播（渲染层据此即时刷新会话内可视化）。 */
  onUpdate?: (record: VisualizationRecord) => void
  /** 公布门禁：计划模式或本轮取消时抛错。 */
  assertCanPresent?: () => void
}

const optionalText = (max: number) => z.string().max(max).optional()
const schemas = {
  present_visualization: z.object({
    filePath: optionalText(4096),
    format: z.enum(['html', 'fragment']).optional(),
    chart: z.object({
      chartType: z.enum(['bar', 'line', 'pie', 'scatter']),
      xKey: optionalText(200), xAxisLabel: optionalText(200), nameKey: optionalText(200), valueKey: optionalText(200),
      layout: z.enum(['horizontal', 'vertical']).optional(),
      series: z.array(z.object({ dataKey: z.string().min(1), label: optionalText(200), valuePrefix: optionalText(40), valueSuffix: optionalText(40) })).min(1).max(8),
      data: z.array(z.record(z.string(), z.union([z.string(), z.number()]))).min(1).max(200),
    }).optional(),
    title: z.string().min(1).max(120),
    summary: z.string().min(1).max(2000),
    kind: z.enum(['structure', 'comparison', 'data', 'explanation']).optional(),
    objects: z.array(z.object({ id: z.string().min(1).max(120), label: z.string().min(1).max(200), text: z.string().max(2000).optional() })).max(200).optional(),
    visualizationId: optionalText(200),
    baseRevision: optionalText(200),
    sourceMessageId: optionalText(200),
    sourceText: optionalText(10000),
  }),
  inspect_visualization: z.object({
    visualizationId: z.string().min(1).max(200),
    revision: optionalText(200),
  }),
}
const descriptions: Record<CoreVisualizationToolName, string> = {
  present_visualization: PRESENT_VISUALIZATION_DESCRIPTION,
  inspect_visualization: INSPECT_VISUALIZATION_DESCRIPTION,
}

function fullName(name: CoreVisualizationToolName): string { return `mcp__${CORE_VISUALIZATION_MCP_SERVER_NAME}__${name}` }
function enabled(context: CoreVisualizationToolContext, name: CoreVisualizationToolName): boolean {
  return context.disabledTools?.includes(name) !== true && context.disabledTools?.includes(fullName(name)) !== true
}

async function execute(context: CoreVisualizationToolContext, name: CoreVisualizationToolName, input: unknown, toolCallId: string) {
  context.signal.throwIfAborted()
  if (name === 'present_visualization') {
    context.assertCanPresent?.()
    const args = schemas.present_visualization.parse(input) as PresentVisualizationInput
    const normalized = args.chart === undefined && args.format === undefined ? { ...args, format: 'fragment' as const } : args
    const record = await presentVisualization(normalized, context.context, toolCallId, () => {
      context.signal.throwIfAborted()
      context.assertCanPresent?.()
    })
    context.onUpdate?.(record)
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ visualization: record, message: '可视化已保存，会直接显示在当前会话。不要输出内部协议标记。' }) }],
      details: { visualization: record },
    }
  }
  const args = schemas.inspect_visualization.parse(input)
  const content = await readVisualization(context.context, args.visualizationId, args.revision)
  return { content: [{ type: 'text' as const, text: JSON.stringify(content) }], details: { visualization: content.record } }
}

/** Pi 与 Claude 共用同一执行与结果契约；预设禁用时不注入。 */
export async function loadCorePiVisualizationTools(context: CoreVisualizationToolContext): Promise<ToolDefinition[]> {
  const sdk = await import('@earendil-works/pi-coding-agent')
  return CORE_VISUALIZATION_TOOL_NAMES.filter(name => enabled(context, name)).map(name => sdk.defineTool({
    name, label: name === 'present_visualization' ? '会话内可视化' : '读取可视化',
    description: descriptions[name],
    parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(schemas[name])),
    async execute(toolCallId, input) {
      return await execute(context, name, input, typeof toolCallId === 'string' && toolCallId ? toolCallId : randomUUID())
    },
  }))
}

export async function createCoreClaudeVisualizationMcpServer(
  sdk: Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'tool' | 'createSdkMcpServer'>,
  context: CoreVisualizationToolContext,
) {
  return sdk.createSdkMcpServer({
    name: CORE_VISUALIZATION_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: CORE_VISUALIZATION_TOOL_NAMES.filter(name => enabled(context, name)).map(name => sdk.tool(
      name, descriptions[name], schemas[name].shape as AnyZodRawShape,
      async input => await execute(context, name, input, randomUUID()),
    )),
  })
}
