import { expect, test } from 'bun:test'
import { coreCapabilitiesOwnBusinessData, supportsCoreResourceOperation } from './core-resource-capabilities'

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
