import { assertResourcePath, resourceText } from '@profer/session-store/resource-paths'
export { assertResourcePath, resourceObject, resourceText, readResourceObject } from '@profer/session-store/resource-paths'
import { existsSync, statSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import type { AgentWorkspace, PresetReference } from '@profer/shared'
import type { CoreConfig } from './config'
import type { PiMcpClientManager } from '@profer/agent-provider-pi/pi/mcp-tools'
import { assertSafeSkillSegment } from '@profer/agent-provider-pi/skills/skill-path-security'

export interface CoreResourceOperationContext {
  config: CoreConfig
  mcpManager?: PiMcpClientManager
  workspaces: { list(): AgentWorkspace[] }
  sessions?: { list(): Array<{ id: string; workspaceId?: string; presetId?: string; presetReference?: PresetReference }> }
  automations?: { list(): Array<{ id: string; workspaceId?: string; presetId?: string; presetReference?: PresetReference }> }
}
export interface CoreResourceOperationBody { operation: string; args: unknown[] }
export function coreWorkspaceDirectory(context: CoreResourceOperationContext, slug: unknown) {
  const key = resourceText(slug); assertSafeSkillSegment(key, 'workspaceSlug')
  const workspace = context.workspaces.list().find(item => item.slug === key)
  if (!workspace) throw new Error('Core资源所属工作区不存在')
  if (workspace.storageMode === 'project' && (!workspace.rootPath || !isAbsolute(workspace.rootPath))) throw new Error('Core项目根必须为绝对路径')
  const root = workspace.storageMode === 'project'
    ? resourceText(workspace.rootPath, 8192) : join(context.config.workspaceRoot, key)
  assertResourcePath(root)
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error('Core资源所属工作区目录不存在或不是目录')
  const directory = workspace.storageMode === 'project' ? join(root, '.profer') : root
  assertResourcePath(directory)
  return { workspace, directory }
}
