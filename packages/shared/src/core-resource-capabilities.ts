/** Version marker makes resource:<operation> an exhaustive list, not optional hints. */
export const CORE_RESOURCE_OPERATIONS_CAPABILITY = 'resources.operations.v1'
export const coreResourceOperationCapability = (operation: string): string => `resource:${operation}`

/** 领域操作能力位；与 Core 侧 `coreDomainCapability` 同一命名，桌面按它决定是否发起请求。 */
export const coreDomainOperationCapability = (operation: string): string => `domain.${operation}.v1`

/**
 * 当前连接是否被 Core 授权执行某领域操作。
 *
 * 与资源管理不同，领域操作没有统一版本标记：Core 只广告本连接可用的操作
 * （owner 全部、paired 只读 + 配置了档案密码后的档案读写）。渲染层据此在
 * 「配对连接 + 工作区记忆」这类组合上直接给出不可用说明，而不是发一个必然
 * 被主进程拒绝的请求。
 */
export function supportsCoreDomainOperation(capabilities: readonly string[] | undefined, operation: string): boolean {
  return Boolean(capabilities?.includes(coreDomainOperationCapability(operation)))
}

/** Known resource operations of pre-marker Core; new operations must be explicitly advertised. */
const LEGACY_CORE_RESOURCE_OPERATIONS = new Set([
  'getWorkspaceMcpConfig',
  'saveWorkspaceMcpConfig',
  'getWorkspaceCapabilities',
  'getAllWorkspaceSkills',
  'getWorkspaceSkillsDir',
  'getDefaultSkillSlugs',
  'createWorkspaceSkill',
  'deleteWorkspaceSkill',
  'toggleWorkspaceSkill',
  'resolveSkillCardReminder',
  'readWorkspaceSkillContent',
  'writeWorkspaceSkillContent',
  'readWorkspaceSkillCard',
  'writeWorkspaceSkillCard',
  'listSkillFiles',
  'readSkillFile',
  'writeSkillFile',
  'createSkillEntry',
  'deleteSkillEntry',
  'renameSkillEntry',
  'listAgentPresets',
  'listGlobalAgentPresets',
  'getDefaultPresetId',
  'setDefaultPresetId',
  'setDefaultPresetReference',
  'createAgentPreset',
  'copyAgentPreset',
  'updateAgentPreset',
  'deleteAgentPreset',
  'setWorkspacePresetEnabled',
  'getPresetReferenceReport',
  'copyPresetToWorkspace',
  'importPresetFromWorkspace',
  'promoteWorkspacePresetToGlobal',
  'enableGlobalPresetInWorkspace',
  'disableGlobalPresetInWorkspace',
  'getOtherWorkspacePresets',
  'probeMcpServer',
  'restartMcpServer',
  'listMcpConnectionSnapshots',
  'getOtherWorkspaceSkills',
  'importSkillFromWorkspace',
  'updateSkillFromSource',
  'promoteWorkspaceSkillToGlobal',
  'globalSkill.list',
  'globalSkill.read',
  'globalSkill.createUser',
  'globalSkill.save',
  'globalSkill.readCard',
  'globalSkill.writeCard',
  'globalSkill.getDeleteBlockers',
  'globalSkill.deleteUser',
  'globalSkill.copyToUser',
  'globalSkill.copyToWorkspace',
  'globalSkill.setEnabled',
  'globalSkill.getOverrides',
  'globalSkill.restore',
  'globalSkill.readWorkspaceCopy',
  'globalSkill.saveWorkspaceCopy',
])

/** Owner-only management permission and operation support are independent requirements. */
export function supportsCoreResourceOperation(capabilities: readonly string[] | undefined, operation: string): boolean {
  if (!capabilities?.includes('resources.manage')) return false
  return capabilities.includes(CORE_RESOURCE_OPERATIONS_CAPABILITY)
    ? capabilities.includes(coreResourceOperationCapability(operation))
    : LEGACY_CORE_RESOURCE_OPERATIONS.has(operation)
}

/** Business ownership survives losing management permission (e.g. paired identity). */
export function coreCapabilitiesOwnBusinessData(capabilities: readonly string[] | undefined): boolean {
  return Boolean(capabilities?.some(capability => capability === 'sessions.read' || capability === 'sessions.write' || capability === 'resources.manage'))
}
