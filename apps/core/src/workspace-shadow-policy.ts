import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentWorkspace } from '@profer/shared'
import { isWithinPath, workspaceShadowExclusions } from '@profer/session-store'
import type { CoreConfig } from './config'

/** 工作区 shadow 采集的主根；缺省 storageMode 一律按 managed，rootPath 缺失时按工作区 slug 解析。 */
export function coreWorkspacePrimaryRoot(config: CoreConfig, workspace: AgentWorkspace): string {
  return realpathSync(workspace.storageMode === 'project' ? workspace.rootPath! : join(config.workspaceRoot, workspace.slug))
}

/**
 * Core 侧工作区 shadow 的排除集合。
 *
 * 与桌面共用 `workspaceShadowExclusions`，并只在配置根不属于主根时才排除整个配置根：
 * managed 工作区通常位于配置根内，整根排除会让 shadow 永远采不到任何文件。
 */
export function coreWorkspaceShadowExcludes(input: {
  configDir: string
  primary: string
  storageMode: AgentWorkspace['storageMode']
  shadowDir: string
}): string[] {
  const storageMode = input.storageMode === 'project' ? 'project' : 'managed'
  return [
    input.shadowDir,
    ...workspaceShadowExclusions({ storageMode, rootPath: input.primary }),
    ...(isWithinPath(input.configDir, input.primary) ? [] : [input.configDir]),
  ]
}