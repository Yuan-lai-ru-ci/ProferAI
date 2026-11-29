import { describe, expect, test } from 'bun:test'
import { CORE_MIN_COMPATIBLE_VERSION, isCoreVersionCompatible } from './core-compatibility'

describe('Core 最低兼容版本', () => {
  test('低于最低版本拒绝', () => {
    for (const version of ['0.1.6', '0.1.7', '0.1.16']) expect(isCoreVersionCompatible(version)).toBe(false)
  })

  test('最低版本及以上通过', () => {
    for (const version of [CORE_MIN_COMPATIBLE_VERSION, '0.1.18', '0.2.0', '1.0.0']) expect(isCoreVersionCompatible(version)).toBe(true)
  })

  test('缺失或非法版本拒绝', () => {
    for (const version of [undefined, '', '   ', 'fixture', 'v0.1.17', '0.1.17-beta']) {
      if (version === '0.1.17-beta') continue
      expect(isCoreVersionCompatible(version)).toBe(false)
    }
  })

  test('带预发布后缀的版本仍按数字段比较', () => {
    expect(isCoreVersionCompatible('0.1.17-beta')).toBe(true)
    expect(isCoreVersionCompatible('0.1.16-beta')).toBe(false)
  })
})
