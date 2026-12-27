import { readGlobalSkillDefinitions, readSkillSourceFiles } from '@profer/session-store/skill-sources'
import { resolveSkillSources } from '@profer/agent-provider-pi/skills/skill-resolution'
import { assertSafeSkillSegment } from '@profer/agent-provider-pi/skills/skill-path-security'
import { readSkillDescriptor } from '@profer/agent-provider-pi/skills/skill-manifest'
import type { CoreConfig } from './config'

export function readCoreGlobalSkillDefinitions(config: CoreConfig) {
  return readGlobalSkillDefinitions(config.configDir, assertSafeSkillSegment)
}

export function resolveCoreSkillSources(config: CoreConfig, workspaceConfigDir?: string) {
  return resolveSkillSources(readSkillSourceFiles(config.configDir, workspaceConfigDir, {
    assertSegment: assertSafeSkillSegment,
    describe: (path, slug) => readSkillDescriptor(path, slug).descriptor,
  }))
}
