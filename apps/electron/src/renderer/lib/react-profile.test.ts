import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore, getDefaultStore } from 'jotai'
import {
  REACT_PROFILE_ID,
  REACT_PROFILE_ENABLED,
  summarizeReactProfileCommits,
  type ReactProfileCommit,
} from './react-profile'
import { agentStreamingStatesAtom } from '@/atoms/agent-atoms'

function commit(actualDuration: number, phase: ReactProfileCommit['phase'] = 'update', id = REACT_PROFILE_ID): ReactProfileCommit {
  return { id, seq: 1, phase, actualDuration, baseDuration: actualDuration * 2, startTime: 0, commitTime: 0 }
}

describe('react-profile 默认关闭契约', () => {
  test('未设置 __proferReactProfileEnabled 时不暴露任何全局量', () => {
    expect(REACT_PROFILE_ENABLED).toBe(false)
    expect((globalThis as unknown as Record<string, unknown>).__proferReactProfile).toBeUndefined()
    expect((globalThis as unknown as Record<string, unknown>).__proferSimulateStream).toBeUndefined()
    expect((globalThis as unknown as Record<string, unknown>).__proferProfileStore).toBeUndefined()
  })
})

describe('react-profile 摘要聚合', () => {
  test('按 id 分组统计 count / 均值 / 分位数 / mount 与 update', () => {
    const commits: ReactProfileCommit[] = [
      commit(1, 'mount'),
      commit(2),
      commit(3),
      commit(4),
      commit(5),
      commit(100, 'nested-update', 'other'),
    ]
    const { commitCount, byId } = summarizeReactProfileCommits(commits)
    expect(commitCount).toBe(6)
    const main = byId[REACT_PROFILE_ID]!
    expect(main.count).toBe(5)
    expect(main.totalActualMs).toBe(15)
    expect(main.avgActualMs).toBe(3)
    expect(main.p50ActualMs).toBe(3)
    expect(main.p95ActualMs).toBe(5)
    expect(main.maxActualMs).toBe(5)
    expect(main.totalBaseMs).toBe(30)
    expect(main.mountCount).toBe(1)
    expect(main.updateCount).toBe(4)
    const other = byId['other']!
    expect(other.count).toBe(1)
    expect(other.mountCount).toBe(0)
    expect(other.updateCount).toBe(1)
  })

  test('空提交返回全零摘要', () => {
    const { commitCount, byId } = summarizeReactProfileCommits([])
    expect(commitCount).toBe(0)
    expect(byId).toEqual({})
  })
})

describe('react-profile 依赖的 jotai 垫片', () => {
  test('默认 store 可用，模拟流式写入的 AgentStreamState 形状可读回', () => {
    expect(getDefaultStore()).toBeTruthy()
    const store = createStore()
    store.set(agentStreamingStatesAtom, new Map([['s', { running: true, content: 'x', toolActivities: [] }]]))
    expect(store.get(agentStreamingStatesAtom).get('s')?.content).toBe('x')
    expect(renderToStaticMarkup(React.createElement(Provider, { store }, React.createElement('div', null, 'ok')))).toBe('<div>ok</div>')
  })
})
