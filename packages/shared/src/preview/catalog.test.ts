import { describe, expect, test } from 'bun:test'
import {
  PREVIEW_CATALOG,
  duplicateCatalogExtensions,
  previewExtensionsWhere,
  resolvePreviewCapability,
} from './catalog'

/**
 * 能力表是这条链的单一真源：它一旦写错，三端会一起错。
 * 因此这里既锁快照，也锁几个历史上已经漂移过的具体判决。
 */
describe('preview catalog', () => {
  test('没有重复登记（重复会让"先到先得"静默生效）', () => {
    expect(duplicateCatalogExtensions()).toEqual([])
  })

  test('全表快照：扩展名 → 渲染方式', () => {
    const snapshot = PREVIEW_CATALOG
      .map(capability => `${capability.ext}:${capability.human}:${capability.fidelity}`)
      .sort()
    // 快照有意保持确定性排序：新增/修改格式必须显式改这里，防止悄悄改行为。
    expect(snapshot).toMatchSnapshot()
  })

  test('面板内原生渲染的格式', () => {
    for (const [file, human] of [
      ['a.md', 'markdown'],
      ['a.html', 'html'],
      ['a.pdf', 'pdf'],
      ['a.docx', 'docx-silurus'],
      ['a.xlsx', 'xlsx-silurus'],
      ['a.pptx', 'pptx-silurus'],
      ['a.png', 'image'],
      ['a.ts', 'text'],
    ] as const) {
      expect(resolvePreviewCapability(file).human).toBe(human)
    }
  })

  test('只有 PPTX 需要 viewer ready 回执，也只有它不可用 inspect_preview', () => {
    expect(resolvePreviewCapability('deck.pptx')).toMatchObject({ hostReadyReceipt: true, agentInspect: null })
    for (const file of ['a.docx', 'a.xlsx', 'a.pdf', 'a.md', 'a.png']) {
      expect(resolvePreviewCapability(file).hostReadyReceipt).toBe(false)
      expect(resolvePreviewCapability(file).agentInspect).toBe('both')
    }
  })

  test('.doc 与 .docx 是两个不同的判决（历史上这里漂移过）', () => {
    const doc = resolvePreviewCapability('legacy.doc')
    const docx = resolvePreviewCapability('modern.docx')
    expect(doc).toMatchObject({ human: 'ofv', fidelity: 'degraded', agentInspect: null, agentOpen: true })
    expect(docx).toMatchObject({ human: 'docx-silurus', fidelity: 'full', agentInspect: 'both' })
    expect(doc.reason).toContain('.docx')
  })

  test('曾宣称交给 OFV、实际被短路的格式按"不支持"登记', () => {
    for (const file of ['a.zip', 'a.psd', 'a.ai', 'a.mp4', 'a.ttf', 'a.wasm', 'a.db']) {
      expect(resolvePreviewCapability(file)).toMatchObject({ human: 'none', fidelity: 'none', agentInspect: null, agentOpen: false })
    }
  })

  test('未登记扩展名回落纯文本，无扩展名同样', () => {
    expect(resolvePreviewCapability('LICENSE')).toMatchObject({ human: 'text', kind: 'text' })
    expect(resolvePreviewCapability('weird.zzz')).toMatchObject({ human: 'text', kind: 'text' })
  })

  test('派生集合与表一致（renderer 的三份清单都从这里来）', () => {
    const ofv = previewExtensionsWhere(capability => capability.ofvCapable)
    expect([...ofv]).toContain('.doc')
    expect([...ofv]).not.toContain('.docx')
    expect([...ofv]).not.toContain('.zip')

    const none = previewExtensionsWhere(capability => capability.human === 'none')
    expect([...none]).toContain('.zip')
    expect([...none]).not.toContain('.doc')

    const panelOnly = previewExtensionsWhere(capability => capability.human !== 'ofv' && capability.human !== 'none')
    expect([...panelOnly]).toContain('.png')
    expect([...panelOnly]).not.toContain('.doc')
  })
})
