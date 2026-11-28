import { describe, expect, test } from 'bun:test'
import type { TerminalState } from '@profer/shared'
import type { TabItem } from '@/atoms/tab-atoms'
import { planTerminalTabsRestore } from './terminal-tab'

const terminal = (terminalId: string, sessionId: string): TerminalState => ({
  terminalId,
  sessionId,
  title: 'zsh',
  cwd: '/tmp',
  pid: 1,
})

const agentTab = (sessionId: string): TabItem => ({ id: sessionId, type: 'agent', sessionId, title: '会话' })

describe('渲染进程重载后恢复终端工作页', () => {
  test('把主进程仍在运行的终端补回所属会话的右栏工作页', () => {
    const tabs = [agentTab('s1')]
    const next = planTerminalTabsRestore(tabs, [terminal('t1', 's1')])
    const restored = next.find(tab => tab.type === 'terminal')
    expect(restored?.id).toBe('__terminal__:s1:t1')
    expect(restored?.terminalId).toBe('t1')
    expect(restored?.workSurface).toBe('right')
    expect(restored?.sessionId).toBe('s1')
  })

  test('已经存在的终端 Tab 不重复创建，无变化时返回原引用', () => {
    const once = planTerminalTabsRestore([agentTab('s1')], [terminal('t1', 's1')])
    const twice = planTerminalTabsRestore(once, [terminal('t1', 's1')])
    expect(twice).toBe(once)
    expect(once.filter(tab => tab.type === 'terminal')).toHaveLength(1)
  })

  test('主进程没有终端时不改动 Tab（冷启动路径）', () => {
    const tabs = [agentTab('s1')]
    expect(planTerminalTabsRestore(tabs, [])).toBe(tabs)
  })

  test('多个会话的终端各自挂回自己的会话', () => {
    const tabs = [agentTab('s1'), agentTab('s2')]
    const next = planTerminalTabsRestore(tabs, [terminal('t1', 's1'), terminal('t2', 's2')])
    expect(next.filter(tab => tab.type === 'terminal').map(tab => tab.id)).toEqual([
      '__terminal__:s1:t1',
      '__terminal__:s2:t2',
    ])
  })
})