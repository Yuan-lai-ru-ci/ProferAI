/** Narrow PDF.js surface shared by Core and Electron's existing PDF.js text fallback. */
export interface PdfJsTextReader {
  getDocument(input: { data: Uint8Array; disableFontFace: true; isEvalSupported: false; useWorkerFetch: false; disableAutoFetch: true; disableStream: true; disableRange: true; stopAtErrors: true }): {
    promise: Promise<{ numPages: number; getPage(page: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }> }>
    destroy(): Promise<void>
  }
}
export async function extractPdfText(pdfjs: PdfJsTextReader, bytes: Uint8Array): Promise<string> {
  const task = pdfjs.getDocument({ data: Uint8Array.from(bytes), disableFontFace: true, isEvalSupported: false, useWorkerFetch: false, disableAutoFetch: true, disableStream: true, disableRange: true, stopAtErrors: true })
  try {
    const pdf = await task.promise
    if (pdf.numPages > 200) throw new Error('PDF 附件超过可解析页数（200 页）')
    let text = ''
    for (let page = 1; page <= pdf.numPages && text.length < 500_000; page++) {
      for (const item of (await (await pdf.getPage(page)).getTextContent()).items) {
        if (!item || typeof item !== 'object' || !('str' in item) || typeof item.str !== 'string') continue
        text += item.str.slice(0, 500_000 - text.length)
        if (text.length >= 500_000) break
        text += 'hasEOL' in item && item.hasEOL === true ? '\n' : ' '
      }
      if (text.length < 500_000) text += '\n'
    }
    if (!text.trim()) throw new Error('PDF 附件没有可提取的文本（不含 OCR）')
    return text.trim()
  } finally { await task.destroy() }
}
