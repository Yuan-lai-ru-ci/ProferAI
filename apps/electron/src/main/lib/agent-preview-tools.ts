import { createHash, randomUUID } from 'node:crypto'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type {
  AgentFilePreviewInspectRequest,
  AgentFilePreviewInspectResult,
  AgentFilePreviewReport,
  InspectPreviewInput,
  InspectPreviewResult,
  ProferEvent,
} from '@profer/shared'
import {
  inspectPreview,
  renderAuthorizedPreview,
  type PreviewInspectionContext,
  type PreviewInspectionResult,
} from './preview-inspection-service'
import { resolvePreviewCapability } from '@profer/shared'

export const AGENT_INSPECT_PREVIEW_TOOL_NAME = 'inspect_preview'
export const AGENT_INSPECT_PREVIEW_DESCRIPTION = 'Inspect current local Markdown/HTML/image/PDF/DOCX/XLSX/text content or visuals. Authorized workspace/attached paths only, no arbitrary file URLs. PPTX uses open_file_preview then inspect_file_preview, not this tool. mode: content/visual/both; scope: overview/page/all, 1-based page. Returns current revision; previousRevision detects changes.'

type RuntimeImageBlock = { type: 'image'; data: string; mimeType: string }
type RuntimeTextBlock = { type: 'text'; text: string }

/**
 * 单次预览工具结果进入模型请求的图片预算。
 *
 * 渲染层允许一次生成最多 80 张（多页 PPT/PDF），但整包塞进模型请求会直接撞上网关
 * body 上限（预览图约 463KB/张，80 张 base64 接近 50MB）。这里按张数和 base64 字节
 * 双上限截断，模型需要更多页时用 scope=page 分批读取。
 */
const MAX_MODEL_PREVIEW_IMAGES = 12
const MAX_MODEL_PREVIEW_IMAGE_BASE64_BYTES = 4 * 1024 * 1024
/** 非 PPTX 的“打开即返回”详情：没有 revision 快照以外的观察结果，也不需要回执。 */
export interface OpenedPreviewDetails {
  opened: true
  file: { name: string; kind: string; size: number; modifiedAt: string; revision: string }
  renderer: string
  fidelity: string
}
export type AgentPreviewToolResult = {
  content: Array<RuntimeTextBlock | RuntimeImageBlock>
  details: PreviewInspectionResult | OpenedPreviewDetails
}

export interface OpenFilePreviewContext extends PreviewInspectionContext {
  sessionId: string
  onRequest?: (event: Extract<ProferEvent, { type: 'preview_requested' }>) => Promise<AgentFilePreviewReport>
  onInspectRequest?: (request: AgentFilePreviewInspectRequest) => Promise<AgentFilePreviewInspectResult>
  /**
   * 只发事件、不等回执的可见预览（非 PPTX）。
   *
   * 为什么需要它：只有 silurus 的 PPTX 正式预览会回报 ready（`OfficePreview` 的
   * `format !== 'pptx'` guard），其它格式等回执只能等到 20s 超时。
   */
  onPreviewEvent?: (event: Extract<ProferEvent, { type: 'preview_requested' }>) => void
}

function isInside(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (!relation.startsWith('..') && !isAbsolute(relation))
}

async function resolveAuthorizedPreviewFile(filePath: string, context: OpenFilePreviewContext): Promise<{ filePath: string; basePaths: string[] }> {
  const raw = filePath.trim()
  if (!raw) throw new Error('filePath 必须是非空字符串')
  if (!context.agentCwd.trim()) throw new Error('当前会话没有可用的 Agent 工作目录')
  const target = await realpath(isAbsolute(raw) ? raw : resolve(context.agentCwd, raw))
  if (!(await stat(target)).isFile()) throw new Error('预览路径必须指向普通文件')
  const roots: string[] = []
  for (const candidate of [context.agentCwd, ...context.allowedRoots]) {
    if (!candidate?.trim()) continue
    try {
      const root = await realpath(candidate)
      if ((await stat(root)).isDirectory()) roots.push(root)
    } catch {
      // 无法解析的授权根不参与授权判断。
    }
  }
  const basePaths = [...new Set(roots)]
  if (!basePaths.some((root) => isInside(root, target))) throw new Error('文件不在当前 Agent 已授权的目录内')
  return { filePath: target, basePaths }
}

async function resolveAuthorizedPptx(filePath: string, context: OpenFilePreviewContext): Promise<{ filePath: string; basePaths: string[] }> {
  const capability = resolvePreviewCapability(filePath.trim())
  if (!capability.hostReadyReceipt) throw new Error('open_file_preview 的正式预览回执只支持 PPTX；其他文件请使用 inspect_preview。')
  return await resolveAuthorizedPreviewFile(filePath, context)
}

/** 请求主窗口复用现有人类预览，不创建 Preview.html、不打开浏览器、不返回截图。 */
export async function executeOpenFilePreviewTool(input: { filePath: string; readOnly?: boolean }, context: OpenFilePreviewContext): Promise<AgentPreviewToolResult> {
  if (!context.onRequest) throw new Error('当前会话未连接 Profer 正式文件预览入口，未执行预览请求。')
  const resolved = await resolveAuthorizedPptx(input.filePath, context)
  const data = await readFile(resolved.filePath)
  const metadata = await stat(resolved.filePath)
  const revision = `sha256:${createHash('sha256').update(data).digest('hex')}`
  const report = await context.onRequest({
    type: 'preview_requested',
    requestId: randomUUID(),
    sessionId: context.sessionId,
    filePath: resolved.filePath,
    revision,
    basePaths: resolved.basePaths,
    readOnly: input.readOnly !== false,
  })
  const message = `Profer 正式文件预览已就绪：${basename(resolved.filePath)}，${report.slideCount ?? 0} 页，revision ${revision}。`
  return {
    content: [{ type: 'text', text: message }],
    details: {
      file: { name: basename(resolved.filePath), kind: 'presentation', size: metadata.size, modifiedAt: metadata.mtime.toISOString(), revision },
      warnings: [`${message} 当前页：${report.currentSlide ?? 1}，缩放：${report.scale ?? 'unknown'}。`],
    },
  }
}

/**
 * 非 PPTX 的可见预览：把文件开给用户看，但**不等** viewer ready。
 *
 * 为什么要单独一条路径：只有 silurus 的 PPTX 会回报 ready（`OfficePreview` 里
 * `format !== 'pptx'` 就不上报），其它格式走 `onRequest` 只能等到 20s 超时。
 * 这里仍复用同一条 `preview_requested` 事件与同一个预览 Tab，不新建第二套渲染器。
 */
/** 流式 SHA-256：预览可能是大文件（日志/长文本），不能为算 revision 整体读进内存。 */
async function sha256Revision(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolveDone, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', () => resolveDone())
  })
  return `sha256:${hash.digest('hex')}`
}

export async function executeOpenFilePreviewImmediately(
  input: { filePath: string; readOnly?: boolean },
  context: OpenFilePreviewContext,
): Promise<AgentPreviewToolResult> {
  if (!context.onPreviewEvent) throw new Error('当前会话未连接 Profer 文件预览入口，未执行预览请求。')
  const capability = resolvePreviewCapability(input.filePath.trim())
  if (!capability.agentOpen) throw new Error(capability.reason ?? '该格式无法在 Profer 预览中打开。')
  const resolved = await resolveAuthorizedPreviewFile(input.filePath, context)
  const metadata = await stat(resolved.filePath)
  const revision = await sha256Revision(resolved.filePath)
  context.onPreviewEvent({
    type: 'preview_requested',
    requestId: randomUUID(),
    sessionId: context.sessionId,
    filePath: resolved.filePath,
    revision,
    basePaths: resolved.basePaths,
    readOnly: input.readOnly !== false,
  })
  const fidelity = capability.fidelity === 'degraded' ? '（降级预览：排版可能不完整）' : ''
  const message = `已在 Profer 预览中打开：${basename(resolved.filePath)}${fidelity}，revision ${revision}。`
  return {
    content: [{ type: 'text', text: message }],
    details: {
      file: { name: basename(resolved.filePath), kind: capability.kind, size: metadata.size, modifiedAt: metadata.mtime.toISOString(), revision },
      renderer: capability.human,
      fidelity: capability.fidelity,
      opened: true,
    },
  }
}

function modelSafeSummary(result: PreviewInspectionResult, includedImageCount?: number): Record<string, unknown> {  if ('error' in result) return { error: result.error }
  const allImages = result.visual?.images ?? []
  const visibleImages = includedImageCount === undefined ? allImages : allImages.slice(0, includedImageCount)
  return {
    file: result.file,
    changedSincePreviousRevision: result.changedSincePreviousRevision,
    content: result.content,
    visual: result.visual
      ? {
          scope: result.visual.scope,
          page: result.visual.page,
          images: visibleImages.map(({ filename, mediaType, page, data }) => ({ filename, mediaType, page, bytes: Math.floor(data.length * 0.75) })),
          ...(visibleImages.length < allImages.length && { totalImages: allImages.length }),
        }
      : undefined,
    warnings: result.warnings,
  }
}

/** Claude/Pi 都消费的 runtime-neutral inspection result 转换；图片直接交给 runtime image block。 */
export function formatAgentPreviewToolResult(result: PreviewInspectionResult): AgentPreviewToolResult {
  const images = 'error' in result ? [] : result.visual?.images ?? []
  const includedImages: typeof images = []
  let includedBase64Bytes = 0
  for (const image of images) {
    if (includedImages.length >= MAX_MODEL_PREVIEW_IMAGES) break
    if (includedBase64Bytes + image.data.length > MAX_MODEL_PREVIEW_IMAGE_BASE64_BYTES) break
    includedImages.push(image)
    includedBase64Bytes += image.data.length
  }

  const content: Array<RuntimeTextBlock | RuntimeImageBlock> = [{
    type: 'text',
    text: JSON.stringify(modelSafeSummary(result, includedImages.length), null, 2),
  }]
  for (const image of includedImages) {
    content.push({ type: 'image', data: image.data, mimeType: image.mediaType })
  }
  if (includedImages.length > 0) {
    // 观察图属于思考过程：模型自己看即可，不展示给用户；用户要看时用正文 Markdown 引用源文件。
    // 这条约束紧跟在图片后面，是模型最容易遵守的位置。
    content.push({
      type: 'text',
      text: '[Profer] 以上图片仅供你观察核验，属于思考过程，不会展示给用户。用户明确要求查看时，在回复正文用 Markdown 图片语法引用对应源文件路径。',
    })
  }
  if (includedImages.length < images.length) {
    content.push({
      type: 'text',
      text: `[Profer preview budget: 本次仅返回前 ${includedImages.length}/${images.length} 张图片以控制请求体大小；其余页面请用 scope=page 指定页码继续检查。]`,
    })
  }
  return { content, details: result }
}

export async function executeInspectFilePreviewTool(
  input: { filePath: string; scope?: 'overview' | 'page' | 'all'; page?: number },
  context: OpenFilePreviewContext,
): Promise<AgentPreviewToolResult> {
  if (!context.onInspectRequest) throw new Error('当前会话未连接 Profer 正式文件预览观察入口。')
  const resolved = await resolveAuthorizedPptx(input.filePath, context)
  const data = await readFile(resolved.filePath)
  const metadata = await stat(resolved.filePath)
  const revision = `sha256:${createHash('sha256').update(data).digest('hex')}`
  const scope = input.scope ?? 'overview'
  if (scope === 'page' && (!Number.isInteger(input.page) || (input.page ?? 0) < 1)) throw new Error('scope=page 时 page 必须是从 1 开始的正整数')
  const observed = await context.onInspectRequest({
    requestId: randomUUID(),
    sessionId: context.sessionId,
    filePath: resolved.filePath,
    revision,
    scope,
    page: input.page,
  })
  return formatAgentPreviewToolResult({
    file: { name: basename(resolved.filePath), kind: 'presentation', size: metadata.size, modifiedAt: metadata.mtime.toISOString(), revision },
    visual: {
      scope,
      page: scope === 'page' ? input.page : undefined,
      images: observed.images.map((image) => ({ ...image, filename: `${basename(resolved.filePath)}-slide-${image.page}.png` })),
    },
    warnings: observed.warnings,
  })
}

export async function executeAgentPreviewTool(input: InspectPreviewInput, context: PreviewInspectionContext): Promise<AgentPreviewToolResult> {
  if (resolvePreviewCapability(input.filePath.trim()).hostReadyReceipt) {
    return formatAgentPreviewToolResult({
      error: {
        code: 'unsupported_file_type',
        message: 'PPTX 请使用 open_file_preview 进入 Profer 正式文件预览；不要为 PPTX 创建浏览器页面或旁路截图。',
        retryable: false,
      },
    })
  }
  const result = await inspectPreview(input, context, { render: renderAuthorizedPreview })
  return formatAgentPreviewToolResult(result)
}

/** Claude runtime 的 in-process MCP 注册。Pi 复用 executeAgentPreviewTool 而不重复授权/渲染。 */
export async function injectAgentPreviewMcpServer(
  sdk: typeof import('@anthropic-ai/claude-agent-sdk'),
  mcpServers: Record<string, Record<string, unknown>>,
  context: OpenFilePreviewContext,
  disabledTools?: string[],
): Promise<void> {
  let z: typeof import('zod').z
  try { ({ z } = await import('zod')) } catch { z = require('zod').z }
  const server = sdk.createSdkMcpServer({
    name: 'agent-preview',
    version: '3.0.0',
    tools: [
      sdk.tool(
        'open_file_preview',
        'Open an authorized local PPTX in Profer’s official current-session file preview. The user and Agent continue working from the same visible preview context. Do not create Preview.html, open a browser, or capture a screenshot.',
        {
          filePath: z.string().min(1).max(4096),
          readOnly: z.boolean().optional(),
        },
        async (input) => executeOpenFilePreviewTool(input, context),
      ),
      sdk.tool(
        'inspect_file_preview',
        'Inspect one or more slides from the current user-visible Profer PPTX preview. This reads the same ready viewer and revision opened by open_file_preview; it never creates a hidden renderer or browser preview.',
        {
          filePath: z.string().min(1).max(4096),
          scope: z.enum(['overview', 'page', 'all']).optional(),
          page: z.number().int().positive().optional(),
        },
        async (input) => executeInspectFilePreviewTool(input, context),
      ),
      sdk.tool(
        AGENT_INSPECT_PREVIEW_TOOL_NAME,
        AGENT_INSPECT_PREVIEW_DESCRIPTION,
        {
          filePath: z.string().min(1).max(4096),
          mode: z.enum(['content', 'visual', 'both']).optional(),
          scope: z.enum(['overview', 'page', 'all']).optional(),
          page: z.number().int().positive().optional(),
          previousRevision: z.string().min(1).max(200).optional(),
        },
        async (input) => executeAgentPreviewTool(input, context),
      ),
    ].filter((tool) => !disabledTools?.includes(tool.name)),
  })
  mcpServers['agent-preview'] = server as unknown as Record<string, unknown>
}
