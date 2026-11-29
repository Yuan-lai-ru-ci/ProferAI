import { describe, expect, test } from 'bun:test'
import { shadowTurnBoundaryIndex, shadowTurnIdCandidates } from './native-rewind-boundary'

const sessionId = '11111111-2222-4333-8444-555555555555'

function records(...turnIds: string[]) {
  return turnIds.map(turnId => ({ turnId }))
}

describe('shadowTurnIdCandidates', () => {
  test('同时覆盖新前缀与旧裸 uuid 两种形状', () => {
    expect(shadowTurnIdCandidates(sessionId, 'u1')).toEqual([`message:${sessionId}:u1`, 'u1'])
  })

  test('缺少 sessionId 或 uuid 时不产生候选，避免误匹配空 turnId', () => {
    expect(shadowTurnIdCandidates('', 'u1')).toEqual([])
    expect(shadowTurnIdCandidates(sessionId, '')).toEqual([])
  })
})

describe('shadowTurnBoundaryIndex', () => {
  test('回归：turnId 为 message:<sessionId>:<uuid> 时仍能定位（此前文件回退静默失效）', () => {
    const list = records(`message:${sessionId}:u1`, `message:${sessionId}:u2`, `message:${sessionId}:u3`)
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u2')).toBe(2)
  })

  test('兼容 2026-11-24 之前的裸 uuid 记录', () => {
    const list = records('u1', 'u2', 'u3')
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u2')).toBe(2)
  })

  test('两种形状混排时按数组顺序返回保留条数', () => {
    const list = records('u1', `message:${sessionId}:u2`, 'u3')
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u2')).toBe(2)
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u3')).toBe(3)
  })

  test('首轮返回 1（保留 1 条），不是 0', () => {
    const list = records(`message:${sessionId}:u1`, `message:${sessionId}:u2`)
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u1')).toBe(1)
  })

  test('delegation / automation 形状不能从消息 uuid 反推，必须不匹配', () => {
    const list = records('delegation:d1:r1', 'automation:a1', 'capture:c1')
    expect(shadowTurnBoundaryIndex(list, sessionId, 'r1')).toBeUndefined()
    expect(shadowTurnBoundaryIndex(list, sessionId, 'a1')).toBeUndefined()
  })

  test('不属于当前会话的前缀不能跨会话误匹配', () => {
    const list = records('message:other-session:u1')
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u1')).toBeUndefined()
  })

  test('记录里不存在目标轮时返回 undefined', () => {
    expect(shadowTurnBoundaryIndex(records(`message:${sessionId}:u1`), sessionId, 'missing')).toBeUndefined()
  })

  test('同一 turnId 重复出现时取第一条，避免多撤后续轮', () => {
    const list = records(`message:${sessionId}:u1`, `message:${sessionId}:u2`, `message:${sessionId}:u2`)
    expect(shadowTurnBoundaryIndex(list, sessionId, 'u2')).toBe(2)
  })
})
