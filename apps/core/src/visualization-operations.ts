import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AgentSessionMeta, VisualizationContext, VisualizationViewState } from '@profer/shared'
import {
  listVisualizations,
  readVisualization,
  readVisualizationViewState,
  saveVisualizationViewState,
} from '@profer/session-store/visualization-records'
import type { CoreResourceOperationContext } from './resource-paths'

export const CORE_VISUALIZATION_OPERATIONS = [
  'listVisualizations', 'readVisualization', 'readVisualizationViewState', 'saveVisualizationViewState',
] as const

/** 可视化存储根与桌面同构：`<configDir>/agent-visualizations/<sessionId>`，刻意在会话工作区之外。 */
export function coreVisualizationStorageDir(configDir: string, sessionId: string): string {
  return join(configDir, 'agent-visualizations', sessionId)
}

/**
 * 由 Core 会话解析可视化上下文：工作目录只作为源文件基准与授权根，
 * 存储根固定为 Core 配置目录下的会话专属目录。
 */
export function coreVisualizationContext(
  context: CoreResourceOperationContext,
  listSessions: () => readonly AgentSessionMeta[],
  sessionId: unknown,
): VisualizationContext {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error('INVALID_DOMAIN_REQUEST:可视化会话 ID 无效')
  const session = listSessions().find(item => item.id === sessionId)
  if (!session?.workspaceId) throw new Error('SESSION_NOT_FOUND')
  const workspace = context.workspaces.list().find(item => item.id === session.workspaceId)
  if (!workspace) throw new Error('SESSION_NOT_FOUND')
  const agentCwd = workspace.storageMode === 'project' ? workspace.rootPath : join(context.config.workspaceRoot, workspace.slug)
  if (!agentCwd || !isAbsolute(agentCwd) || !existsSync(agentCwd) || !statSync(agentCwd).isDirectory()) throw new Error('SESSION_NOT_FOUND')
  return { sessionId, agentCwd, storageDir: coreVisualizationStorageDir(context.config.configDir, sessionId), allowedRoots: [] }
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new Error(`INVALID_DOMAIN_REQUEST:${label}无效`)
  return value
}

/** 可视化领域读写；校验（id/revision/HTML/状态）由共享存储层负责。 */
export async function executeCoreVisualizationOperation(
  parts: { context: CoreResourceOperationContext; listSessions: () => readonly AgentSessionMeta[] },
  operation: string,
  args: unknown[],
): Promise<unknown> {
  const visualization = coreVisualizationContext(parts.context, parts.listSessions, args[0])
  try {
    switch (operation) {
      case 'listVisualizations': return await listVisualizations(visualization)
      case 'readVisualization': return await readVisualization(visualization, text(args[1], '可视化 id'), args[2] === undefined ? undefined : text(args[2], '可视化修订'))
      case 'readVisualizationViewState': return await readVisualizationViewState(visualization, text(args[1], '可视化 id'), text(args[2], '可视化修订'))
      case 'saveVisualizationViewState': {
        if (!args[3] || typeof args[3] !== 'object' || Array.isArray(args[3])) throw new Error('INVALID_DOMAIN_REQUEST:可视化状态参数非法')
        await saveVisualizationViewState(visualization, text(args[1], '可视化 id'), text(args[2], '可视化修订'), args[3] as VisualizationViewState)
        return
      }
      default: throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('INVALID_DOMAIN_REQUEST:') || message === 'UNSUPPORTED_DOMAIN_OPERATION' || message === 'SESSION_NOT_FOUND') throw error
    throw new Error(`VISUALIZATION_INVALID:${message || '可视化操作失败'}`)
  }
}
