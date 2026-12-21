import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@profer/shared'
import { normalizeSessionIndexData } from './index-normalize'

function session(overrides: Record<string, unknown> = {}): AgentSessionMeta {
  return { id: 's1', title: 't', createdAt: 1, updatedAt: 1, ...overrides } as unknown as AgentSessionMeta
}

describe('会话索引归一', () => {
  test('文件缺失或损坏（null）返回空索引', () => {
    expect(normalizeSessionIndexData(null)).toEqual({
      index: { version: 1, sessions: [] },
    })
  })

  test('sessions 不是数组时按空列表处理', () => {
    const result = normalizeSessionIndexData({ version: 1, sessions: 'bad' } as never)
    expect(result.index.sessions).toEqual([])
  })

  test('缺失 agentRuntime 保持缺省，不套用新建默认值 Pi', () => {
    const result = normalizeSessionIndexData({ version: 1, sessions: [session()] })
    expect(Object.prototype.hasOwnProperty.call(result.index.sessions[0]!, 'agentRuntime')).toBe(false)
    expect(result.index.sessions[0]?.agentRuntime).toBeUndefined()
  })

  test('未知/非字符串 agentRuntime 原样保留，不被改写成 Pi 或 Claude', () => {
    for (const raw of ['legacy-engine', '', null, 0]) {
      const original = session({ agentRuntime: raw })
      const result = normalizeSessionIndexData({ version: 1, sessions: [original] })
      expect(result.index.sessions[0]).toBe(original)
      expect(result.index.sessions[0]?.agentRuntime as unknown).toBe(raw)
    }
  })

  test('显式 claude / pi 原样保留，引用不变', () => {
    const claude = session({ id: 'c', agentRuntime: 'claude' })
    const pi = session({ id: 'p', agentRuntime: 'pi' })
    const result = normalizeSessionIndexData({ version: 1, sessions: [claude, pi] })
    expect(result.index.sessions[0]).toBe(claude)
    expect(result.index.sessions[1]).toBe(pi)
    expect(result.index.sessions.map(item => item.agentRuntime)).toEqual(['claude', 'pi'])
  })

  test('保留文件顶层的其他字段', () => {
    const result = normalizeSessionIndexData({ version: 7, sessions: [] } as never)
    expect(result.index.version).toBe(7)
  })
})
