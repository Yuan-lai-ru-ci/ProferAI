/**
 * 输入框拖放载荷判定与提示文案。
 *
 * `AgentView` 的 drop 处理四类载荷：会话引用、右侧文件面板的文件引用、
 * 系统文件、以及普通纯文本 / 链接；`ChatInput` 仅接管后两类。
 * 这里集中判定并解析提示语，dragover 与 drop 共用同一口径，
 * 避免「看起来能放、松手什么都没发生」的误导。
 */

import { FILE_REFERENCE_DRAG_MIME } from './file-reference-drag'
import { SESSION_REFERENCE_DRAG_MIME } from './session-reference-drag'

export interface InputDropOptions {
  /** 是否接管 Profer 内部会话引用 / 文件引用；Chat 模式设为 false */
  allowReferences?: boolean
}

export function isSupportedInputDrop(
  dataTransfer: DataTransfer,
  options: InputDropOptions = {},
): boolean {
  const allowReferences = options.allowReferences ?? true
  const types = Array.from(dataTransfer.types)
  return types.includes('Files')
    // 外部拖入的富文本可能只带 text/html / text/uri-list，一律放行交给编辑器处理
    || types.some((type) => type.startsWith('text/'))
    || (allowReferences && types.includes(SESSION_REFERENCE_DRAG_MIME))
    || (allowReferences && types.includes(FILE_REFERENCE_DRAG_MIME))
}

/** 拖放悬停期间展示在输入卡片中央的简短提示语 */
export function resolveInputDropHint(
  dataTransfer: DataTransfer,
  options: InputDropOptions = {},
): string {
  const allowReferences = options.allowReferences ?? true
  const types = Array.from(dataTransfer.types)
  if (allowReferences && types.includes(SESSION_REFERENCE_DRAG_MIME)) return '松开引用此会话'
  if (allowReferences && types.includes(FILE_REFERENCE_DRAG_MIME)) return '松开插入 @ 引用'
  if (types.includes('Files')) return '松开添加附件'
  return '松开插入文字'
}

/** 判断 drop 目标是否落在 ProseMirror 编辑区内（落在区内时交给编辑器原生插入，保留光标落点与富文本） */
export function isDropInsideEditor(target: EventTarget | null): boolean {
  if (!target || typeof (target as { closest?: unknown }).closest !== 'function') return false
  return Boolean((target as Element).closest('.ProseMirror'))
}

/** 从拖放载荷中提取纯文本（优先 text/plain，退回到过滤注释行后的 text/uri-list） */
export function extractDroppedText(dataTransfer: DataTransfer): string | null {
  const plain = dataTransfer.getData('text/plain')
  if (plain && plain.trim().length > 0) return plain

  const uriList = dataTransfer.getData('text/uri-list')
  if (uriList) {
    const urls = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
    if (urls.length > 0) return urls.join('\n')
  }

  return null
}
