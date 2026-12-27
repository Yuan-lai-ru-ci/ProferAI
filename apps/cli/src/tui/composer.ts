import { CURSOR_MARKER, Editor, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from '@earendil-works/pi-tui'
import { createInputCompletion } from './completion'
import { fgStyle, paint, surfaceLine, type Palette } from './palette'
import { amber, helpItems, mint, muted, quiet } from './view'

export type ComposerBorderTone = Extract<keyof Palette, 'accent' | 'amber' | 'error' | 'border' | 'info'>

export interface ComposerOptions {
  borderTone?: () => ComposerBorderTone
  rightHint?: () => string
}

/** pi-tui 的斜杠菜单异步更新；快速键入后按 Tab 时不能应用上一帧选项。 */
class InputEditor extends Editor {
  lastBottomBorder = ''

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    const rendered = super.renderBottomBorder(width, hiddenLineCount)
    this.lastBottomBorder = rendered
    return rendered
  }

  override handleInput(key: string) {
    if (!matchesKey(key, 'tab') && !matchesKey(key, 'enter')) return super.handleInput(key)
    const { line, col } = this.getCursor()
    const before = this.getLines()[line]?.slice(0, col) ?? ''
    if (line === 0 && /^\/[a-z]+$/.test(before) && matchesKey(key, 'tab')) {
      const commands = helpItems.filter(([name]) => name.startsWith(before))
      if (commands.length === 1 && commands[0]![0] !== before) {
        this.insertTextAtCursor(commands[0]![0].slice(col))
        return
      }
    }
    // pi-tui 默认在 Enter 接受命令时顺带提交。只在完整命令上执行，避免误发。
    if (this.isShowingAutocomplete() && matchesKey(key, 'enter') && line === 0 && /^\/[a-z]*$/.test(before)
      && !helpItems.some(([name]) => name === before)) {
      this.handleInput('\t')
      return
    }
    super.handleInput(key)
  }
}

export function createInputEditor(ui: TUI, busy: () => boolean) {
  const editor = new InputEditor(ui, {
    borderColor: fgStyle('accent'),
    selectList: {
      selectedPrefix: () => mint('▌ '),
      selectedText: text => paint(text, { fg: 'selectedFg', bg: 'selectedBg', bold: true }),
      description: muted,
      scrollInfo: quiet,
      noMatch: amber,
    },
  }, { paddingX: 0, autocompleteMaxVisible: 8 })
  editor.setAutocompleteProvider(createInputCompletion(helpItems, busy))
  return editor
}

function buildTopBorder(inner: number, tone: ComposerBorderTone, placeholderText: string, rightHint: string, showPlaceholder: boolean): string {
  const border = fgStyle(tone)
  if (inner < 12) return border('─'.repeat(inner))
  const leftCap = '╭─'
  const rightCap = '─╮'
  const usable = inner - 4 // leftCap(2) + rightCap(2)
  const hintRight = rightHint ? truncateToWidth(rightHint, Math.max(0, Math.floor(usable * 0.4))) : ''
  const hintBlock = hintRight ? ` ${quiet(hintRight)} ` : ''
  const hintWidth = visibleWidth(hintBlock)

  if (showPlaceholder) {
    const maxPlaceholder = Math.max(1, usable - hintWidth - 2)
    const clipped = truncateToWidth(placeholderText, maxPlaceholder)
    const phBlock = ` ${muted(clipped)} `
    const phWidth = visibleWidth(phBlock)
    const fill = Math.max(0, usable - phWidth - hintWidth)
    return border(leftCap) + phBlock + border('─'.repeat(fill)) + hintBlock + border(rightCap)
  }

  const fill = Math.max(0, usable - hintWidth)
  return border(leftCap) + border('─'.repeat(fill)) + hintBlock + border(rightCap)
}

function buildBottomBorder(inner: number, tone: ComposerBorderTone, rawBottom: string, openPopup = false): string {
  const border = fgStyle(tone)
  if (inner < 6) return border('─'.repeat(inner))
  const leftCorner = openPopup ? '├─' : '╰─'
  const rightCorner = openPopup ? '─┤' : '─╯'
  // 若 pi-tui 在底边线里渲染了滚动提示（如 `↓ 2 more`），保留其内容并包上圆角。
  const stripped = rawBottom.replace(/\x1b\[[0-9;]*m/g, '')
  const hasIndicator = /[^─]/.test(stripped)
  if (hasIndicator) {
    const trimmed = truncateToWidth(stripped.replace(/^─+/, '').replace(/─+$/, '').trim(), Math.max(1, inner - 6))
    const mid = ` ${quiet(trimmed)} `
    const fill = Math.max(0, inner - 4 - visibleWidth(mid))
    const leftFill = Math.floor(fill / 2)
    const rightFill = fill - leftFill
    return border(leftCorner + '─'.repeat(leftFill)) + mid + border('─'.repeat(rightFill) + rightCorner)
  }
  return border(`${openPopup ? '├' : '╰'}${'─'.repeat(Math.max(0, inner - 2))}${openPopup ? '┤' : '╯'}`)
}

/** 把 pi-tui SelectList 的补全列表美化为与输入框无缝衔接的圆角面板。 */
function formatAutocompletePopup(rows: string[], borderWidth: number, tone: ComposerBorderTone): string[] {
  const border = fgStyle(tone)
  const side = border('│')
  const inner = Math.max(4, borderWidth - 4)
  let scrollLabel = ''
  const itemRows: string[] = []
  for (const row of rows) {
    const stripped = row.replace(/\x1b\[[0-9;]*m/g, '').trim()
    if (/^\(\d+\/\d+\)$/.test(stripped)) {
      scrollLabel = stripped.slice(1, -1)
      continue
    }
    itemRows.push(row)
  }
  const out = itemRows.map(raw => {
    const plainLine = raw.replace(/\x1b\[[0-9;]*m/g, '')
    const isSelected = plainLine.startsWith('→ ')
    if (isSelected) {
      // 去掉 pi-tui 硬编码的 `→ ` 前缀，改为左侧强调条 + 整行选中底色。
      const body = plainLine.slice(2).trimEnd()
      const firstSpace = body.search(/\s{2,}/)
      const styled = firstSpace > 0
        ? `${paint('▌', { fg: 'accent', bold: true })} ${paint(body.slice(0, firstSpace), { fg: 'selectedFg', bold: true })}${fgStyle('muted')(body.slice(firstSpace))}`
        : `${paint('▌', { fg: 'accent', bold: true })} ${paint(body, { fg: 'selectedFg', bold: true })}`
      return `  ${side} ${surfaceLine(inner, styled, 'selectedBg', 'selectedFg')} ${side}`
    }
    const content = plainLine.startsWith('  ') ? plainLine.slice(2) : plainLine
    const firstSpace = content.search(/\s{2,}/)
    const formatted = firstSpace > 0
      ? `  ${fgStyle('accentSoft')(content.slice(0, firstSpace))}${muted(content.slice(firstSpace))}`
      : `  ${muted(content)}`
    const clipped = truncateToWidth(formatted, inner, '')
    const pad = Math.max(0, inner - visibleWidth(clipped))
    return `  ${side} ${clipped}${' '.repeat(pad)} ${side}`
  })
  if (scrollLabel && borderWidth >= 14) {
    const tag = ` ${quiet(scrollLabel)} `
    const fill = Math.max(0, borderWidth - 4 - visibleWidth(tag))
    out.push(`  ${border('╰─' + '─'.repeat(fill))}${tag}${border('─╯')}`)
  } else {
    out.push(`  ${border(`╰${'─'.repeat(Math.max(0, borderWidth - 2))}╯`)}`)
  }
  return out
}

function contextualComposerHint(editor: Editor, lineCount: number, fallback: string): string {
  if (lineCount > 1) return `${lineCount} 行`
  const { line, col } = editor.getCursor()
  const before = editor.getLines()[line]?.slice(0, col) ?? ''
  if (editor.isShowingAutocomplete()) {
    if (/(?:^|\s)@[^\s]*$/.test(before)) return 'Tab 选文件'
    if (line === 0 && /^\/[a-z]*$/.test(before)) return 'Tab 补全 · Enter 选定'
  }
  return fallback
}

export function createComposer(editor: Editor, placeholder: () => string, opts: ComposerOptions = {}): Component {
  const inputEditor = editor instanceof InputEditor ? editor : undefined
  return {
    invalidate() { editor.invalidate() },
    render(width) {
      const inner = Math.max(1, width - 4)
      const tone: ComposerBorderTone = opts.borderTone?.() ?? 'accent'
      editor.borderColor = fgStyle(tone)
      const rendered = editor.render(inner)
      const bottomIdx = inputEditor
        ? rendered.findIndex((line, i) => i > 0 && line === inputEditor.lastBottomBorder)
        : rendered.length - 1
      const effectiveBottom = bottomIdx > 0 ? bottomIdx : rendered.length - 1
      const isEmpty = !editor.getText()
      const lineCount = editor.getLines().length
      const dynamicRight = contextualComposerHint(editor, lineCount, opts.rightHint?.() ?? '')

      const promptGlyph = tone === 'amber' ? amber('› ') : tone === 'error' ? fgStyle('error')('› ') : tone === 'border' ? quiet('› ') : mint('› ')
      const railGlyph = fgStyle(tone === 'accent' ? 'border' : tone)('│ ')

      const borderWidth = Math.max(1, Math.min(width - 2, inner + 2))
      const popupRows = rendered.slice(effectiveBottom + 1)
      const hasPopup = popupRows.length > 0 && width > 34

      const head = rendered.slice(0, effectiveBottom + 1).map((rawLine, i) => {
        // 提示只占空输入框的上边线，不与输入法的预编辑文字共用一行。
        if (i === 0) {
          if (width > 34) {
            return '  ' + buildTopBorder(borderWidth, tone, placeholder(), dynamicRight, isEmpty)
          }
          return '  ' + fgStyle(tone)('─'.repeat(borderWidth))
        }
        if (i === effectiveBottom) {
          return '  ' + buildBottomBorder(borderWidth, tone, rawLine, hasPopup)
        }
        // pi-tui 仍负责 IME 和宽字符定位；去掉锚点后的静态反色块，避免覆盖原生光标。
        const line = rawLine.replace(CURSOR_MARKER + '\x1b[7m', CURSOR_MARKER)
        return (i === 1 ? '  ' + promptGlyph : '  ' + railGlyph) + line
      })
      if (!popupRows.length) return head
      if (!hasPopup) return [...head, ...popupRows.map(row => '    ' + row)]
      return [...head, ...formatAutocompletePopup(popupRows, borderWidth, tone)]
    },
    handleMouse(event) {
      const result = editor.handleMouse({ ...event, x: Math.max(0, event.x - 4), width: Math.max(1, event.width - 4) })
      // 包装层不是键盘焦点，仍由 Editor 接收后续键入。
      return result && { ...result, focus: false }
    },
  }
}
