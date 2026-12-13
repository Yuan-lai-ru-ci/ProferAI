import { describe, expect, test } from 'bun:test'

import { resolveLightTerminalTheme } from './terminal-theme'

describe('浅色终端命令高亮', () => {
  test('HSL 皮肤语义色转成 xterm 可识别的 CSS 颜色', () => {
    expect(resolveLightTerminalTheme('26 83% 14%', '#854d0e')).toEqual({
      brightYellow: 'hsl(26 83% 14%)',
    })
  })

  test('保留皮肤提供的完整 CSS 颜色', () => {
    expect(resolveLightTerminalTheme('#854d0e', '#8a5a00')).toEqual({
      brightYellow: '#854d0e',
    })
  })

  test('语义色缺省时使用清晰的默认浅色命令色', () => {
    expect(resolveLightTerminalTheme('', '#854d0e')).toEqual({
      brightYellow: '#854d0e',
    })
  })
})
