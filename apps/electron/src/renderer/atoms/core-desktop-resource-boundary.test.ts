import { expect, test } from 'bun:test'
import { ownsCoreResources } from './core-target-atoms'
import { readSessionContextUsage } from '../components/agent/use-session-context-usage'

test('仅旧桌面允许桌面专属资源，Core 断连仍保持归属', () => {
  expect(ownsCoreResources({ currentId: 'local', generation: 0, targets: [] })).toBe(false)
  for (const status of ['connected', 'disconnected', 'error'] as const) {
    expect(ownsCoreResources({ currentId: 'local', generation: 1, targets: [{ id: 'local', name: 'Core', kind: 'local', status, capabilities: ['resources.manage'] }] })).toBe(true)
    expect(ownsCoreResources({ currentId: 'remote', generation: 1, targets: [] })).toBe(true)
  }
})

test('上下文读取在 IPC 失败时不发布匿名桌面替代值', async () => {
  // Core hook 的完整身份/路由边界由 use-session-context-usage.test.ts 执行；
  // 此处验证共用读取入口，不再把“禁止任何 Core 读取”的旧源码片段当合同。
  for (const synchronous of [false, true]) {
    const calls: string[] = [], published: unknown[] = []
    const stop = readSessionContextUsage('core:owner:session', id => {
      calls.push(id)
      if (synchronous) throw new Error('Core不可读')
      return Promise.reject(new Error('Core不可读'))
    }, value => published.push(value))
    await Promise.resolve(); await Promise.resolve()
    expect(calls).toEqual(['core:owner:session'])
    expect(published).toEqual([])
    stop()
  }
})

test('本机Core有会话归属但没有资源管理权限时绝不变成legacy', () => {
  for (const status of ['connected', 'disconnected', 'error'] as const) {
    expect(ownsCoreResources({ currentId: 'local', generation: 1, targets: [{ id: 'local', name: 'paired', kind: 'local', status, capabilities: ['sessions.read'] }] })).toBe(true)
  }
})
