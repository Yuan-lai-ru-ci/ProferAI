import { describe, expect, test } from 'bun:test'
import { extractCorePdfText } from './chat-pdf-parser'
import { createTextPdf } from './pdf-fixture'

describe('Core 内置 PDF 解析', () => {
  test('无需外部可执行文件即可提取文本', async () => {
    expect(await extractCorePdfText(createTextPdf('Core built-in PDF parsing'))).toContain('Core built-in PDF parsing')
  }, 20000)

  test('非 PDF 与超限输入在加载解析器前拒绝', async () => {
    await expect(extractCorePdfText(Buffer.from('not a pdf'))).rejects.toThrow('PDF 附件格式无效或超长')
    // 10MB + 5 字节：确保大小检查先于任何解析器初始化。
    await expect(extractCorePdfText(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(10 * 1024 * 1024)]))).rejects.toThrow('PDF 附件格式无效或超长')
  })

  test('没有文本层的 PDF 明确失败，不返回空字符串', async () => {
    await expect(extractCorePdfText(createTextPdf(''))).rejects.toThrow('PDF 附件没有可提取的文本')
  }, 20000)
})