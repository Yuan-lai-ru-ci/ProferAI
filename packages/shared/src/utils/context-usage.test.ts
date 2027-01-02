import { describe, expect, test } from 'bun:test'
import { normalizeAgentContextBreakdown } from './context-usage'

const valid = { systemInstructions: 100, toolDefinitions: 50, messages: 30, toolResults: 20 }

describe('上下文构成明细校验', () => {
  test('四项非负整数合计等于实测含缓存输入时通过，只保留四个字段', () => {
    expect(normalizeAgentContextBreakdown(valid, 200)).toEqual(valid)
    expect(normalizeAgentContextBreakdown({ ...valid, extra: 999 }, 200)).toEqual(valid)
    expect(normalizeAgentContextBreakdown({ systemInstructions: 0, toolDefinitions: 0, messages: 0, toolResults: 5 }, 5))
      .toEqual({ systemInstructions: 0, toolDefinitions: 0, messages: 0, toolResults: 5 })
  })

  test('合计不匹配、缺项、非整数、负数、溢出或非对象一律拒绝', () => {
    for (const value of [
      null, undefined, 200, '200', [], { ...valid, messages: 31 }, { ...valid, toolResults: -1 },
      { systemInstructions: 201, toolDefinitions: 0, messages: 0, toolResults: -1 },
      { ...valid, toolResults: 20.5 }, { ...valid, toolResults: Number.NaN }, { ...valid, toolResults: '20' },
      { systemInstructions: 100, toolDefinitions: 50, messages: 30 },
    ]) {
      expect(normalizeAgentContextBreakdown(value, 200)).toBeUndefined()
    }
    expect(normalizeAgentContextBreakdown(valid, 0)).toBeUndefined()
    expect(normalizeAgentContextBreakdown(valid, -200)).toBeUndefined()
    expect(normalizeAgentContextBreakdown(valid, Number.NaN)).toBeUndefined()
    expect(normalizeAgentContextBreakdown(
      { systemInstructions: Number.MAX_SAFE_INTEGER, toolDefinitions: 1, messages: 0, toolResults: 0 },
      Number.MAX_SAFE_INTEGER,
    )).toBeUndefined()
  })
})
