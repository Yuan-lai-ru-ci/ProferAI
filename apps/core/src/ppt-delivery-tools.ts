import { z } from 'zod'
import { Type } from 'typebox'
import type { AnyZodRawShape } from '@anthropic-ai/claude-agent-sdk'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { auditPptDelivery as auditPptEntries, planPptVisuals, type PptDeliveryAudit, type PptVisualPlan } from '@profer/shared'
import { OoxmlZipReader } from '../../../packages/office-engine/src/node'
import type { CoreHostFilePort } from './host-tools'

/** 审计只需 ZIP 条目，128 MiB 覆盖常见大图 PPT；超过则拒绝而不是整份读入内存。 */
const MAX_PPT_BYTES = 128 * 1024 * 1024
export const CORE_PPT_MCP_SERVER_NAME = 'ppt-delivery'
export const CORE_PPT_TOOL_NAMES = ['plan_ppt_visuals', 'audit_ppt_delivery'] as const
export type CorePptToolName = typeof CORE_PPT_TOOL_NAMES[number]

export interface CorePptToolContext {
  files: CoreHostFilePort
  signal: AbortSignal
  /** 预设禁用的单个工具（短名或 mcp__ppt-delivery__ 全名）。 */
  disabledTools?: readonly string[]
}

const heroVisual = z.enum(['real_image', 'chart', 'diagram', 'data_typography'])
const visualPlanSchema = z.object({
  deckIntent: z.string().min(1).max(300),
  slides: z.array(z.object({
    slideNumber: z.number().int().positive(),
    slidePurpose: z.string().min(1).max(300),
    heroVisual,
    materialQuery: z.string().max(200).optional(),
    fallbackReason: z.string().max(300).optional(),
  })).min(1),
})
const schemas = {
  plan_ppt_visuals: z.object({
    deckIntent: z.string().min(1).max(300),
    slides: z.array(z.object({
      slideNumber: z.number().int().positive().optional(),
      title: z.string().min(1).max(200),
      purpose: z.string().max(300).optional(),
    })).min(1),
  }),
  audit_ppt_delivery: z.object({
    filePath: z.string().min(1).max(4096),
    visualPlan: visualPlanSchema.optional(),
  }),
}
const descriptions: Record<CorePptToolName, string> = {
  plan_ppt_visuals: '在生成多页 PPT 前创建逐页视觉计划。每页必须指定真实图片、图表、图解或数据大字之一。',
  audit_ppt_delivery: 'PPT 生成后必须调用。审计 PPTX 中逐页图片、图表、形状与文本；若视觉计划要求的主视觉未落地或整套无图片无图表，将返回 needsRevision=true，必须修订后再交付。',
}

function fullName(name: CorePptToolName): string { return `mcp__${CORE_PPT_MCP_SERVER_NAME}__${name}` }
function enabled(context: CorePptToolContext, name: CorePptToolName): boolean {
  return context.disabledTools?.includes(name) !== true && context.disabledTools?.includes(fullName(name)) !== true
}

function result(payload: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }], details: payload }
}

/**
 * 审计一份 PPTX：只从所属 Core 的授权读取器取内容，不信任工具传入的任意路径。
 * 未通过时仍然返回结构化审计（needsRevision/reasons），与桌面一致：由模型据此修订，而不是工具直接失败。
 */
export async function auditPptDeliveryFile(context: CorePptToolContext, filePath: string, plan?: PptVisualPlan): Promise<PptDeliveryAudit> {
  context.signal.throwIfAborted()
  const file = await context.files.readAuthorizedFile(filePath, MAX_PPT_BYTES, context.signal)
  context.signal.throwIfAborted()
  const zip = new OoxmlZipReader(Buffer.from(file.bytes))
  return auditPptEntries({
    filePath: file.name,
    entryNames: zip.listEntries(),
    readText: entryName => zip.readText(entryName) ?? '',
  }, plan)
}

async function execute(context: CorePptToolContext, name: CorePptToolName, input: unknown): Promise<ReturnType<typeof result>> {
  if (!enabled(context, name)) throw new Error('当前预设已禁用此 PPT 工具')
  if (name === 'plan_ppt_visuals') {
    const args = schemas.plan_ppt_visuals.parse(input)
    return result(planPptVisuals(args.deckIntent, args.slides))
  }
  const args = schemas.audit_ppt_delivery.parse(input)
  return result(await auditPptDeliveryFile(context, args.filePath, args.visualPlan))
}

/** Pi 与 Claude 共用同一执行结果；两个入口都只暴露未被预设禁用的工具。 */
export async function loadCorePiPptTools(context: CorePptToolContext): Promise<ToolDefinition[]> {
  const sdk = await import('@earendil-works/pi-coding-agent')
  return CORE_PPT_TOOL_NAMES.filter(name => enabled(context, name)).map(name => sdk.defineTool({
    name: fullName(name), label: name, description: descriptions[name],
    parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(schemas[name])),
    async execute(_id, input) {
      return await execute(context, name, input)
    },
  }))
}

export async function createCoreClaudePptMcpServer(
  sdk: Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'tool' | 'createSdkMcpServer'>,
  context: CorePptToolContext,
) {
  return sdk.createSdkMcpServer({
    name: CORE_PPT_MCP_SERVER_NAME,
    version: '1.0.0',
    tools: CORE_PPT_TOOL_NAMES.filter(name => enabled(context, name)).map(name => sdk.tool(
      name, descriptions[name], schemas[name].shape as AnyZodRawShape,
      async input => await execute(context, name, input),
      { annotations: { readOnlyHint: true } },
    )),
  })
}
