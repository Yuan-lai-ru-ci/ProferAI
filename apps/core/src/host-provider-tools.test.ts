import { describe, expect, test } from 'bun:test'
import { previewToolGateError } from './host-provider-tools'

/**
 * 门禁判决锁定：这些行是"模型看到什么"的唯一来源，
 * 一旦写错，Agent 会在无宿主环境里反复试一个必然失败的工具。
 */
describe('previewToolGateError', () => {
  test('PPTX：open 与 inspect_file_preview 放行，inspect_preview 要求先 open', () => {
    expect(previewToolGateError('open_file_preview', '/w/deck.pptx')).toBeUndefined()
    expect(previewToolGateError('inspect_file_preview', '/w/deck.pptx')).toBeUndefined()
    expect(previewToolGateError('inspect_preview', '/w/deck.pptx')).toContain('open_file_preview')
  })

  test('DOCX / PDF / XLSX / 图片：open 放行（打开即返回），inspect_file_preview 被指向 inspect_preview', () => {
    for (const file of ['/w/a.docx', '/w/a.pdf', '/w/a.xlsx', '/w/a.png']) {
      expect(previewToolGateError('open_file_preview', file)).toBeUndefined()
      expect(previewToolGateError('inspect_file_preview', file)).toContain('inspect_preview')
      expect(previewToolGateError('inspect_preview', file)).toBeUndefined()
    }
  })

  test('.doc 降级格式：可打开，但不能 inspect（理由来自能力表，含转存建议）', () => {
    expect(previewToolGateError('open_file_preview', '/w/legacy.doc')).toBeUndefined()
    const reason = previewToolGateError('inspect_preview', '/w/legacy.doc')
    expect(reason).toContain('.docx')
  })

  test('明确不支持的格式：不给 open，理由统一', () => {
    for (const file of ['/w/a.zip', '/w/a.psd', '/w/a.mp4', '/w/a.wasm']) {
      expect(previewToolGateError('open_file_preview', file)).toContain('渲染器')
      expect(previewToolGateError('inspect_preview', file)).toContain('渲染器')
    }
  })
})
