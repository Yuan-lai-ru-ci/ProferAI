import { expect, test } from 'bun:test'
import { coreCapabilitiesOwnBusinessData, coreDomainOperationCapability, supportsCoreDomainOperation, supportsCoreResourceOperation } from './core-resource-capabilities'

test('领域操作能力位与 Core 侧命名一致，只按广告名单放行', () => {
  expect(coreDomainOperationCapability('getWorkspaceMemorySummary')).toBe('domain.getWorkspaceMemorySummary.v1')
  expect(supportsCoreDomainOperation(['domain.getWorkspaceMemorySummary.v1'], 'getWorkspaceMemorySummary')).toBe(true)
  // 配对连接只广告只读操作：工作区记忆不在其中。
  expect(supportsCoreDomainOperation(['domain.archivedCounts.v1'], 'getWorkspaceMemorySummary')).toBe(false)
  expect(supportsCoreDomainOperation(undefined, 'getWorkspaceMemorySummary')).toBe(false)
})

test('legacy只放行已知旧操作；marker存在时名单严格且仍需要owner管理权限', () => {
  expect(supportsCoreResourceOperation(['resources.manage'], 'getWorkspaceMcpConfig')).toBe(true)
  for (const operation of ['invented', 'importAgentPresets', 'exportAgentPresets', 'listGlobalMcpServers', 'saveMasterSkill']) {
    expect(supportsCoreResourceOperation(['resources.manage'], operation)).toBe(false)
    expect(supportsCoreResourceOperation(['resources.manage', `resource:${operation}`], operation)).toBe(false)
    expect(supportsCoreResourceOperation(['resources.manage', 'resources.operations.v1'], operation)).toBe(false)
    expect(supportsCoreResourceOperation(['resources.manage', 'resources.operations.v1', `resource:${operation}`], operation)).toBe(true)
    expect(supportsCoreResourceOperation(['sessions.read', 'resources.operations.v1', `resource:${operation}`], operation)).toBe(false)
  }
})
test('业务归属不依赖资源权限', () => {
  expect(coreCapabilitiesOwnBusinessData(['sessions.read'])).toBe(true)
  expect(coreCapabilitiesOwnBusinessData(['sessions.write'])).toBe(true)
  expect(coreCapabilitiesOwnBusinessData(['resources.manage'])).toBe(true)
  expect(coreCapabilitiesOwnBusinessData([])).toBe(false)
})
