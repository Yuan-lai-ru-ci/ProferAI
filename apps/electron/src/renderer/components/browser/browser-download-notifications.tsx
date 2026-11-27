import { toast } from 'sonner'
import type { BrowserLinkSaveResult } from '@profer/shared'

const descriptions: Record<Extract<BrowserLinkSaveResult, { status: 'failed' }>['reason'], string> = {
  policy: '该链接不符合受管浏览器的下载安全策略。',
  request: '未能取得文件。链接可能已失效、需要重新登录或发生重定向。',
  save: '未能写入所选位置，请检查权限或磁盘空间。',
  'too-large': '文件超过 256 MB 的下载上限。',
  timeout: '下载超时，请重试。',
}

/** Subscribe at the main-shell level so a save can complete after a panel unmounts. */
export function installBrowserDownloadNotifications(): (() => void) | undefined {
  return window.electronAPI?.onAgentBrowserDownloadStatus?.((event) => {
    const id = `browser-download-${event.id}`
    switch (event.status) {
      case 'blocked':
        toast.warning('已阻止网页直接下载', { id, description: '后台或 Agent 操作的页面不允许直接下载；非普通网页链接也无法直接下载。' })
        break
      case 'started':
        toast.loading('正在下载文件…', { id })
        break
      case 'saved': {
        // Keep the filesystem path as inert text; make bidi/control characters visible instead of interpreting them.
        const path = event.path.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
        toast.success('下载完成', { id, duration: 12_000, description: <span className="break-all">已保存到：<bdi dir="ltr">{path}</bdi></span> })
        break
      }
      case 'cancelled':
        toast('已取消下载', { id })
        break
      case 'failed':
        toast.error('下载失败', { id, description: descriptions[event.reason] })
        break
    }
  })
}
