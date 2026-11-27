import { describe, expect, test } from 'bun:test'
import {
  PI_AUTO_COMPACTION_THRESHOLD_RATIO,
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionThresholdTokens,
} from './pi-compaction'

describe('Pi 自动压缩阈值换算', () => {
  test('Given 1M 窗口 When 换算 reserveTokens Then 压缩在 80% 触发且不设绝对上限', () => {
    // 真实故障：Core 不传渠道模型的 1M 偏好，1M 模型被按 200K 注册，
    // 压缩阈值随之被压到 160K，付费买来的长上下文在 16% 占用时就被压掉。
    expect(calculatePiAutoCompactionReserveTokens(1_000_000)).toBe(200_000)
    expect(calculatePiAutoCompactionThresholdTokens(1_000_000)).toBe(800_000)
  })

  test('Given 200K 窗口 When 换算 Then 压缩在 80% 触发', () => {
    expect(calculatePiAutoCompactionReserveTokens(200_000)).toBe(40_000)
    expect(calculatePiAutoCompactionThresholdTokens(200_000)).toBe(160_000)
  })

  test('Given 阈值比例 When 换算 Then 与 SDK 预留比例互补', () => {
    for (const window of [200_000, 400_000, 1_000_000, 1_050_000]) {
      const threshold = calculatePiAutoCompactionThresholdTokens(window)
      expect(threshold / window).toBeCloseTo(PI_AUTO_COMPACTION_THRESHOLD_RATIO, 10)
      expect(window - threshold).toBe(calculatePiAutoCompactionReserveTokens(window))
    }
  })

  test('Given 非法窗口 When 换算 Then 拒绝而不是静默返回 0', () => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => calculatePiAutoCompactionReserveTokens(value)).toThrow()
    }
  })
})
