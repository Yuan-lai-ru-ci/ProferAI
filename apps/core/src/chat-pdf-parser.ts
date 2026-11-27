import { extractPdfText, type PdfJsTextReader } from '../../../packages/core/src/pdf-text'

const MAX_PDF_BYTES = 10 * 1024 * 1024
const MAX_TEXT_CHARS = 500_000
let engine: Promise<PdfJsTextReader> | undefined

/** pdfjs 在 Node/Bun 下使用 fake worker；先注册 worker 模块，避免运行时按路径去找 pdf.worker.mjs。 */
function loadEngine(): Promise<PdfJsTextReader> {
  engine ??= (async () => {
    const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
    ;(globalThis as typeof globalThis & { pdfjsWorker?: unknown }).pdfjsWorker = worker
    return await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as PdfJsTextReader
  })().catch((error: unknown) => { engine = undefined; throw error })
  return engine
}

/**
 * Core 内置 PDF 文本提取：与桌面 PDF.js 兜底共用同一窄适配器。
 * 仅做文本层提取（不渲染、不执行 JS），因此 PDF 中的图片/扫描件仍不可读。
 */
export async function extractCorePdfText(bytes: Uint8Array): Promise<string> {
  if (bytes.length > MAX_PDF_BYTES || Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') throw new Error('PDF 附件格式无效或超长')
  return (await extractPdfText(await loadEngine(), bytes)).slice(0, MAX_TEXT_CHARS)
}