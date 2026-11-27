import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@profer/shared'
import { normalizeAgentRuntime } from '@profer/shared'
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

  test('缺失 agentRuntime 时补成规范值', () => {
    const result = normalizeSessionIndexData({ version: 1, sessions: [session()] })
    expect(result.index.sessions[0]?.agentRuntime).toBe(normalizeAgentRuntime(undefined))
  })

  test('无需改动的会话保持同一引用', () => {
    const clean = session({ agentRuntime: normalizeAgentRuntime(undefined) })
    const result = normalizeSessionIndexData({ version: 1, sessions: [clean] })
    expect(result.index.sessions[0]).toBe(clean)
  })

  test('保留文件顶层的其他字段', () => {
    const result = normalizeSessionIndexData({ version: 7, sessions: [] } as never)
    expect(result.index.version).toBe(7)
  })
})
