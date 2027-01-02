import { withSession } from './embedded-concurrency'
import { randomUUID } from 'node:crypto'
import { discoverModels } from '@profer/core/discover-models'
import { terminalSelection, type TerminalCatalog, type TerminalHost } from '@profer/agent-host'
import { resolvePiReasoningCapability } from '@profer/agent-provider-pi/pi/model-registry'
import { codexCredential, type EmbeddedChannels } from './embedded-channels'
import { resolveEffectivePermissionMode, type AgentSessionMeta, type ChannelCreateInput } from '@profer/shared'
import type { ProferChannelConfig, ProferSessions } from './api'
import { createHistory } from './embedded-history'
import { supportedChannel, type createEmbeddedStore } from './embedded-store'
import { resolveEmbeddedPreset } from './embedded-presets'
import type { createEmbeddedResources } from './embedded-resources'

export function permissionCatalog(mode: NonNullable<AgentSessionMeta['permissionMode']>, ceiling: NonNullable<AgentSessionMeta['permissionMode']>) {
  const options: TerminalCatalog['permission']['options'] = ceiling === 'plan' ? ['plan']
    : ceiling === 'auto' ? ['auto', 'plan'] : ['auto', 'plan', 'bypassPermissions']
  return { mode, options }
}

export function terminalFeatures(configDir: string, channels: EmbeddedChannels, store: ReturnType<typeof createEmbeddedStore>,
  resources: ReturnType<typeof createEmbeddedResources>, busy: (id: string) => boolean, assertOpen: () => void) {
  function assertIdle(id: string) {
    assertOpen()
    if (busy(id) || history.editing.has(id)) throw new Error('会话正在执行或修改，请稍后再试')
  }
  const history = createHistory(configDir, store, assertIdle)
  const available = () => channels.read().filter(supportedChannel)
  const models = (rows = channels.read()) => rows.filter(supportedChannel).flatMap(c => (c.models ?? []).filter(m => m.enabled).map(m => ({ channelId: c.id, channelName: c.name, modelId: m.id, name: m.name })))
  function saveModel(id: string, selection: { channelId: string; modelId: string }) {
    if (!models().some(row => row.channelId === selection.channelId && row.modelId === selection.modelId)) throw new Error('选项已失效，请重新选择')
    store.port.updateMeta(id, { channelId: selection.channelId, modelId: selection.modelId, openAIThinkingLevel: null })
  }
  async function catalog(id: string): Promise<TerminalCatalog> {
    assertOpen()
    const { session, workspace, policy, mode, presets } = store.context(id)
    const channel = available().find(c => c.id === session.channelId)
    const capability = channel && session.modelId
      ? await resolvePiReasoningCapability(channel.provider, session.modelId, channel.baseUrl ?? channel.agentBaseUrl) : undefined
    return {
      presets,
      models: models(),
      thinking: { level: session.openAIThinkingLevel ?? null, options: [...(capability?.levels ?? [])] },
      permission: permissionCatalog(mode, policy.permissionMode),
      ...(mode === 'plan' ? { skills: [], mcp: [] } : await resources.catalog(workspace, policy)),
    }
  }
  const sessions: TerminalHost['sessions'] & ProferSessions = {
    ...store.sessions, catalog,
    async list() { assertOpen(); return store.list() },
    async configure(id, change, revision) {
      const selection = terminalSelection(await catalog(id), change)
      return withSession(configDir, id, async () => {
        assertIdle(id)
        const { session, workspace } = store.context(id)
        if (revision !== undefined && (session.revision ?? 0) !== revision) throw new Error('会话已更新，请重新选择')
        const patch: Partial<AgentSessionMeta> = { ...selection }
        if ('presetReference' in selection) {
          const { policy, reference } = resolveEmbeddedPreset(configDir, workspace, selection)
          patch.presetId = reference.presetId
          patch.presetReference = reference
          const requested = session.permissionMode === 'plan' || session.permissionMode === 'bypassPermissions'
            ? session.permissionMode
            : 'auto'
          patch.permissionMode = resolveEffectivePermissionMode(policy.permissionMode, requested)
        }
        if ('modelId' in selection) saveModel(id, selection)
        else store.port.updateMeta(id, patch)
        return (await store.sessions.get(id))!
      })
    },
    async restartMcp(id, name) {
      assertIdle(id)
      const { workspace, policy, mode } = store.context(id)
      if (mode === 'plan') throw new Error('计划模式下不启用 MCP')
      await resources.restart(workspace, policy, name)
    },
    fork: history.fork, rewind: history.rewind,
  }
  return {
    sessions, models, saveModel, assertIdle, editing: history.editing,
    channels: {
      discover: discoverModels,
      async list() {
        assertOpen()
        // 轮换前需要原地址和模型目录；只投影允许的字段，不返回凭据。
        return available().map(({ id, name, provider, models, enabled, agentRuntimes, baseUrl, credentialMode, apiProtocol, agentBaseUrl, confirmedPiAgentBaseUrl }) =>
          structuredClone({ id, name, provider, models, enabled, agentRuntimes, baseUrl, credentialMode, apiProtocol, agentBaseUrl, confirmedPiAgentBaseUrl }))
      },
      // CLI 在提交前通过 discover 验证新 Key 的模型目录，手动渠道无目录接口。
      async rotate(id: string, apiKey: string) {
        assertOpen()
        channels.update(rows => {
          const item = rows.find(c => c.id === id && c.provider !== 'openai-codex' && supportedChannel(c))
          if (!item) throw new Error('找不到可更新的 API Key 渠道')
          if (!supportedChannel({ ...item, apiKey: apiKey.trim() })) throw new Error('请提供有效的 API Key')
          item.apiKey = apiKey.trim()
        })
      },
      async add(input: ChannelCreateInput) {
        assertOpen()
        const item = { ...structuredClone(input), id: randomUUID() }
        if (item.provider === 'openai-codex' || !supportedChannel(item) || !item.models.some(m => m.enabled)) throw new Error('请提供有效的 API Key 渠道和模型')
        channels.update(rows => rows.push(item))
        return item.id
      },
      async saveCodex(channel: ProferChannelConfig) {
        assertOpen()
        const value = codexCredential(channel)
        if (!channel.id?.trim() || !value || channel.enabled === false || !channel.models?.some(m => m.enabled)) throw new Error('无效的 Codex 授权或模型')
        channels.update(rows => {
          if (rows.some(c => c.id === channel.id)) throw new Error('渠道 ID 已存在')
          rows.push({ ...structuredClone(channel), apiKey: '', codexOAuthCredentials: { ...value } })
        })
        return channel.id
      },
      async logoutCodex(id: string) {
        assertOpen()
        channels.update(rows => {
          const index = rows.findIndex(c => c.id === id && c.provider === 'openai-codex')
          if (index === -1) throw new Error('未找到本地 Codex 渠道')
          rows.splice(index, 1)
        })
      },
    },
  }
}
