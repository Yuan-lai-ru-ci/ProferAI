import { resolvePreviewCapability } from '@profer/shared'
import { HOST_TOOL_NAMES, loadPiHostToolDefinitions, type HostToolName, type HostToolResult } from '@profer/agent-provider-pi/host-tools'
import type { CoreHostTools, CoreHostToolContext } from './host-tools'

export const CORE_HOST_MCP_SERVER_NAME = 'host'
export interface CoreHostProviderContext extends CoreHostToolContext {
  disabledTools?: readonly string[]
}

type ContentBlock = HostToolResult['content'][number]
function isContentBlock(value: unknown): value is ContentBlock {
  if (!value || typeof value !== 'object') return false
  if ('type' in value && value.type === 'text') return 'text' in value && typeof value.text === 'string'
  return 'type' in value && value.type === 'image' && 'data' in value && typeof value.data === 'string'
    && 'mimeType' in value && typeof value.mimeType === 'string'
}

/** 保留宿主返回的文字/图片块，避免把预览图片序列化进文本。 */
function result(value: unknown): HostToolResult {
  if (value && typeof value === 'object' && 'content' in value && Array.isArray(value.content) && value.content.every(isContentBlock)) {
    return { content: value.content, details: 'details' in value ? value.details : undefined,
      ...('isError' in value && value.isError === true ? { isError: true } : {}) }
  }
  return { content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }], details: value }
}

function disabled(context: CoreHostProviderContext, name: HostToolName): boolean {
  return context.disabledTools?.includes(name) === true || context.disabledTools?.includes(`mcp__${CORE_HOST_MCP_SERVER_NAME}__${name}`) === true
}

/**
 * 预览工具的纯函数门禁（导出以便单测锁定判决）。
 *
 * 判据全部来自 `@profer/shared` 的能力表：Core、Electron main、Renderer 同一份，
 * 不再各自硬编码 `.pptx`。返回 `undefined` 表示放行。
 */
export function previewToolGateError(name: HostToolName, filePath: string): string | undefined {
  const capability = resolvePreviewCapability(filePath)
  if (name === 'open_file_preview') {
    return capability.agentOpen ? undefined : (capability.reason ?? '该格式无法在 Profer 预览中打开')
  }
  if (name === 'inspect_file_preview') {
    return capability.hostReadyReceipt ? undefined : 'inspect_file_preview 只用于 PPTX 正式预览；其他文件请使用 inspect_preview'
  }
  if (name === 'inspect_preview') {
    if (capability.hostReadyReceipt) return 'PPTX 请先使用 open_file_preview，再使用 inspect_file_preview 检查正式预览'
    return capability.agentInspect === null ? (capability.reason ?? '该格式不支持 inspect_preview') : undefined
  }
  return undefined
}

async function execute(tools: CoreHostTools, context: CoreHostProviderContext, name: HostToolName, input: Record<string, unknown>, signal?: AbortSignal): Promise<HostToolResult> {
  const operationSignal = signal ? AbortSignal.any([context.signal, signal]) : context.signal
  operationSignal.throwIfAborted()
  if (disabled(context, name)) throw new Error('当前预设已禁用此宿主工具')
  const operationContext: CoreHostToolContext = { connectionId: context.connectionId, sessionId: context.sessionId, runId: context.runId, signal: operationSignal }
  if (name === 'clipboard_write_text') {
    if (typeof input.text !== 'string') throw new Error('剪贴板文本无效')
    return result(await tools.clipboardWrite(operationContext, input.text))
  }
  if (typeof input.filePath !== 'string' || !input.filePath.length || input.filePath.length > 4096) throw new Error('预览文件路径无效')
  const gateError = previewToolGateError(name, input.filePath)
  if (gateError) throw new Error(gateError)
  if (input.page !== undefined && (typeof input.page !== 'number' || !Number.isInteger(input.page) || input.page < 1)) throw new Error('预览页码无效')
  if (input.scope !== undefined && !['overview', 'page', 'all'].includes(String(input.scope))) throw new Error('预览范围无效')
  if (input.mode !== undefined && !['content', 'visual', 'both'].includes(String(input.mode))) throw new Error('预览模式无效')
  if (input.previousRevision !== undefined && (typeof input.previousRevision !== 'string' || !input.previousRevision.length || input.previousRevision.length > 200)) throw new Error('预览版本无效')
  // 只向既有宿主桥传内容；PPTX 仍使用正式 viewer。即使调用方传 false，也强制只读。
  const options = { readOnly: true, page: input.page as number | undefined,
    scope: input.scope as 'overview' | 'page' | 'all' | undefined,
    mode: input.mode as 'content' | 'visual' | 'both' | undefined,
    previousRevision: input.previousRevision as string | undefined }
  return result(await tools.preview(operationContext, { path: input.filePath, inspect: name !== 'open_file_preview', options }))
}

/** Pi 的 prepared.canUseTool 已由 adapter 包装执行，这里不重复审批。 */
export async function loadCorePiHostTools(tools: CoreHostTools, context: CoreHostProviderContext) {
  return loadPiHostToolDefinitions({
    disabledTools: HOST_TOOL_NAMES.filter(name => disabled(context, name)),
    execute: (name, input, signal) => execute(tools, context, name, input, signal),
  })
}
