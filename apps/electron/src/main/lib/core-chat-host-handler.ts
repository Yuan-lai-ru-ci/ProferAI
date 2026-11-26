import type { BrowserWindow, MessageBoxOptions } from 'electron'
import { dirname } from 'node:path'
import type { DetachedPreviewWindowInput } from '@profer/shared'
import type { CoreHostContentStore, CoreHostContent } from './core-host-content'
import type { CoreHostIncomingRequest, CoreHostOutgoingResponse } from './core-client'

/** One handler per committed connection. User confirmation is local, not returned as generic permission. */
export function createCoreChatHostHandler(ports: {
  contentStore: Pick<CoreHostContentStore, 'stage'>
  desktop?: {
    confirm(win: BrowserWindow, options: MessageBoxOptions, signal: AbortSignal): Promise<boolean>
    copy(text: string): void | Promise<void>
    preview(input: DetachedPreviewWindowInput, win: BrowserWindow): string | null | Promise<string | null>
  }
  /** Aborts on disconnect, target switch, window close, or run finish. */
  signal?(request: CoreHostIncomingRequest): AbortSignal | undefined
  isBound(request: CoreHostIncomingRequest): boolean
  getWindow(request: CoreHostIncomingRequest): BrowserWindow | undefined
}) {
  const used = new Set<string>()
  return async (request: CoreHostIncomingRequest): Promise<CoreHostOutgoingResponse> => {
    const { coreId, sessionId, runId, requestId, operation } = request
    const identity = { coreId, sessionId, runId, requestId }
    const controller = new AbortController()
    const binding = ports.signal?.(request)
    const timeout = setTimeout(() => controller.abort(), 25_000)
    const cancel = () => controller.abort()
    if (binding?.aborted) cancel()
    binding?.addEventListener('abort', cancel, { once: true })
    try {
      const win = ports.getWindow(request)
      const assert = () => { controller.signal.throwIfAborted(); if (!win || win.isDestroyed() || ports.getWindow(request) !== win || !ports.isBound(request)) throw new Error('当前 Chat 窗口或运行已失效') }
      if (!win) throw new Error('当前 Chat 运行没有绑定桌面窗口')
      assert()
      if (!requestId || used.size >= 1024 || used.has(requestId)) throw new Error('桌面操作已处理或连接操作额度已满')
      used.add(requestId)
      if (!request.payload || typeof request.payload !== 'object') throw new Error('桌面操作内容无效')
      const payload = request.payload as { content?: CoreHostContent; text?: unknown }
      const copy = operation === 'chat.clipboard.write'
      if (copy && (typeof payload.text !== 'string' || !payload.text || Buffer.byteLength(payload.text) > 64 * 1024)) throw new Error('剪贴板内容无效')
      if (!copy && (operation !== 'chat.preview.open' || !payload.content || !/\.(?:pdf|docx|pptx|xlsx|png|jpe?g|gif|webp|md|txt)$/i.test(payload.content.name))) throw new Error('桌面预览内容无效')
      const desktop = ports.desktop ?? {
        async confirm(window: BrowserWindow, options: MessageBoxOptions, signal: AbortSignal) {
          const { dialog } = await import('electron')
          return (await dialog.showMessageBox(window, { ...options, signal })).response === 1
        },
        async copy(text: string) { const { clipboard } = await import('electron'); assert(); clipboard.writeText(text) },
        async preview(input: DetachedPreviewWindowInput, window: BrowserWindow) {
          const { openDetachedPreviewWindow } = await import('./detached-preview-window')
          assert()
          return openDetachedPreviewWindow(input, window)
        },
      }
      const confirmed = await desktop.confirm(win, {
        type: 'question', title: '确认 Chat 桌面操作', buttons: ['取消', '允许一次'], defaultId: 0, cancelId: 0,
        message: copy ? '允许此 Chat 运行替换剪贴板中的文本？' : '允许此 Chat 运行打开只读附件预览？',
        detail: copy ? String(payload.text).slice(0, 300) : payload.content!.name,
      }, controller.signal)
      assert()
      if (!confirmed) throw new Error('用户未批准此桌面操作')
      if (copy) await desktop.copy(payload.text as string)
      else {
        const staged = await ports.contentStore.stage(coreId, `chat:${sessionId}`, payload.content!)
        assert()
        const folder = dirname(staged.filePath)
        const id = await desktop.preview({ sessionId: `chat:${sessionId}`, filePath: staged.filePath, dirPath: folder, basePaths: [folder], readOnly: true, previewOnly: true }, win)
        if (!id) throw new Error('未能打开 Chat 附件预览')
      }
      return { ...identity, ok: true, value: { completed: true } }
    } catch (error) { return { ...identity, ok: false, error: error instanceof Error ? error.message : 'Chat 桌面操作失败' } }
    finally { clearTimeout(timeout); binding?.removeEventListener('abort', cancel) }
  }
}
