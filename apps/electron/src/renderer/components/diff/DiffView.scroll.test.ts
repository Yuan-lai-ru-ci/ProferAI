import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { PIERRE_DIFF_CSS, PIERRE_FILE_CSS, PIERRE_SCROLLBAR_CSS, createPierreFileCSS } from '../agent/tool-result-renderers/pierre-styles'

test('diff 外容器与 Shadow DOM 样式使用系统滚动三态且隐藏横条但保留横滚', () => {
  const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  const component = readFileSync(new URL('./DiffView.tsx', import.meta.url), 'utf8')
  expect(css).toContain('.diff-scroll')
  expect(component).toContain('${PIERRE_SCROLLBAR_CSS}')
  for (const source of [css, PIERRE_SCROLLBAR_CSS, PIERRE_DIFF_CSS, PIERRE_FILE_CSS, createPierreFileCSS(42, 99)]) {
    for (const state of ['idle', 'hover', 'active']) expect(source).toContain(`var(--scrollbar-thumb-${state})`)
    expect(source).toMatch(/::-webkit-scrollbar:horizontal\s*\{\s*height: 0/)
    expect(source).not.toMatch(/height: var\(--scrollbar-size/)
  }
  expect(PIERRE_SCROLLBAR_CSS).not.toContain('light-dark(')
  expect(component).toContain("overflow: 'scroll'")
  expect(component).toContain('overflow-auto')
  expect(component).not.toContain('.diff-scroll [data-code]')
})
