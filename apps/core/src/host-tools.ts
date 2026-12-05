import { basename } from 'node:path'
import { createHash } from 'node:crypto'
import type { CoreDesktopHostBridge } from './host-bridge'

export const MAX_HOST_PREVIEW_BYTES = 16 * 1024 * 1024
export interface CoreHostToolContext {
  connectionId: string
  sessionId: string
  runId: string
  signal: AbortSignal
}
export interface CoreHostFilePort {
  /** 必须使用所属 Core 的授权文件读取器，含路径/符号链接边界和大小限制；不可直接信任工具传入路径。 */
  readAuthorizedFile(path: string, maxBytes: number, signal: AbortSignal): Promise<{ name: string; bytes: Uint8Array }>
}
export interface HostPreviewContent { name: string; base64: string; sha256: string; byteLength: number }

/** 内容身份由 Core 计算；桌面只接收受限文件名与校验和，不解析 Core 绝对路径。 */
export function buildHostPreviewContent(name: string, bytes: Uint8Array): HostPreviewContent {
  const base = basename(name)
  if (!base || base === '.' || base === '..' || /[\\/\x00-\x1f]/.test(base)) throw new Error('预览文件名无效')
  if (bytes.byteLength > MAX_HOST_PREVIEW_BYTES) throw new Error('预览内容超过桌面传输大小限制')
  return { name: base, base64: Buffer.from(bytes).toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.byteLength }
}

/** 工具端口只传内容，不把 Core 绝对路径交给桌面当本机文件打开。 */
export class CoreHostTools {
  constructor(private readonly bridge: CoreDesktopHostBridge, private readonly files: CoreHostFilePort) {}

  async preview(context: CoreHostToolContext, input: { path: string; inspect?: boolean; options?: { page?: number; scope?: 'overview' | 'page' | 'all'; mode?: 'content' | 'visual' | 'both' } }): Promise<unknown> {
    if (context.signal.aborted) throw new Error('预览请求已取消')
    if (!this.bridge.isConnected(context.connectionId)) throw new Error('桌面宿主未连接')
    if (input.options?.page !== undefined && (!Number.isInteger(input.options.page) || input.options.page < 1)) throw new Error('预览页码无效')
    const file = await this.files.readAuthorizedFile(input.path, MAX_HOST_PREVIEW_BYTES, context.signal)
    const content = buildHostPreviewContent(file.name, file.bytes)
    return this.bridge.request({ ...context, operation: input.inspect ? 'preview.inspect' : 'preview.open',
      payload: { content, options: input.options ?? {} } })
  }

  /** Browser* 工具整体转交桌面内置浏览器；输入仍来自同一套受控 schema。 */
  async browser(context: CoreHostToolContext, tool: string, input: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (context.signal.aborted) throw new Error('浏览器请求已取消')
    if (!this.bridge.isConnected(context.connectionId)) throw new Error('桌面宿主未连接')
    if (typeof tool !== 'string' || !tool || tool.length > 200) throw new Error('浏览器工具名无效')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('浏览器工具参数无效')
    return this.bridge.request({ ...context, operation: 'browser.invoke', payload: { tool, input }, timeoutMs })
  }

  /** 桌面操作工具整体转交桌面宿主；Core 只做权限判定与转发，不持有驱动。 */
  async computer(context: CoreHostToolContext, tool: string, input: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (context.signal.aborted) throw new Error('桌面操作请求已取消')
    if (!this.bridge.isConnected(context.connectionId)) throw new Error('桌面宿主未连接')
    if (typeof tool !== 'string' || !tool || tool.length > 200) throw new Error('桌面操作工具名无效')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('桌面操作参数无效')
    return this.bridge.request({ ...context, operation: 'computer.invoke', payload: { tool, input }, timeoutMs })
  }

  /** 本地预览文件先由 Core 授权读取，再由桌面内置浏览器打开。 */
  async browserPreview(context: CoreHostToolContext, content: HostPreviewContent, tabId?: string): Promise<unknown> {
    if (context.signal.aborted) throw new Error('浏览器预览已取消')
    if (!this.bridge.isConnected(context.connectionId)) throw new Error('桌面宿主未连接')
    return this.bridge.request({ ...context, operation: 'browser.preview', payload: { content, tabId }, timeoutMs: 60_000 })
  }

  async clipboardWrite(context: CoreHostToolContext, text: string): Promise<unknown> {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('剪贴板文本无效或超过 1 MiB')
    return this.bridge.request({ ...context, operation: 'clipboard.write', payload: { text } })
  }
}
