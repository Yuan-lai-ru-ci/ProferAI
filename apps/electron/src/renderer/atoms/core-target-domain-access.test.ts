import { expect, test } from 'bun:test'
import type { CoreTargetsSnapshot } from '@/types/settings'
import { coreDomainAccess, coreDomainAccessBlocked, coreDomainAccessMessage } from './core-target-atoms'

function snapshot(overrides: Partial<{ status: CoreTargetsSnapshot['targets'][number]['status']; capabilities: string[]; executionOwner: 'core' | 'legacy'; currentId: string }> = {}): CoreTargetsSnapshot {
  const currentId = overrides.currentId ?? 'local'
  return {
    currentId,
    generation: 1,
    targets: [{
      id: currentId, name: '本机内核', kind: currentId === 'local' ? 'local' : 'remote',
      status: overrides.status ?? 'connected',
      // 本机目标默认由 Core 拥有业务数据；legacy 用例显式覆盖。
      ...(currentId === 'local' || overrides.executionOwner ? { executionOwner: overrides.executionOwner ?? 'core' } : {}),
      ...(overrides.capabilities ? { capabilities: overrides.capabilities } : {}),
    }],
  }
}

test('Given owner 本机连接广告领域操作 When 判定 Then 可用', () => {
  expect(coreDomainAccess(snapshot({ capabilities: ['domain.getWorkspaceMemorySummary.v1'] }), 'getWorkspaceMemorySummary')).toBe('available')
})

test('Given 配对连接只有只读领域操作 When 判定工作区记忆 Then 不可用而不是发请求', () => {
  expect(coreDomainAccess(snapshot({ currentId: 'paired', capabilities: ['domain.archivedCounts.v1'] }), 'getWorkspaceMemorySummary')).toBe('unsupported')
  expect(coreDomainAccessMessage('unsupported', '查看工作区记忆')).toContain('未向本设备开放')
})

test('Given 本机未连接 When 判定 Then 明确为未连接', () => {
  expect(coreDomainAccess(snapshot({ status: 'starting', capabilities: [] }), 'getWorkspaceMemorySummary')).toBe('disconnected')
  expect(coreDomainAccessMessage('disconnected', '查看工作区记忆')).toContain('未连接')
})

test('Given legacy 桌面执行链 When 判定 Then 不经过 Core', () => {
  expect(coreDomainAccess(snapshot({ executionOwner: 'legacy' }), 'getWorkspaceMemorySummary')).toBe('legacy')
})

test('Given 本地实现或已授权 When 判定阻断 Then 只有真正的不可用才阻断', () => {
  // legacy 由主进程直接实现，能力位为空不代表未授权。
  expect(coreDomainAccessBlocked('legacy')).toBe(false)
  expect(coreDomainAccessBlocked('available')).toBe(false)
  expect(coreDomainAccessBlocked('disconnected')).toBe(true)
  expect(coreDomainAccessBlocked('unsupported')).toBe(true)
})