import { describe, expect, test } from 'bun:test'
import { isPenLikePointer } from './pen-device'

describe('isPenLikePointer', () => {
  test('pen 类型直接判定为笔', () => {
    expect(isPenLikePointer({ pointerType: 'pen', pressure: 0 })).toBe(true)
    expect(isPenLikePointer({ pointerType: 'pen', pressure: 0.5 })).toBe(true)
  })

  test('普通鼠标按下（压力恒为 0.5）不是笔', () => {
    expect(isPenLikePointer({ pointerType: 'mouse', pressure: 0.5 })).toBe(false)
  })

  test('Wacom 在 macOS 上报成 mouse 时，压力偏离 0.5 判定为笔', () => {
    expect(isPenLikePointer({ pointerType: 'mouse', pressure: 0.62 })).toBe(true)
    expect(isPenLikePointer({ pointerType: 'mouse', pressure: 0.21 })).toBe(true)
  })

  test('轻触压力接近 0 也算笔，避免落笔弹不出手写板', () => {
    expect(isPenLikePointer({ pointerType: 'mouse', pressure: 0 })).toBe(true)
    expect(isPenLikePointer({ pointerType: 'mouse', pressure: 0.01 })).toBe(true)
  })

  test('触摸不是笔', () => {
    expect(isPenLikePointer({ pointerType: 'touch', pressure: 0.5 })).toBe(false)
    expect(isPenLikePointer({ pointerType: 'touch', pressure: 0 })).toBe(false)
  })
})
