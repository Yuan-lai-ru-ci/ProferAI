/**
 * 聊天窗口图片复制到剪贴板。
 *
 * 两条路径，由调用方按「图片有没有落盘」选择：
 * - `copyAttachmentImage`：已落盘附件（消息附件 / Agent 工具产出图）→ 主进程 IPC，
 *   `clipboard.writeImage` 不依赖渲染层焦点与剪贴板权限，最稳；
 * - `copyPreviewUrlImage`：只有预览 URL（待发送附件的 blob:/data: URL、markdown 内嵌图的
 *   profer-file:// URL）→ renderer fetch + `ClipboardItem`。`profer-file` 协议注册时带
 *   `supportFetchAPI`，可被 fetch；调用点均在用户手势中，窗口聚焦，可用。
 *
 * Chromium 的 `ClipboardItem` 只接受 `image/png`，其他类型（jpeg/webp/gif…）在
 * `navigator.clipboard.write` 时抛 `NotAllowedError: Type image/xxx not supported on write`，
 * 因此预览 URL 路径先统一解码再编码为 PNG 写入。
 */

/** 复制已落盘的附件图片（localPath 需通过主进程附件安全校验，否则抛错） */
export async function copyAttachmentImage(localPath: string): Promise<void> {
  const ok = await window.electronAPI.copyImage(localPath)
  if (!ok) throw new Error('图片数据为空或格式不受支持')
}

/** 把任意浏览器可解码的图片 blob 转成 PNG：剪贴板写入只支持 image/png */
async function convertImageToPng(blob: Blob): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(blob)
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法创建画布上下文')
      context.drawImage(bitmap, 0, 0)
      return await canvas.convertToBlob({ type: 'image/png' })
    } finally {
      bitmap.close()
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`图片转换为 PNG 失败（${blob.type || '未知类型'}）：${reason}`)
  }
}

/** 复制预览 URL 图片（blob: / data: / profer-file: 等可 fetch 的地址） */
export async function copyPreviewUrlImage(src: string): Promise<void> {
  const response = await fetch(src)
  if (!response.ok) throw new Error(`读取图片失败: HTTP ${response.status}`)
  const blob = await response.blob()
  if (!blob.type.startsWith('image/')) throw new Error(`不是图片类型: ${blob.type || '未知'}`)
  const pngBlob = blob.type === 'image/png' ? blob : await convertImageToPng(blob)
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
}

export interface CopyChatImageOptions {
  /** 附件本地路径（已落盘），优先走主进程 */
  localPath?: string
  /** 预览 URL（未落盘时的回退） */
  src?: string
}

/** 统一入口：优先 localPath，回退预览 URL，两者皆无则抛错 */
export async function copyChatImage(options: CopyChatImageOptions): Promise<void> {
  if (options.localPath) {
    await copyAttachmentImage(options.localPath)
    return
  }
  if (options.src) {
    await copyPreviewUrlImage(options.src)
    return
  }
  throw new Error('没有可复制的图片数据')
}
