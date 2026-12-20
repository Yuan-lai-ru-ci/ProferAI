/**
 * 「回合结束输入建议」的全局 Tab 接受判定（纯逻辑）。
 *
 * 建议的幽灵文本与「Tab 补全」提示只在输入框为空时展示，但用户此刻的键盘焦点
 * 未必在 ProseMirror 里（点过消息区、点过发送/复制按钮、窗口刚回到前台等）。
 * ProseMirror 只在编辑器自身持有焦点时才收到 keydown，所以这里提供同一套
 * 判定给 window 捕获层：焦点不在任何输入控件/弹层里时，Tab 也接受建议。
 *
 * 约束：
 * - 焦点在可编辑控件里一律放行（本编辑器的 Tab 由 ProseMirror handleKeyDown 处理，
 *   其他输入框/对话输入框保留原生 Tab 行为，避免同一按键被接受两次）；
 * - 焦点在模态框/菜单/列表里一律放行，不破坏这些弹层自己的 Tab 导航；
 * - 带修饰键的 Tab（Shift+Tab 反向导航、Ctrl/Cmd+Tab 切 Tab）不拦截；
 * - 输入法组合态不拦截，避免抢走 IME 的 Tab。
 */

export interface TurnSuggestionTabInput {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  defaultPrevented: boolean
  isComposing: boolean
  /** 事件目标是输入控件或任何编辑器（含其他输入框）。 */
  editableTarget: boolean
  /** 焦点位于打开的模态框/菜单/列表层，或有打开的模态框。 */
  inModalLayer: boolean
  /** 当前展示中的回合建议文本。 */
  suggestion: string | null | undefined
  disabled: boolean
  /** 编辑区为空且幽灵建议确实在展示。 */
  editorEmpty: boolean
}

export function shouldAcceptTurnSuggestionOnTab(input: TurnSuggestionTabInput): boolean {
  if (input.defaultPrevented || input.isComposing) return false
  if (input.key !== 'Tab' || input.shiftKey || input.ctrlKey || input.metaKey || input.altKey) return false
  if (input.disabled || !input.editorEmpty) return false
  if (!input.suggestion) return false
  if (input.editableTarget || input.inModalLayer) return false
  return true
}
