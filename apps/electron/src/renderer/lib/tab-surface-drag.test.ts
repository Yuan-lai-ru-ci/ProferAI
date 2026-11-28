import { describe, expect, test } from 'bun:test'
import { adjustDropIndexForRemoval, computeTabDropIndex } from './tab-surface-drag'

describe('标签带插入位置', () => {
  const metrics = [
    { left: 100, width: 80 }, // 100..180，中心 140
    { left: 188, width: 40 }, // 188..228，中心 208
  ]

  test('按标签中心线决定插到前面还是后面', () => {
    expect(computeTabDropIndex(metrics, 90)).toBe(0)
    expect(computeTabDropIndex(metrics, 139)).toBe(0)
    expect(computeTabDropIndex(metrics, 141)).toBe(1)
    expect(computeTabDropIndex(metrics, 207)).toBe(1)
    expect(computeTabDropIndex(metrics, 209)).toBe(2)
    expect(computeTabDropIndex(metrics, 400)).toBe(2)
  })

  test('空标签带固定插到末尾（0）', () => {
    expect(computeTabDropIndex([], 120)).toBe(0)
  })

  test('提交前扣除被拖项自身占用的位置', () => {
    expect(adjustDropIndexForRemoval(2, 0)).toBe(1)
    expect(adjustDropIndexForRemoval(3, 1)).toBe(2)
    expect(adjustDropIndexForRemoval(1, 2)).toBe(1)
    expect(adjustDropIndexForRemoval(0, 0)).toBe(0)
    // 从别处拖进来的标签不在原列表里，落点原样保留。
    expect(adjustDropIndexForRemoval(2, -1)).toBe(2)
  })
})