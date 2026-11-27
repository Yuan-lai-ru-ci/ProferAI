/** Version marker makes resource:<operation> an exhaustive list, not optional hints. */
export const CORE_RESOURCE_OPERATIONS_CAPABILITY = 'resources.operations.v1'
export const coreResourceOperationCapability = (operation: string): string => `resource:${operation}`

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
