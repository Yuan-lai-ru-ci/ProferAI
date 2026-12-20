import { describe, expect, test } from 'bun:test'
import { shouldAcceptTurnSuggestionOnTab, type TurnSuggestionTabInput } from './turn-suggestion-key'

const base: TurnSuggestionTabInput = {
  key: 'Tab',
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  defaultPrevented: false,
  isComposing: false,
  editableTarget: false,
  inModalLayer: false,
  suggestion: '把 5 个 commit 推送到 origin/main',
  disabled: false,
  editorEmpty: true,
}

describe('回合建议 Tab 接受判定', () => {
  test('建议展示、编辑区为空且焦点不在输入控件里时接受', () => {
    expect(shouldAcceptTurnSuggestionOnTab(base)).toBe(true)
  })

  test('非 Tab 或带修饰键的 Tab 不拦截', () => {
    for (const key of ['Enter', 'Escape', 'ArrowRight']) {
      expect(shouldAcceptTurnSuggestionOnTab({ ...base, key })).toBe(false)
    }
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, shiftKey: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, ctrlKey: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, metaKey: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, altKey: true })).toBe(false)
  })

  test('没有建议、已禁用或编辑区不为空时不接受', () => {
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, suggestion: null })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, suggestion: '' })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, disabled: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, editorEmpty: false })).toBe(false)
  })

  test('焦点在可编辑控件或弹层里时交给原生 Tab，不抢事件', () => {
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, editableTarget: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, inModalLayer: true })).toBe(false)
  })

  test('IME 组合态与已被其他处理者消费的事件不拦截', () => {
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, isComposing: true })).toBe(false)
    expect(shouldAcceptTurnSuggestionOnTab({ ...base, defaultPrevented: true })).toBe(false)
  })
})
