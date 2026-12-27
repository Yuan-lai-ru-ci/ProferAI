import { createEffectiveAgentPresetPolicy, PROFER_PERMISSION_MODE_ORDER, isProferPermissionMode } from '@profer/shared'
import { terminalCatalog, terminalSelection, type TerminalHost } from '@profer/agent-host'
import { getAgentSessionMeta, updateAgentSessionMeta } from './agent-session-manager'
import { getAgentWorkspace, getAllWorkspaceSkills, getEffectiveWorkspaceMcpConfig } from './agent-workspace-manager'
import { listAgentPresets, resolveSessionPresetReference, resolvePresetReference, rebindAgentSessionPreset } from './agent-preset-manager'
import { isAgentSessionActive, prepareAgentSessionConfigurationChange } from './agent-service'
import { listSwitchableChannels } from './bridge-model-utils'
import { publishAgentSessionProjection, updateAgentSessionUiMeta } from './agent-session-ui-projection-publisher'
import { getVisibleChannelById } from './channel-manager'
import { resolvePiReasoningCapability } from './adapters/pi-model-registry'
import { forkAgentSession } from './agent-session-manager'
import { forkCoreNative, invokeCoreNative } from './core-native-routing'
import { legacyConversationRewind } from './agent-rewind-gateway'

export function terminalContext(id: string) {
  const session = getAgentSessionMeta(id)
  const space = session?.workspaceId && getAgentWorkspace(session.workspaceId)
  if (!session || !space || space.isDeleted) throw new Error('会话或工作区不存在')
  return { session, slug: space.slug }
}

export function desktopTerminalCapabilities(): Pick<TerminalHost['sessions'], 'configure'|'catalog'|'restartMcp'|'fork'|'rewind'> {
  async function catalog(id: string) {
    const { listMcpConnectionSnapshots } = await import('./adapters/pi-mcp-tools')
    const { session, slug } = terminalContext(id)
    const active = resolveSessionPresetReference(session, slug)
    if (!active) throw new Error('没有可用预设')
    const policy = createEffectiveAgentPresetPolicy(resolvePresetReference(active, slug), active)
    const models = listSwitchableChannels('pi').flatMap(c => c.models.filter(m => m.enabled).map(m => ({ channelId: c.id, channelName: c.name, modelId: m.id, name: m.name })))
    // 思考档位只取当前模型真实支持的集合（Pi reasoning profile / catalog），不编造完整七档。
    const channel = session.channelId ? getVisibleChannelById(session.channelId) : undefined
    const modelId = session.modelId ?? channel?.models.find(m => m.enabled)?.id
    const capability = channel && modelId
      ? await resolvePiReasoningCapability(channel.provider, modelId, channel.baseUrl, channel.apiProtocol)
      : undefined
    const thinking = { level: session.openAIThinkingLevel ?? null, options: [...(capability?.levels ?? [])] }
    // 与桌面 PermissionModeSelector 同口径：菜单列出全部模式，真实上限由写入时校验。
    const permission = { mode: session.permissionMode, options: [...PROFER_PERMISSION_MODE_ORDER] }
    return terminalCatalog({ slug, policy, active, models, presets: listAgentPresets(slug), skills: getAllWorkspaceSkills(slug, true), servers: getEffectiveWorkspaceMcpConfig(slug).servers, snapshots: listMcpConnectionSnapshots(), thinking, permission })
  }
  return {
    catalog,
    async configure(id, change, expectedRevision) {
      const revision = terminalContext(id).session.revision
      if (expectedRevision !== undefined && expectedRevision !== (revision ?? 0)) throw new Error('会话状态已变化，请重新选择')
      if (isAgentSessionActive(id)) throw new Error('请等待当前运行结束再切换')
      const selected = terminalSelection(await catalog(id), change)
      await prepareAgentSessionConfigurationChange(id)
      if (isAgentSessionActive(id) || terminalContext(id).session.revision !== revision) throw new Error('会话状态已变化，请重新选择')
      if ('presetReference' in selected) {
        const updated = rebindAgentSessionPreset(id, selected.presetReference)
        publishAgentSessionProjection(updated)
        return updated
      }
      // 终端改名与桌面 IPC 同口径：同时定稿锁定，自动命名窗口永久退让。
      if ('title' in selected) return updateAgentSessionUiMeta(id, { ...selected, titleLockedAt: Date.now() })
      // 权限模式：与 ipc UPDATE_SESSION_PERMISSION_MODE 同口径（标 user 来源，预设默认不再覆盖）。
      if ('permissionMode' in selected) {
        const updated = updateAgentSessionMeta(id, { permissionMode: selected.permissionMode, permissionModeSource: 'user' })
        publishAgentSessionProjection(updated)
        return updated
      }
      return updateAgentSessionUiMeta(id, selected)
    },
    async restartMcp(id, name) {
      const { restartMcpServer } = await import('./adapters/pi-mcp-tools')
      if (!(await catalog(id)).mcp.some(s => s.name === name && s.enabled)) throw new Error('当前预设未启用该服务')
      const result = await restartMcpServer(name, { workspaceSlug: terminalContext(id).slug })
      if (!result.ok) throw new Error(result.message)
    },
    async fork(id, upToMessageUuid) {
      // 与桌面 IPC 的 FORK_SESSION 同一条路由：优先 Core 原生 fork（带修订号），否则旧链 forkAgentSession。
      terminalContext(id)
      if (isAgentSessionActive(id)) throw new Error('会话正在运行，完成后再分叉')
      const input = { sessionId: id, ...(upToMessageUuid ? { upToMessageUuid } : {}) }
      const coreFork = await forkCoreNative(input)
      if (coreFork) return coreFork
      return forkAgentSession(input)
    },
    async rewind(id, assistantMessageUuid) {
      // 与桌面 IPC 的 REWIND_SESSION 同一条路由：Core 原生回退优先，否则旧链 legacyConversationRewind。
      terminalContext(id)
      if (isAgentSessionActive(id)) throw new Error('会话正在运行，请停止后再回退')
      const input = { sessionId: id, ...(assistantMessageUuid ? { assistantMessageUuid } : {}) }
      const core = await invokeCoreNative<{ remainingMessages?: number }>(id, 'rewind', input)
      if (core) return { remainingMessages: core.result.remainingMessages ?? 0 }
      const legacy = await legacyConversationRewind(input, { kind: 'desktop' })
      return { remainingMessages: legacy.conversation?.remainingMessages ?? 0 }
    },
  }
}
