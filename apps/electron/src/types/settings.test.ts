import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_CHAT_CONTENT_WIDTH,
  MAX_CHAT_CONTENT_WIDTH,
  MIN_CHAT_CONTENT_WIDTH,
  normalizeChatContentWidth,
} from './settings'

describe('对话内容列宽归一', () => {
  test('非法值回落默认宽度', () => {
    expect(normalizeChatContentWidth(undefined)).toBe(DEFAULT_CHAT_CONTENT_WIDTH)
    expect(normalizeChatContentWidth(Number.NaN)).toBe(DEFAULT_CHAT_CONTENT_WIDTH)
    expect(normalizeChatContentWidth('736')).toBe(DEFAULT_CHAT_CONTENT_WIDTH)
    expect(normalizeChatContentWidth(Number.POSITIVE_INFINITY)).toBe(DEFAULT_CHAT_CONTENT_WIDTH)
  })

  test('越界收进可拖区间', () => {
    expect(normalizeChatContentWidth(MIN_CHAT_CONTENT_WIDTH - 100)).toBe(MIN_CHAT_CONTENT_WIDTH)
    expect(normalizeChatContentWidth(MAX_CHAT_CONTENT_WIDTH + 100)).toBe(MAX_CHAT_CONTENT_WIDTH)
  })

  test('小数取整后落盘', () => {
    expect(normalizeChatContentWidth(812.4)).toBe(812)
    expect(normalizeChatContentWidth(812.6)).toBe(813)
  })
})