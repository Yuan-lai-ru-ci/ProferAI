import { isEffectiveAgentPresetSkillAllowed, isEffectiveAgentPresetMcpServerAllowed, type AgentPreset, type EffectiveAgentPresetPolicy, type McpConnectionSnapshot, type PresetReference, type SkillMeta } from '@profer/shared'
import type { TerminalCatalog, TerminalChange } from './terminal'

/** 两端复用相同的安全投影：只带名称、状态、引用，不带渠道和工具配置。 */
export function terminalCatalog(input: {
  slug: string; active: PresetReference; policy: EffectiveAgentPresetPolicy
  presets: AgentPreset[]; skills: SkillMeta[]; models: TerminalCatalog['models']
  servers: Record<string, { enabled?: boolean; lastTestResult?: { tools?: { name: string }[] } }>
  snapshots: McpConnectionSnapshot[]
  thinking: TerminalCatalog['thinking']
  permission: TerminalCatalog['permission']
}): TerminalCatalog {
  const { slug, policy, active } = input
  return {
    thinking: input.thinking,
    permission: input.permission,
    models: input.models,
    presets: input.presets.filter(p => p.enabledInWorkspace !== false).map(p => {
      const scope = p.scope ?? (p.isBuiltin ? 'builtin-meta' : 'workspace')
      return { name: p.name, description: p.description,
        active: p.id === active.presetId && scope === active.presetScope,
        reference: { presetId: p.id, presetScope: scope, ...(scope === 'workspace' && { workspaceSlug: slug }), ...(p.version && { presetVersion: p.version }) } }
    }),
    skills: input.skills.filter(s => s.enabled && s.actualSource !== 'none' && isEffectiveAgentPresetSkillAllowed(policy, s.slug))
      .map(({ slug, name, description }) => ({ slug, name, description })),
    mcp: Object.entries(input.servers).filter(([name]) => isEffectiveAgentPresetMcpServerAllowed(policy, name)).map(([name, entry]) => {
      const connection = input.snapshots.find(s => s.workspaceSlug === slug && s.serverName === name)
      const enabled = entry.enabled !== false
      const status = !enabled ? '已禁用' : !connection ? '按需连接' : connection.externalStateStale ? '需要重启' : `已连接 · ${connection.toolCount} 个工具`
      return { name, enabled, status, tools: entry.lastTestResult?.tools?.map(t => t.name) }
    }),
  }
}

/** 只允许当前宿主返回的真实选项。不能把其他任意会话字段混入更新。 */
export function terminalSelection(catalog: TerminalCatalog, change: TerminalChange): TerminalChange {
  if ('presetReference' in change) {
    const ref = change.presetReference
    const row = catalog.presets.find(({ reference: item }) => item.presetId === ref.presetId && item.presetScope === ref.presetScope && item.workspaceSlug === ref.workspaceSlug && item.presetVersion === ref.presetVersion)
    if (row) return { presetReference: row.reference }
  } else if ('title' in change) {
    // 与 Core updateSessionMeta 同一口径：非空、不超 200 字符；首尾空白由宿主写入前裁掉。
    const title = change.title.trim()
    if (title && title.length <= 200) return { title }
  } else if ('openAIThinkingLevel' in change) {
    const level = change.openAIThinkingLevel ?? null
    if (level === null || catalog.thinking.options.includes(level)) return { openAIThinkingLevel: level }
  } else if ('permissionMode' in change) {
    // 只接受当前预设/父级上限允许的档位（options 由宿主按预设策略算好）。
    if (catalog.permission.options.includes(change.permissionMode)) return { permissionMode: change.permissionMode }
    throw new Error('当前预设或权限上限不允许此模式')
  } else if (catalog.models.some(m => m.channelId === change.channelId && m.modelId === change.modelId)) {
    return { channelId: change.channelId, modelId: change.modelId }
  }
  throw new Error('选项已失效，请重新选择')
}
