import { describe, expect, test } from 'bun:test'
import { boundComputerToolText, MAX_COMPUTER_TOOL_TEXT_CHARS } from './computer-text-budget'

describe('boundComputerToolText', () => {
  test('短文本原样返回', () => {
    const text = 'window_id=1\n- [0] AXWindow "Terminal"'
    expect(boundComputerToolText(text)).toBe(text)
  })

  test('超过上限的大 AX 文本被截断到上限以内并提示 query 精确观察', () => {
    const huge = `${'A'.repeat(MAX_COMPUTER_TOOL_TEXT_CHARS * 2)}TAIL`
    const bounded = boundComputerToolText(huge)
    expect(bounded.length).toBeLessThanOrEqual(MAX_COMPUTER_TOOL_TEXT_CHARS)
    expect(bounded).toContain('Profer context budget')
    expect(bounded).toContain('query')
    expect(bounded.startsWith('A')).toBe(true)
    expect(bounded.endsWith('TAIL')).toBe(true)
  })

  test('截断幂等：已在上限内的结果再次处理不变', () => {
    const bounded = boundComputerToolText('B'.repeat(MAX_COMPUTER_TOOL_TEXT_CHARS * 3))
    expect(boundComputerToolText(bounded)).toBe(bounded)
  })
})
