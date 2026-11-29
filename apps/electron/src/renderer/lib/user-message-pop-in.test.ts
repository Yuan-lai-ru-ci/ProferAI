import { beforeEach, describe, expect, it } from 'bun:test'
import {
  USER_MESSAGE_POP_IN_FRESH_MS,
  USER_MESSAGE_POP_IN_REPLAY_MS,
  markUserMessageEntering,
  resetUserMessagePopInState,
  resolveUserMessagePopIn,
} from './user-message-pop-in'

const NOW = 1_700_000_000_000

describe('resolveUserMessagePopIn', () => {
  beforeEach(() => {
    resetUserMessagePopInState()
  })

  it('登记过发送意图的消息必播，即便时间戳是旧的', () => {
    markUserMessageEntering('m-intent')
    expect(resolveUserMessagePopIn({
      id: 'm-intent',
      role: 'user',
      createdAt: NOW - 60_000,
      now: NOW,
    })).toBe('intent')
  })

  it('乐观气泡先上屏、落盘副本随后重新挂载：仍会重播（不被吞掉）', () => {
    markUserMessageEntering('uuid-1')
    expect(resolveUserMessagePopIn({ id: 'uuid-1', role: 'user', createdAt: NOW, now: NOW })).toBe('intent')
    // 落盘副本换了对象但 uuid 相同，整行重新挂载
    expect(resolveUserMessagePopIn({ id: 'uuid-1', role: 'user', createdAt: NOW, now: NOW + 300 })).toBe('replay')
  })

  it('重播窗口过期后不再重播', () => {
    markUserMessageEntering('uuid-2')
    expect(resolveUserMessagePopIn({ id: 'uuid-2', role: 'user', createdAt: NOW, now: NOW })).toBe('intent')
    expect(resolveUserMessagePopIn({
      id: 'uuid-2',
      role: 'user',
      createdAt: NOW,
      now: NOW + USER_MESSAGE_POP_IN_REPLAY_MS + 1,
    })).toBe('none')
  })

  it('没有意图但时间戳新鲜时兜底播放（另一窗口发出等情况）', () => {
    expect(resolveUserMessagePopIn({ id: 'm-fresh', role: 'user', createdAt: NOW - 200, now: NOW })).toBe('fresh')
    // 兜底命中的同样享受重播窗口
    expect(resolveUserMessagePopIn({ id: 'm-fresh', role: 'user', createdAt: NOW - 200, now: NOW + 500 })).toBe('replay')
  })

  it('历史消息既不播放也不记账', () => {
    const stale = NOW - USER_MESSAGE_POP_IN_FRESH_MS - 1
    expect(resolveUserMessagePopIn({ id: 'm-old', role: 'user', createdAt: stale, now: NOW })).toBe('none')
    expect(resolveUserMessagePopIn({ id: 'm-old', role: 'user', createdAt: stale, now: NOW })).toBe('none')
    // 之后即使登记了意图（例如重发），仍应播放
    markUserMessageEntering('m-old')
    expect(resolveUserMessagePopIn({ id: 'm-old', role: 'user', createdAt: stale, now: NOW })).toBe('intent')
  })

  it('assistant 消息不播放，且不会消耗登记过的意图', () => {
    markUserMessageEntering('shared-id')
    expect(resolveUserMessagePopIn({ id: 'shared-id', role: 'assistant', createdAt: NOW, now: NOW })).toBe('none')
    expect(resolveUserMessagePopIn({ id: 'shared-id', role: 'user', createdAt: NOW, now: NOW })).toBe('intent')
  })

  it('时间戳在未来（时钟异常）不播放', () => {
    expect(resolveUserMessagePopIn({ id: 'm-future', role: 'user', createdAt: NOW + 500, now: NOW })).toBe('none')
  })

  it('缺少 id 或创建时间时：无 id 不播放，无时间戳但有意图仍播放', () => {
    expect(resolveUserMessagePopIn({ id: undefined, role: 'user', createdAt: NOW, now: NOW })).toBe('none')
    expect(resolveUserMessagePopIn({ id: 'm-no-ts', role: 'user', createdAt: undefined, now: NOW })).toBe('none')
    markUserMessageEntering('m-no-ts')
    expect(resolveUserMessagePopIn({ id: 'm-no-ts', role: 'user', createdAt: undefined, now: NOW })).toBe('intent')
  })

  it('记录有上限：超出后最旧的记账会被淘汰（过期项优先清理）', () => {
    for (let i = 0; i < 301; i++) {
      expect(resolveUserMessagePopIn({ id: `id-${i}`, role: 'user', createdAt: NOW, now: NOW })).toBe('fresh')
    }
    // 最早的 id-0 记账已被淘汰：换成旧时间戳就能看出重播窗口也没了
    expect(resolveUserMessagePopIn({ id: 'id-0', role: 'user', createdAt: NOW - 60_000, now: NOW + 100 })).toBe('none')
    expect(resolveUserMessagePopIn({ id: 'id-300', role: 'user', createdAt: NOW, now: NOW + 100 })).toBe('replay')
  })

  it('未消费的意图有上限，最旧的会被丢弃', () => {
    for (let i = 0; i < 21; i++) markUserMessageEntering(`p-${i}`)
    // p-0 已被淘汰，只剩时间戳兜底（旧时间戳 → 不播放）
    expect(resolveUserMessagePopIn({ id: 'p-0', role: 'user', createdAt: NOW - 60_000, now: NOW })).toBe('none')
    expect(resolveUserMessagePopIn({ id: 'p-20', role: 'user', createdAt: NOW - 60_000, now: NOW })).toBe('intent')
  })
})
