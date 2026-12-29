import type { RunInputBlock } from '@profer/agent-host'
import { MAX_CONTEXT_IMAGES, MAX_CONTEXT_IMAGE_BASE64_BYTES } from '@profer/agent-provider-pi/pi/message-adapter'
import { createSessionStorePaths, sessionBlobPaths, readBlobSync, writeBlobSync } from '@profer/session-store'

// ACP 只接收内联图片，不下载引用。先限制编码总量，再解码；复用 Pi 单次请求的图片预算。
export function validateImages(blocks: readonly RunInputBlock[]) {
  let count = 0, size = 0
  for (const block of blocks) {
    if (block.type === 'text') continue
    size += block.data.length
    if (++count > MAX_CONTEXT_IMAGES || size > MAX_CONTEXT_IMAGE_BASE64_BYTES) throw new Error('图片数量或总大小超限')
    if (!block.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(block.data)) throw new Error('图片编码不合法')
    const bytes = Buffer.from(block.data, 'base64')
    if (bytes.toString('base64') !== block.data) throw new Error('图片编码不完整')
    const signature = bytes.toString('hex', 0, 8)
    const mime = signature === '89504e470d0a1a0a' && bytes.length >= 45 && bytes.toString('ascii', 12, 16) === 'IHDR'
      && bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND' ? 'image/png'
      : signature.startsWith('ffd8ff') && bytes.length > 12 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9 ? 'image/jpeg'
      : /^47494638(37|39)61/.test(signature) && bytes.length > 13 && bytes.at(-1) === 0x3b ? 'image/gif'
      : signature.startsWith('52494646') && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length ? 'image/webp' : undefined
    if (!mime || mime !== block.mimeType) throw new Error('图片格式不支持或内容与 MIME 不符')
  }
}

export function sessionImages(configDir: string, sessionId: string) {
  const paths = sessionBlobPaths(createSessionStorePaths(configDir), sessionId)
  return {
    save(data: string) { return writeBlobSync(paths, data).hash },
    load(hash: string) {
      const value = readBlobSync(paths, hash)
      if (!value) throw new Error('历史图片丢失或损坏')
      return value
    },
  }
}
