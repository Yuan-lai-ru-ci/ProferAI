/**
 * 文档解析服务
 *
 * 负责从各类办公文档中提取纯文本内容。
 * 支持的格式：
 * - PDF：使用 pdf-parse 提取文本，必要时用 pdfjs-dist 兜底
 * - DOC/WPS：使用 word-extractor 提取文本（旧版 Word/WPS Writer）
 * - DOCX/XLSX/PPTX/ODP/ODS/ODT 及宏/模板变体：使用 mammoth/officeparser 提取文本
 * - RTF：使用内置的 brace 感知解析器提取文本
 * - TXT/MD/CSV/JSON/XML/HTML/JS/TS/PY 等：直接 UTF-8 读取
 */

import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { extractPdfText, type PdfJsTextReader } from '../../../../../packages/core/src/pdf-text'
import { parseRtf } from '../../../../../packages/core/src/rtf-text'
import { resolveAttachmentPath } from './config-paths'

// ===== 文件类型分类 =====

/** officeparser 支持的格式 */
const OFFICE_EXTENSIONS = new Set([
  '.docx', '.xlsx', '.pptx',
  '.odt', '.odp', '.ods',
  '.docm', '.dotx', '.dotm',
  '.xlsm', '.xltx', '.xltm',
  '.pptm', '.potx', '.potm', '.ppsx', '.ppsm',
])

/** 旧版 Word/WPS Writer 格式 */
const LEGACY_WORD_EXTENSIONS = new Set([
  '.doc', '.dot', '.wps', '.wpt',
])

/** WPS 原生表格/演示格式：尽量交给 Office 解析器尝试 */
const WPS_OFFICE_EXTENSIONS = new Set([
  '.et', '.ett', '.dps', '.dpt',
])

/** RTF 文档 */
const RICH_TEXT_EXTENSIONS = new Set([
  '.rtf',
])

/** 纯文本格式（直接 UTF-8 读取） */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.xml', '.html',
  '.js', '.ts', '.py', '.yaml', '.yml', '.toml',
  '.log', '.ini', '.cfg', '.conf', '.sh', '.bat',
  '.css', '.scss', '.less', '.sql', '.graphql',
  '.env', '.gitignore', '.dockerfile',
])

/** 所有支持文档解析的扩展名（不含图片） */
const SUPPORTED_DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  ...OFFICE_EXTENSIONS,
  ...LEGACY_WORD_EXTENSIONS,
  ...WPS_OFFICE_EXTENSIONS,
  ...RICH_TEXT_EXTENSIONS,
  ...TEXT_EXTENSIONS,
])

/**
 * 判断文件扩展名是否支持文本提取
 *
 * @param ext 文件扩展名（含点号，如 '.pdf'）
 */
export function isSupportedDocumentExtension(ext: string): boolean {
  return SUPPORTED_DOCUMENT_EXTENSIONS.has(ext.toLowerCase())
}

/**
 * 根据 MIME 类型判断是否为可解析文档（非图片附件）
 *
 * 排除图片类型，其余尝试按扩展名判断。
 */
export function isDocumentAttachment(mediaType: string): boolean {
  return !mediaType.startsWith('image/')
}

/**
 * 从文件中提取纯文本内容
 *
 * 根据文件扩展名选择合适的解析器：
 * - .pdf → pdf-parse，必要时 pdfjs-dist
 * - .doc/.dot/.wps/.wpt → word-extractor
 * - .docx/.xlsx/.pptx/.odt/.odp/.ods 等 → mammoth/officeparser
 * - .txt/.md/... → 直接 UTF-8 读取
 *
 * @param filePath 文件的完整路径
 * @returns 提取的纯文本内容
 * @throws 不支持的格式或解析失败时抛出错误
 */
export async function extractTextFromFile(filePath: string): Promise<string> {
  const ext = extname(filePath).toLowerCase()

  // PDF 文件
  if (ext === '.pdf') {
    return extractPdf(filePath)
  }

  // 旧版 Word/WPS Writer 文件
  if (LEGACY_WORD_EXTENSIONS.has(ext)) {
    return extractLegacyWord(filePath)
  }

  // Office 和 OpenDocument 格式
  if (OFFICE_EXTENSIONS.has(ext)) {
    return extractOffice(filePath)
  }

  // WPS 原生表格/演示格式
  if (WPS_OFFICE_EXTENSIONS.has(ext)) {
    return extractWpsOffice(filePath)
  }

  // 富文本格式（RTF 不是 OOXML，单独解析）
  if (RICH_TEXT_EXTENSIONS.has(ext)) {
    return extractRichText(filePath)
  }

  // 纯文本格式
  if (TEXT_EXTENSIONS.has(ext)) {
    return readFileSync(filePath, 'utf-8')
  }

  // 未知格式：尝试当作文本读取
  console.warn(`[文档解析] 未知格式 ${ext}，尝试作为文本读取: ${filePath}`)
  return readFileSync(filePath, 'utf-8')
}

/**
 * 提取 PDF 文本
 */
async function extractPdf(filePath: string): Promise<string> {
  const buffer = readFileSync(filePath)

  try {
    const pdfParse = (await import('pdf-parse')).default
    const result = await pdfParse(buffer)
    const text = result.text.trim()
    if (text.length > 0) {
      console.log(`[文档解析] PDF 提取完成: ${result.numpages} 页, ${result.text.length} 字符`)
      return result.text
    }
    console.warn(`[文档解析] PDF 文本为空，尝试 pdfjs-dist 兜底: ${filePath}`)
  } catch (error) {
    console.warn(`[文档解析] pdf-parse 提取失败，尝试 pdfjs-dist 兜底: ${filePath}`, error)
  }

  const text = await extractPdfWithPdfJs(buffer)
  console.log(`[文档解析] PDF 兜底提取完成: ${text.length} 字符`)
  return text
}

/**
 * 提取旧版 Word/WPS Writer 文本
 */
async function extractLegacyWord(filePath: string): Promise<string> {
  const WordExtractor = (await import('word-extractor')).default
  const extractor = new WordExtractor()
  const extracted = await extractor.extract(filePath)
  const text = extracted.getBody()
  console.log(`[文档解析] 旧版 Word/WPS 提取完成: ${text.length} 字符`)
  return text
}

/**
 * 提取 Office/OpenDocument 文本（DOCX, XLSX, PPTX, ODT, ODP, ODS 及宏/模板变体）
 *
 * officeparser 仅按扩展名分发，且只认 docx/xlsx/pptx/odt/odp/ods/pdf 七种。
 * 但宏启用（.docm/.xlsm/.pptm）、模板（.dotx/.xltx/.potx 等）、放映（.ppsx/.ppsm）
 * 本质都是标准 OOXML zip 包，仅扩展名不同。officeparser 在收到 Buffer 时改用
 * file-type 按文件内容嗅探类型，从而绕过扩展名白名单、正确路由这些变体。
 * 因此这里统一以 Buffer 传入，让所有 OOXML 变体都能被解析。
 */
async function extractOffice(filePath: string): Promise<string> {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.docx' || ext === '.docm' || ext === '.dotx' || ext === '.dotm') {
    try {
      const text = await extractDocxWithMammoth(filePath)
      if (text.trim()) {
        console.log(`[文档解析] DOCX 提取完成: ${text.length} 字符`)
        return text
      }
    } catch (error) {
      console.warn(`[文档解析] mammoth 提取失败，尝试 officeparser 兜底: ${filePath}`, error)
    }
  }

  // 以 Buffer 传入，officeparser 会按内容（而非扩展名）嗅探并路由。
  const buffer = readFileSync(filePath)
  const officeParser = await import('officeparser') as unknown as OfficeParserModule
  const text = await officeParser.parseOfficeAsync(buffer)
  console.log(`[文档解析] Office 提取完成: ${text.length} 字符`)
  return text
}

/**
 * 提取 WPS 原生表格/演示文本
 */
async function extractWpsOffice(filePath: string): Promise<string> {
  try {
    return await extractOffice(filePath)
  } catch (error) {
    const ext = extname(filePath).toLowerCase()
    console.warn(`[文档解析] WPS 原生格式提取失败: ${filePath}`, error)
    throw new Error(`暂不支持解析 ${ext} 原生格式，请在 WPS 中另存为 DOCX/XLSX/PPTX 或 PDF 后重试`)
  }
}

/**
 * 提取 RTF 富文本
 *
 * RTF 不是 OOXML zip，officeparser/mammoth 都无法解析。这里用一个轻量的
 * brace 感知解析器：跳过字体表/颜色表/样式表等控制性分组，仅保留正文，
 * 并把 \par \line \tab 等转成对应的空白字符。无需引入额外依赖。
 */
async function extractRichText(filePath: string): Promise<string> {
  const raw = readFileSync(filePath, 'latin1')
  const text = parseRtf(raw)
  if (!text.trim()) {
    throw new Error('RTF 文档解析后内容为空，请在编辑器中另存为 DOCX 或 PDF 后重试')
  }
  console.log(`[文档解析] RTF 提取完成: ${text.length} 字符`)
  return text
}

interface MammothModule {
  extractRawText(input: { path?: string, buffer?: Buffer }): Promise<{ value: string }>
}

interface OfficeParserModule {
  parseOfficeAsync(file: string | Buffer): Promise<string>
}

async function extractDocxWithMammoth(filePath: string): Promise<string> {
  const mammoth = await import('mammoth') as unknown as MammothModule
  const result = await mammoth.extractRawText({ path: filePath })
  return result.value
}

async function extractPdfWithPdfJs(buffer: Buffer): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as PdfJsTextReader
  return extractPdfText(pdfjs, buffer)
}

/**
 * 从附件相对路径提取文本（IPC 层使用）
 *
 * 将附件的 localPath（如 {conversationId}/{uuid}.ext）
 * 解析为完整路径后提取文本。
 *
 * @param localPath 附件相对路径
 * @returns 提取的纯文本内容
 */
export async function extractTextFromAttachment(localPath: string): Promise<string> {
  const fullPath = resolveAttachmentPath(localPath)
  return extractTextFromFile(fullPath)
}
