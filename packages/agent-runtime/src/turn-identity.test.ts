import { describe, expect, test } from 'bun:test'
import {
  delegationReturnTurnId,
  delegationTurnId,
  goalTurnId,
  messageTurnId,
  parseTurnId,
  turnIdBelongsToSession,
  turnIdCandidatesForMessage,
} from './turn-identity'

const SESSION = '11111111-2222-4333-8444-555555555555'
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

describe('messageTurnId', () => {
  test('标准形状唯一', () => {
    expect(messageTurnId(SESSION, UUID)).toBe(`message:${SESSION}:${UUID}`)
  })
})

describe('parseTurnId', () => {
  test('解析标准 message 形状', () => {
    expect(parseTurnId(`message:${SESSION}:${UUID}`)).toEqual({ kind: 'message', sessionId: SESSION, messageUuid: UUID })
  })

  test('裸 uuid 视为 legacy（2026-11-24 之前的记录）', () => {
    expect(parseTurnId(UUID)).toEqual({ kind: 'legacy', messageUuid: UUID })
  })

  test('delegation / goal 只给出所有者，不伪造消息 uuid', () => {
    expect(parseTurnId('delegation:dep-1:turn-9')).toEqual({ kind: 'delegation', ownerId: 'dep-1' })
    expect(parseTurnId('delegation:dep-1')).toEqual({ kind: 'delegation', ownerId: 'dep-1' })
    expect(parseTurnId('goal:goal-1:run-1')).toEqual({ kind: 'goal', ownerId: 'goal-1' })
  })

  test('message 形状但 uuid 不是 uuid 时不给 messageUuid（避免误配）', () => {
    expect(parseTurnId(`message:${SESSION}:not-a-uuid`)).toEqual({ kind: 'message', sessionId: SESSION })
  })

  test('空值/不认识的形状一律 opaque，调用方必须显式拒绝', () => {
    expect(parseTurnId('')).toEqual({ kind: 'opaque' })
    expect(parseTurnId('capture-123')).toEqual({ kind: 'opaque' })
    expect(parseTurnId(':bad')).toEqual({ kind: 'opaque' })
  })
})

describe('turnIdCandidatesForMessage', () => {
  test('新形状在前，legacy 在后', () => {
    expect(turnIdCandidatesForMessage(SESSION, UUID)).toEqual([`message:${SESSION}:${UUID}`, UUID])
  })

  test('缺少会话或 uuid 时不产生候选，避免空匹配', () => {
    expect(turnIdCandidatesForMessage('', UUID)).toEqual([])
    expect(turnIdCandidatesForMessage(SESSION, '')).toEqual([])
  })

  test('候选集合可用于匹配两种历史记录', () => {
    const candidates = new Set(turnIdCandidatesForMessage(SESSION, UUID))
    expect(candidates.has(`message:${SESSION}:${UUID}`)).toBe(true)
    expect(candidates.has(UUID)).toBe(true)
    expect(candidates.has(`message:other:${UUID}`)).toBe(false)
  })
})

describe('turnIdBelongsToSession', () => {
  test('message 形状能判断归属，legacy 与其它形状无法判断', () => {
    expect(turnIdBelongsToSession(`message:${SESSION}:${UUID}`, SESSION)).toBe(true)
    expect(turnIdBelongsToSession(`message:other:${UUID}`, SESSION)).toBe(false)
    expect(turnIdBelongsToSession(UUID, SESSION)).toBeUndefined()
    expect(turnIdBelongsToSession('delegation:dep-1', SESSION)).toBeUndefined()
  })
})

describe('构造函数与解析对偶', () => {
  test('delegation / goal / delegation-return 都能被 parse 还原出所有者', () => {
    expect(parseTurnId(delegationTurnId('dep-1', 'turn-1'))).toEqual({ kind: 'delegation', ownerId: 'dep-1' })
    expect(parseTurnId(delegationTurnId('dep-1'))).toEqual({ kind: 'delegation', ownerId: 'dep-1' })
    expect(parseTurnId(goalTurnId('goal-1', 'run-1'))).toEqual({ kind: 'goal', ownerId: 'goal-1' })
    expect(parseTurnId(delegationReturnTurnId('parent-1', 'evt1,evt2'))).toEqual({ kind: 'delegation', ownerId: 'parent-1' })
  })

  test('message 构造被 parse 还原成含消息 uuid 的标准形状', () => {
    expect(parseTurnId(messageTurnId(SESSION, UUID))).toEqual({ kind: 'message', sessionId: SESSION, messageUuid: UUID })
  })
})
