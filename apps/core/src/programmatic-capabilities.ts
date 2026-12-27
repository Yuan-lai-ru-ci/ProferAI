import { terminalCatalog, terminalSelection, type TerminalHost } from '@profer/agent-host'
import { isChannelEnabledForRuntime, PROFER_PERMISSION_MODE_ORDER, type AgentSessionMeta, type SkillMeta, type McpConnectionSnapshot, type AgentPreset, type McpServerRestartResult } from '@profer/shared'
import { resolvePiReasoningCapability } from '@profer/agent-provider-pi/pi/model-registry'
import type { CoreConfig } from './config'
import type { CoreAgentRuntime } from './runtime'
import { resolveCorePreset } from './preset-resources'
import { loadCoreMcpServers } from './mcp-resources'

export function programmaticCapabilities(runtime: CoreAgentRuntime, config: CoreConfig, ensureOpen: () => void): Pick<TerminalHost['sessions'], 'list'|'catalog'|'configure'|'restartMcp'|'fork'|'rewind'> {
  const call = <T>(operation: string, ...args: unknown[]) => runtime.resourceOperation({ operation, args }) as Promise<T>
  function context(id: string) {
    ensureOpen()
    const session = runtime.sessions.getMeta(id)
    const workspace = runtime.workspaces.list().find(w => w.id === session?.workspaceId)
    if (!session || !workspace) throw new Error('会话或工作区不存在')
    return { session, workspace, slug: workspace.slug }
  }
  async function catalog(id: string) {    const { session, workspace, slug } = context(id)
    const { reference, policy, configDir } = resolveCorePreset(config, session, workspace)
    const [presets, skills, snapshots] = await Promise.all([call<AgentPreset[]>('listAgentPresets', slug), call<SkillMeta[]>('getAllWorkspaceSkills', slug, true), call<McpConnectionSnapshot[]>('listMcpConnectionSnapshots')])
    const models = runtime.channels.filter(c => c.enabled !== false && isChannelEnabledForRuntime({ ...c, enabled: true }, 'pi')).flatMap(c => (c.models ?? []).filter(m => m.enabled).map(m => ({ channelId: c.id, channelName: c.name, name: m.name, modelId: m.id })))
    const servers = loadCoreMcpServers(configDir, workspace.storageMode === 'project', policy, { configDir: config.configDir, workspaceId: workspace.id })
    const channel = runtime.channels.find(c => c.id === (session.channelId ?? runtime.channels[0]?.id))
    const modelId = session.modelId ?? channel?.models?.find(m => m.enabled)?.id
    const capability = channel && modelId
      ? await resolvePiReasoningCapability(channel.provider, modelId, channel.baseUrl ?? channel.agentBaseUrl)
      : undefined
    const thinking = { level: session.openAIThinkingLevel ?? null, options: [...(capability?.levels ?? [])] }
    // 权限模式与桌面 PermissionModeSelector 同口径：菜单列出全部模式，真实上限由写入时 Core 校验。
    const permission = { mode: session.permissionMode, options: [...PROFER_PERMISSION_MODE_ORDER] }
    return terminalCatalog({ slug, active: reference, policy, presets, skills, models, servers, snapshots, thinking, permission })
  }
  // Pi 的 entry 绑定落在 assistant 消息上（piEntryBindings 键 = assistant uuid），分叉锚点必须用它。
  const assistantUuids = (id: string): string[] =>
    (runtime.sessions.readMessages(id) as { type?: string; uuid?: string }[])
      .filter(m => m.type === 'assistant' && typeof m.uuid === 'string' && m.uuid)
      .map(m => m.uuid!)
  return {
    async list() { ensureOpen(); return structuredClone(runtime.sessions.list().filter(s => !s.draft)) }, catalog,
    async configure(id, change) {
      const { session } = context(id)
      const patch = terminalSelection(await catalog(id), change)
      ensureOpen()
      return structuredClone(await runtime.updateSessionMeta(id, patch, session.revision ?? 0))
    },
    async restartMcp(id, name) {
      const { slug } = context(id)
      if (!(await catalog(id)).mcp.some(m => m.name === name && m.enabled)) throw new Error('当前预设未启用该服务')
      ensureOpen()
      const result = await call<McpServerRestartResult>('restartMcpServer', name, slug)
      if (!result.ok) throw new Error(result.message)
    },
    async fork(id, upToMessageUuid) {
      // 分叉走 Core 原生 fork 操作（修改历史需要 snapshot 修订号 + 同会话串行锁），与桌面 IPC 同一条路径。
      const { session } = context(id)
      const target = upToMessageUuid ?? assistantUuids(session.id).at(-1)
      if (!target) throw new Error('会话还没有可分叉的回复')
      ensureOpen()
      const snapshot = runtime.nativeOperations.snapshot(id)
      return structuredClone(await runtime.nativeOperations.operation(id, 'fork', { upToMessageUuid: target, revision: snapshot.revision })) as AgentSessionMeta
    },
    async rewind(id, assistantMessageUuid) {
      // 对话回退同样走 Core 原生操作（与桌面 REWIND_SESSION 同一路径）：
      // 带锤点→保留到该消息（inclusive）；不传→回到会话起点（清空整个对话）。
      context(id)
      ensureOpen()
      const result = await runtime.nativeOperations.operation(id, 'rewind', assistantMessageUuid ? { assistantMessageUuid } : {}) as { remainingMessages?: number }
      return { remainingMessages: result.remainingMessages ?? runtime.sessions.readMessages(id).length }
    },
  }
}
