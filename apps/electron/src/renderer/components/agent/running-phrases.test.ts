import { describe, expect, test } from 'bun:test'
import {
  AGENT_RUNNING_PHRASES,
  DEFAULT_RUNNING_PHRASE,
  createRunningPhrasePicker,
  pickInitialRunningPhrase,
} from './running-phrases'

describe('Agent 运行态轮换文案', () => {
  test('文案库无重复项且均为非空短句', () => {
    expect(AGENT_RUNNING_PHRASES.length).toBeGreaterThanOrEqual(30)
    expect(new Set(AGENT_RUNNING_PHRASES).size).toBe(AGENT_RUNNING_PHRASES.length)
    for (const phrase of AGENT_RUNNING_PHRASES) {
      expect(phrase.trim().length).toBeGreaterThanOrEqual(3)
    }
  })

  test('无 startedAt 时返回默认首条文案', () => {
    expect(pickInitialRunningPhrase()).toBe(DEFAULT_RUNNING_PHRASE)
  })

  test('洗牌袋一轮内不重复且跨轮不连续撞词', () => {
    const sample = ['甲…', '乙…', '丙…', '丁…']
    let seed = 0.23
    const rng = (): number => {
      seed = (seed * 9301 + 49297) % 233280
      return seed / 233280
    }
    const next = createRunningPhrasePicker(sample, '甲…', rng)
    const firstRound = [next(), next(), next(), next()]
    expect(firstRound[0]).not.toBe('甲…')
    expect(new Set(firstRound).size).toBe(sample.length)

    let prev = firstRound[firstRound.length - 1]
    for (let i = 0; i < 20; i++) {
      const current = next()
      expect(current).not.toBe(prev)
      prev = current
    }
  })
})
