import { extname } from 'node:path'
import { parseRtf } from '../../../packages/core/src/rtf-text'

import { extractChatOfficeText } from './chat-office-text'

const OFFICE_MIME = /^(?:application\/(?:vnd\.openxmlformats-officedocument\.[\w.-]+|vnd\.oasis\.opendocument\.(?:text|spreadsheet|presentation)|vnd\.ms-(?:word|excel|powerpoint)\.[\w.-]+))$/i
const OFFICE_EXT = /^\.(?:docx|docm|dotx|dotm|pptx|pptm|potx|potm|ppsx|ppsm|xlsx|xlsm|xltx|xltm|odt|ods|odp)$/i
const RTF_MIME = new Set(['application/rtf', 'text/rtf'])
const MAX_TEXT_CHARS = 500_000

export function isCoreChatAttachmentType(mediaType: unknown): mediaType is string {
  return typeof mediaType === 'string' && (RTF_MIME.has(mediaType) || OFFICE_MIME.test(mediaType) || mediaType === 'application/pdf' || /^(image\/(png|jpeg|gif|webp)|text\/[\w.+-]+|application\/(json|xml))$/.test(mediaType))
}

/** Reads only through the owning conversation's validated attachment store. */
export function createCoreChatAttachmentParser(attachments: { readBase64(path: string): string }, parsePdf?: (bytes: Uint8Array) => Promise<string>) {
  return async (path: string): Promise<string> => {
    const bytes = Buffer.from(attachments.readBase64(path), 'base64')
    const ext = extname(path).toLowerCase()
    if (ext === '.pdf' || bytes.subarray(0, 5).toString('ascii') === '%PDF-') {
      if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('PDF 附件格式无效')
      if (!parsePdf) throw new Error('当前 Core 未配置 PDF 解析器')
      return (await parsePdf(bytes)).slice(0, MAX_TEXT_CHARS)
    }
    if (OFFICE_EXT.test(ext)) return extractChatOfficeText(bytes)
    const raw = bytes.toString('utf8')
    if (extname(path).toLowerCase() === '.rtf' || /^\s*\{\\rtf[0-9]/.test(raw)) {
      if (!/^\s*\{\\rtf[0-9]/.test(raw)) throw new Error('RTF 附件格式无效')
      const text = parseRtf(raw)
      if (!text.trim()) throw new Error('RTF 附件未提取到文本')
      return text.slice(0, MAX_TEXT_CHARS)
    }
    if (raw.includes('\0')) throw new Error('Core 不支持将该二进制附件解析为文本')
    return raw.slice(0, MAX_TEXT_CHARS)
  }
}
