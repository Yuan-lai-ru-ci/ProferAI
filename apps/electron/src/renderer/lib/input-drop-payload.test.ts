import { describe, expect, test } from 'bun:test'
import { CURRENT_SESSION_REORDER_MIME } from './current-session-reorder'
import { FILE_REFERENCE_DRAG_MIME } from './file-reference-drag'
import {
  extractDroppedText,
  isDropInsideEditor,
  isSupportedInputDrop,
  resolveInputDropHint,
} from './input-drop-payload'
import { SESSION_REFERENCE_DRAG_MIME } from './session-reference-drag'

function dataTransferWithTypes(...types: string[]): DataTransfer {
  return {
    get types() { return [...types] },
    getData: () => '',
  } as unknown as DataTransfer
}

function dataTransferWithData(data: Record<string, string>): DataTransfer {
  const types = Object.keys(data)
  return {
    get types() { return [...types] },
    getData: (type: string) => data[type] ?? '',
  } as unknown as DataTransfer
}

describe('isSupportedInputDrop — 输入框只接管自己认识的载荷', () => {
  test('Given 会话引用 / 文件引用 / 系统文件 / 纯文本 When 判定 Then 接管', () => {
    expect(isSupportedInputDrop(dataTransferWithTypes(SESSION_REFERENCE_DRAG_MIME))).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes(FILE_REFERENCE_DRAG_MIME))).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes('Files'))).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes('text/plain'))).toBe(true)
    // 外部富文本常常不带 text/plain，不能顺手挡掉
    expect(isSupportedInputDrop(dataTransferWithTypes('text/html'))).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes('text/uri-list'))).toBe(true)
  })

  test('Given 未知自定义载荷 When 判定 Then 不接管，浏览器显示禁止光标', () => {
    expect(isSupportedInputDrop(dataTransferWithTypes(CURRENT_SESSION_REORDER_MIME))).toBe(false)
    expect(isSupportedInputDrop(dataTransferWithTypes('application/x-unknown'))).toBe(false)
    expect(isSupportedInputDrop(dataTransferWithTypes())).toBe(false)
  })

  test('Given 混合载荷 When 含任意已知项 Then 仍接管', () => {
    expect(isSupportedInputDrop(dataTransferWithTypes(SESSION_REFERENCE_DRAG_MIME, 'text/plain'))).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes('Files', 'text/plain'))).toBe(true)
  })

  test('Given Chat 模式禁用引用载荷 When 拖入内部引用 Then 不接管', () => {
    expect(isSupportedInputDrop(dataTransferWithTypes(SESSION_REFERENCE_DRAG_MIME), { allowReferences: false })).toBe(false)
    expect(isSupportedInputDrop(dataTransferWithTypes(FILE_REFERENCE_DRAG_MIME), { allowReferences: false })).toBe(false)
    expect(isSupportedInputDrop(dataTransferWithTypes('Files'), { allowReferences: false })).toBe(true)
    expect(isSupportedInputDrop(dataTransferWithTypes('text/plain'), { allowReferences: false })).toBe(true)
  })
})

describe('resolveInputDropHint — 拖放提示文案与载荷语义一致', () => {
  test('按优先级返回引用 / 附件 / 文字提示', () => {
    expect(resolveInputDropHint(dataTransferWithTypes(SESSION_REFERENCE_DRAG_MIME, 'text/plain'))).toBe('松开引用此会话')
    expect(resolveInputDropHint(dataTransferWithTypes(FILE_REFERENCE_DRAG_MIME, 'text/plain'))).toBe('松开插入 @ 引用')
    expect(resolveInputDropHint(dataTransferWithTypes('Files', 'text/plain'))).toBe('松开添加附件')
    expect(resolveInputDropHint(dataTransferWithTypes('text/plain'))).toBe('松开插入文字')
    expect(resolveInputDropHint(dataTransferWithTypes('text/uri-list'))).toBe('松开插入文字')
    expect(resolveInputDropHint(dataTransferWithTypes(FILE_REFERENCE_DRAG_MIME, 'text/plain'), { allowReferences: false })).toBe('松开插入文字')
  })
})

describe('extractDroppedText & isDropInsideEditor — 文本拖放不丢失', () => {
  test('优先取 text/plain，空白时退回过滤注释后的 text/uri-list', () => {
    expect(extractDroppedText(dataTransferWithData({
      'text/plain': '微信里拖过来的文字',
      'text/uri-list': 'https://example.com',
    }))).toBe('微信里拖过来的文字')

    expect(extractDroppedText(dataTransferWithData({
      'text/plain': '   ',
      'text/uri-list': '# comment\nhttps://example.com\nhttps://profer.ai\n',
    }))).toBe('https://example.com\nhttps://profer.ai')

    expect(extractDroppedText(dataTransferWithData({
      'text/plain': '   ',
      'text/uri-list': '# comment only\n',
    }))).toBeNull()
  })

  test('正确判断落点是否在 ProseMirror 编辑区内', () => {
    const insideTarget = { closest: (sel: string) => (sel === '.ProseMirror' ? {} : null) } as unknown as EventTarget
    const outsideTarget = { closest: () => null } as unknown as EventTarget
    expect(isDropInsideEditor(insideTarget)).toBe(true)
    expect(isDropInsideEditor(outsideTarget)).toBe(false)
    expect(isDropInsideEditor(null)).toBe(false)
  })
})
