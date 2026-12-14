import { describe, expect, test } from 'bun:test'
import { createTextContextMenuTemplate, QUOTE_SELECTION_MENU_ID, SIDE_CHAT_SELECTION_MENU_ID, type TextContextMenuParams } from './menu'

function makeParams(overrides: Partial<TextContextMenuParams> = {}): TextContextMenuParams {
  return {
    isEditable: false,
    selectionText: '',
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: false,
      canPaste: false,
      canDelete: false,
      canSelectAll: false,
      canEditRichly: false,
    },
    ...overrides,
  }
}

describe('文本右键菜单', () => {
  test('Given 可编辑输入框 When 剪贴板可粘贴 Then 显示且启用粘贴菜单', () => {
    const template = createTextContextMenuTemplate(makeParams({
      isEditable: true,
      editFlags: {
        ...makeParams().editFlags,
        canPaste: true,
        canSelectAll: true,
      },
    }), 'win32')

    expect(template.find((item) => item.role === 'paste')).toMatchObject({
      label: '粘贴',
      enabled: true,
    })
  })

  test('Given 普通页面有文本选区 When 用户右键 Then 只提供可用的复制操作', () => {
    const template = createTextContextMenuTemplate(makeParams({
      selectionText: '要复制的文字',
      editFlags: {
        ...makeParams().editFlags,
        canCopy: true,
        canSelectAll: true,
      },
    }), 'win32')

    expect(template).toEqual([{ role: 'copy', label: '复制', enabled: true }])
  })

  test('Given 非编辑区域且没有选区 When 用户右键 Then 不创建菜单以保留业务右键行为', () => {
    expect(createTextContextMenuTemplate(makeParams(), 'win32')).toEqual([])
  })

  test('Given macOS 可编辑输入框 When 用户右键 Then 提供粘贴并匹配样式', () => {
    const template = createTextContextMenuTemplate(makeParams({
      isEditable: true,
      editFlags: {
        ...makeParams().editFlags,
        canPaste: true,
      },
    }), 'darwin')

    expect(template.find((item) => item.role === 'pasteAndMatchStyle')).toMatchObject({
      label: '粘贴并匹配样式',
      enabled: true,
    })
  })
})

describe('右键菜单：引用到输入框', () => {
  test('Given 可引用区域的文本选区 When 右键 Then 菜单顶部出现引用项，复制仍然保留', () => {
    const template = createTextContextMenuTemplate(
      makeParams({
        selectionText: '要引用的文字',
        editFlags: { ...makeParams().editFlags, canCopy: true },
      }),
      'win32',
      { quoteSelectionEnabled: true },
    )

    expect(template[0]).toMatchObject({ id: QUOTE_SELECTION_MENU_ID, label: '引用到输入框', enabled: true })
    expect(template[1]).toMatchObject({ id: SIDE_CHAT_SELECTION_MENU_ID, label: '引用到侧边聊天', enabled: true })
    expect(template[2]).toMatchObject({ type: 'separator' })
    expect(template[3]).toMatchObject({ role: 'copy', label: '复制' })
  })

  test('Given 不可引用区域 When 右键 Then 不出现引用项', () => {
    const template = createTextContextMenuTemplate(
      makeParams({ selectionText: '文字', editFlags: { ...makeParams().editFlags, canCopy: true } }),
      'win32',
      { quoteSelectionEnabled: false },
    )
    expect(template.some((item) => item.id === QUOTE_SELECTION_MENU_ID || item.id === SIDE_CHAT_SELECTION_MENU_ID)).toBe(false)
  })

  test('Given 可引用标记但当前没有选区 When 右键 Then 不创建菜单', () => {
    expect(createTextContextMenuTemplate(makeParams(), 'win32', { quoteSelectionEnabled: true })).toEqual([])
  })

  test('Given 输入框内选区 When 右键 Then 走编辑菜单，不加引用项', () => {
    const template = createTextContextMenuTemplate(
      makeParams({ isEditable: true, selectionText: '草稿' }),
      'win32',
      { quoteSelectionEnabled: true },
    )
    expect(template.some((item) => item.id === QUOTE_SELECTION_MENU_ID || item.id === SIDE_CHAT_SELECTION_MENU_ID)).toBe(false)
  })
})
