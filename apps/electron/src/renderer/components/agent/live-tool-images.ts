import type { SDKMessage, SDKToolResultBlock, SDKUserMessage } from '@profer/shared'
import { isUserInputMessage } from '@profer/session-core'

export type LiveToolImage = { id: string; src: string }

const signatures = new Map([
  ['image/png', 'iVBORw0KGgo'], ['image/jpeg', '/9j/'], ['image/gif', 'R0lGOD'], ['image/webp', 'UklGR'],
])

/** 只接受 Pi 或 Claude 返回的内嵌位图；不把命令输出、交付附件或 URL 当成阅图。 */
function imageSource(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return
  const block = value as Record<string, unknown>
  if (block.type !== 'image') return
  const source = block.source as Record<string, unknown> | undefined
  if (source && source.type !== 'base64') return
  const mime = source ? source.media_type : block.mimeType
  const data = source ? source.data : block.data
  if (typeof mime !== 'string' || typeof data !== 'string') return
  const type = mime.toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
  const prefix = signatures.get(type)
  if (!prefix || !data.startsWith(prefix)) return
  return `data:${type};base64,${data}`
}

// 文本流每帧都会更新消息数组，但已完成的工具结果不变。按块复用，随消息一起回收。
const resultImages = new WeakMap<SDKToolResultBlock, LiveToolImage[]>()
function imagesInResult(result: SDKToolResultBlock): LiveToolImage[] {
  const cached = resultImages.get(result)
  if (cached) return cached
  const images: LiveToolImage[] = []
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      const src = imageSource(part)
      if (src) images.push({ id: `${result.tool_use_id}:${images.length}`, src })
    }
  }
  resultImages.set(result, images)
  return images
}

export function collectLiveToolImages(messages: readonly SDKMessage[], startedAt?: number): LiveToolImage[] {
  const images = new Map<string, LiveToolImage>()
  const retired = new Set<string>()
  for (const message of messages) {
    if (message.type !== 'user') continue
    const user = message as SDKUserMessage & { _createdAt?: number }
    if (user.isReplay || user.parent_tool_use_id) continue
    if (startedAt != null && user._createdAt != null && user._createdAt < startedAt) continue
    // 缺失运行起点时才按用户输入切轮，避免本轮的队列追加清掉已看过的图片。
    if (startedAt == null && isUserInputMessage(user)) {
      for (const id of images.keys()) retired.add(id)
      images.clear()
      continue
    }
    const content = user.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type !== 'tool_result' || !block.tool_use_id) continue
      for (const image of imagesInResult(block as SDKToolResultBlock)) {
        if (!retired.has(image.id)) images.set(image.id, image)
      }
    }
  }
  return [...images.values()]
}
