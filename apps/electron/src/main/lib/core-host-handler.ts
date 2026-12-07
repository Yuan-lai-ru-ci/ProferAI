import { projectBrowserAgentResult } from './browser-agent-result'
import { dirname } from 'node:path'
import { writeClipboardText } from './clipboard-agent-tools'
import { executeAgentPreviewTool, executeInspectFilePreviewTool, executeOpenFilePreviewImmediately, executeOpenFilePreviewTool, type OpenFilePreviewContext } from './agent-preview-tools'
import { CoreHostContentStore, type CoreHostContent } from './core-host-content'
import type { CoreBrowserHostPort } from './core-browser-host'
import { resolvePreviewCapability } from '@profer/shared'

interface HostIdentity { coreId: string; sessionId: string; runId: string; requestId: string }
export interface CoreHostIncomingRequest extends HostIdentity { operation: string; payload: unknown }
export type CoreHostOutgoingResponse = HostIdentity & ({ ok: true; value: unknown } | { ok: false; error: string })
export interface CoreHostHandlerPorts {
  coreId: string
  contentStore: CoreHostContentStore
  /** 校验请求来自当前已连接 Core，且会话/运行投影仍绑定此连接。 */
  isBoundRun(sessionId: string, runId: string): boolean
  /** 使用已有正式预览 request/inspect 事件回执，不创建第二套渲染器。 */
  previewContext(sessionId: string): Pick<OpenFilePreviewContext, 'onRequest' | 'onInspectRequest' | 'onPreviewEvent'>
  /** Core 浏览器工具在桌面内置浏览器中的执行端。 */
  browser?: CoreBrowserHostPort
  /** Core 桌面操作工具在主进程驱动中的执行端。 */
  computer?: CoreComputerHostPort
}

/** Core 侧桌面操作：主进程持有驱动，Core 只转发已审批的调用。 */
export interface CoreComputerHostPort {
  invoke(sessionId: string, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

/** 桌面浏览器可等待页面稳定或最长 30s 的 Web 条件，宿主回执硬顶需覆盖工具自身超时。 */
const BROWSER_HOST_DEADLINE_MS = 120_000
/** 桌面操作的动作批次可跑到 60s 以上，硬顶与 Core 侧桥接保持一致。 */
const COMPUTER_HOST_DEADLINE_MS = 180_000

/** Core 已审批的宿主 RPC 执行端；响应由父连接通过同一认证 socket 发回。 */
export class CoreHostHandler {
  private readonly seen = new Set<string>()
  private readonly activeComputerRequests = new Map<string, { sessionId: string; runId: string; controller: AbortController }>()
  constructor(private readonly ports: CoreHostHandlerPorts) {}

  private cancelComputerRequest(request: CoreHostIncomingRequest): CoreHostOutgoingResponse {
    const targetRequestId = (request.payload as Record<string, unknown> | null)?.targetRequestId
    const target = typeof targetRequestId === 'string' ? this.activeComputerRequests.get(targetRequestId) : undefined
    if (target && target.sessionId === request.sessionId && target.runId === request.runId) target.controller.abort()
    return { coreId: request.coreId, sessionId: request.sessionId, runId: request.runId, requestId: request.requestId, ok: true, value: { cancelled: !!target } }
  }

  cancelAllComputerRequests(): void {
    for (const target of this.activeComputerRequests.values()) target.controller.abort()
  }

  async handle(request: CoreHostIncomingRequest): Promise<CoreHostOutgoingResponse> {
    const identity: HostIdentity = { coreId: request.coreId, sessionId: request.sessionId, runId: request.runId, requestId: request.requestId }
    try {
      const isComputerCancellation = request.operation === 'computer.cancel'
      const assertBound = (): void => {
        if (request.coreId !== this.ports.coreId || !request.requestId || !request.sessionId || !request.runId
          || !this.ports.isBoundRun(request.sessionId, request.runId)) throw new Error('宿主请求与当前 Core 连接或运行不匹配')
      }
      const assertCancellationBound = (): void => {
        const targetRequestId = (request.payload as Record<string, unknown> | null)?.targetRequestId
        const target = typeof targetRequestId === 'string' ? this.activeComputerRequests.get(targetRequestId) : undefined
        if (request.coreId !== this.ports.coreId || !request.requestId || !request.sessionId || !request.runId
          || !target || target.sessionId !== request.sessionId || target.runId !== request.runId) throw new Error('宿主取消请求与当前桌面调用不匹配')
      }
      if (isComputerCancellation) assertCancellationBound()
      else assertBound()
      if (this.seen.has(request.requestId)) throw new Error('宿主请求已执行或正在执行')
      // 有界防重放账本；达到上限后要求新连接，避免淘汰旧 ID 后再次执行副作用。
      if (this.seen.size >= 10_000) throw new Error('宿主连接请求额度已满，请重新连接')
      this.seen.add(request.requestId)
      if (!request.payload || typeof request.payload !== 'object') throw new Error('宿主请求内容无效')
      const payload = request.payload as Record<string, unknown>
      if (request.operation === 'clipboard.write') {
        if (typeof payload.text !== 'string' || Buffer.byteLength(payload.text) > 1024 * 1024) throw new Error('剪贴板文本无效或过大')
        assertBound()
        return { ...identity, ok: true, value: writeClipboardText(payload.text) }
      }
      if (request.operation === 'browser.invoke' || request.operation === 'browser.preview') {
        if (!this.ports.browser) throw new Error('桌面内置浏览器宿主未连接')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), BROWSER_HOST_DEADLINE_MS)
        try {
          if (request.operation === 'browser.preview') {
            const staged = await this.ports.contentStore.stage(request.coreId, request.sessionId, payload.content as CoreHostContent)
            assertBound()
            const tabId = typeof payload.tabId === 'string' && payload.tabId.length > 0 && payload.tabId.length <= 200 ? payload.tabId : undefined
            const value = await this.ports.browser.preview(request.sessionId, staged.filePath, tabId, controller.signal)
            assertBound()
            return { ...identity, ok: true, value: projectBrowserAgentResult(value) }
          }
          if (typeof payload.tool !== 'string' || !payload.tool || payload.tool.length > 200) throw new Error('浏览器工具名无效')
          if (!payload.input || typeof payload.input !== 'object' || Array.isArray(payload.input)) throw new Error('浏览器工具参数无效')
          assertBound()
          const value = await this.ports.browser.invoke(request.sessionId, payload.tool, payload.input as Record<string, unknown>, controller.signal)
          assertBound()
          return { ...identity, ok: true, value: projectBrowserAgentResult(value) }
        } finally {
          clearTimeout(timer)
        }
      }
      if (request.operation === 'computer.cancel') {
        return this.cancelComputerRequest(request)
      }
      if (request.operation === 'computer.invoke') {
        if (!this.ports.computer) throw new Error('桌面操作宿主未连接')
        if (typeof payload.tool !== 'string' || !payload.tool || payload.tool.length > 200) throw new Error('桌面操作工具名无效')
        if (!payload.input || typeof payload.input !== 'object' || Array.isArray(payload.input)) throw new Error('桌面操作参数无效')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), COMPUTER_HOST_DEADLINE_MS)
        this.activeComputerRequests.set(request.requestId, { sessionId: request.sessionId, runId: request.runId, controller })
        try {
          const value = await this.ports.computer.invoke(request.sessionId, payload.tool, payload.input as Record<string, unknown>, controller.signal)
          assertBound()
          return { ...identity, ok: true, value }
        } finally {
          clearTimeout(timer)
          this.activeComputerRequests.delete(request.requestId)
        }
      }
      if (request.operation !== 'preview.open' && request.operation !== 'preview.inspect') throw new Error('不支持的宿主操作')
      const staged = await this.ports.contentStore.stage(request.coreId, request.sessionId, payload.content as CoreHostContent)
      assertBound()
      const raw = payload.options && typeof payload.options === 'object' ? payload.options as Record<string, unknown> : {}
      const options = {
        page: typeof raw.page === 'number' && Number.isInteger(raw.page) && raw.page >= 1 ? raw.page : undefined,
        scope: raw.scope === 'page' || raw.scope === 'all' || raw.scope === 'overview' ? raw.scope : undefined,
        previousRevision: typeof raw.previousRevision === 'string' && raw.previousRevision.length <= 200 ? raw.previousRevision : undefined,
        mode: raw.mode === 'content' || raw.mode === 'visual' || raw.mode === 'both' ? raw.mode : undefined,
      } satisfies { page?: number; scope?: 'page' | 'all' | 'overview'; mode?: 'content' | 'visual' | 'both'; previousRevision?: string }
      const context: OpenFilePreviewContext = { ...this.ports.previewContext(request.sessionId), sessionId: request.sessionId,
        agentCwd: dirname(staged.filePath), allowedRoots: [dirname(staged.filePath)] }
      // 分流依据来自能力表：只有需要 viewer ready 回执的格式（当前只有 PPTX）才走回执路径；
      // 其它格式“打开即返回”，否则会稳定等到 20s 超时（渲染层只对 pptx 上报 ready）。
      const capability = resolvePreviewCapability(staged.filePath)
      const value = request.operation === 'preview.open'
        ? (capability.hostReadyReceipt
            ? await executeOpenFilePreviewTool({ filePath: staged.filePath, readOnly: true }, context)
            : await executeOpenFilePreviewImmediately({ filePath: staged.filePath, readOnly: true }, context))
        : capability.hostReadyReceipt
          ? await executeInspectFilePreviewTool({ filePath: staged.filePath, page: options.page, scope: options.scope }, context)
          : await executeAgentPreviewTool({ filePath: staged.filePath, ...options }, context)
      assertBound()
      return { ...identity, ok: true, value }
    } catch (error) {
      return { ...identity, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
