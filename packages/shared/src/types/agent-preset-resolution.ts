import { AgentPresetError, BUILTIN_AGENT_PRESETS, mergeAgentPreset, AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP } from './agent-preset'
import type { AgentPreset, AgentPresetConfig, GlobalAgentPresetConfig, PresetReference, AgentPresetSuppressKey } from './agent-preset'

/** 宿主只提供所属Core/工作区的数据，严格引用与继承规则由此唯一实现。 */
export interface PresetResolutionStore {
  readGlobal(): GlobalAgentPresetConfig
  readWorkspace(slug: string): Pick<AgentPresetConfig, 'presets' | 'disabledGlobalPresetIds' | 'disabledWorkspacePresetIds'>
}

/** 生效范围账本只属于用户全局预设：内置元预设的开关是每工作区禁用列表。
 * 历史写入的内置 ID 会让其他/新建工作区被隐式排除（新建会话报「已解除当前工作区生效范围」），读取时丢弃；
 * 同名全局预设确实存在时该 key 有主，保留。 */
export function withoutBuiltinScopeLedger(
  workspaceScopes: Record<string, unknown>,
  presets: readonly Pick<AgentPreset, 'id'>[],
): Record<string, string[]> {
  const builtinIds = new Set(BUILTIN_AGENT_PRESETS.map(preset => preset.id))
  const ownedIds = new Set(presets.map(preset => preset.id))
  return Object.fromEntries(
    Object.entries(workspaceScopes).filter(([id]) => !builtinIds.has(id) || ownedIds.has(id)),
  ) as Record<string, string[]>
}

export function normalizeAgentPresetReference(reference: PresetReference, contextWorkspaceSlug?: string): PresetReference {
  if (!reference || typeof reference.presetId !== 'string' || !reference.presetId.trim()) throw new AgentPresetError('PRESET_UNKNOWN_REFERENCE', '预设引用缺少有效 presetId')
  if (reference.presetVersion !== undefined && (typeof reference.presetVersion !== 'string' || !reference.presetVersion.trim() || reference.presetVersion.length > 512)) throw new AgentPresetError('PRESET_UNKNOWN_REFERENCE', '预设引用版本无效')
  if (!['builtin-meta', 'user-global', 'workspace'].includes(reference.presetScope)) throw new AgentPresetError('PRESET_UNKNOWN_REFERENCE', `未知预设作用域: ${String(reference.presetScope)}`)
  if (reference.presetScope === 'workspace') {
    const workspaceSlug = contextWorkspaceSlug || reference.workspaceSlug
    if (!workspaceSlug) throw new AgentPresetError('PRESET_WORKSPACE_REQUIRED', '工作区预设引用必须提供 workspaceSlug')
    return { ...reference, presetId: reference.presetId.trim(), workspaceSlug }
  }
  if (reference.workspaceSlug !== undefined) throw new AgentPresetError('PRESET_SCOPE_MISMATCH', '全局预设引用不得携带 workspaceSlug，请删除该字段或改用 workspace 作用域')
  return { ...reference, presetId: reference.presetId.trim() }
}

function suppressMapping(preset: AgentPreset): AgentPreset {
  const mapped = (preset.disabledToolGroups ?? []).map(group => AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP[group]).filter((key): key is AgentPresetSuppressKey => key !== undefined)
  const suppress = [...new Set([...(preset.suppressPromptSections ?? []), ...mapped])]
  return suppress.length ? { ...preset, suppressPromptSections: suppress } : preset
}

/** 提取自Electron resolvePresetReferenceInternal；未知引用不回退standard。 */
export function resolveAgentPresetReference(reference: PresetReference, contextWorkspaceSlug: string | undefined, store: PresetResolutionStore): AgentPreset {
  const resolve = (ref: PresetReference, context: string | undefined, visiting: Set<string>, enforceAvailability: boolean): AgentPreset => {
    const normalized = normalizeAgentPresetReference(ref, context)
    const identity = `${normalized.presetScope}:${normalized.workspaceSlug ?? ''}:${normalized.presetId}`
    if (visiting.has(identity)) throw new AgentPresetError('PRESET_INVALID_BASE', `检测到预设继承循环: ${identity}`, { identity })
    const next = new Set(visiting)
    next.add(identity)
    if (enforceAvailability && normalized.presetScope !== 'workspace' && context) {
      // 生效范围账本只描述 user-global 预设；内置元预设的开关是每个工作区的 disabledGlobalPresetIds。
      // 历史账本曾把内置 ID（standard/code/minimal）写进 workspaceScopes，若在这里对它生效，
      // 名单外的工作区（尤其新建工作区）会被判「已解除生效范围」，新建会话直接失败。
      const scopes = normalized.presetScope === 'user-global'
        ? store.readGlobal().workspaceScopes?.[normalized.presetId]
        : undefined
      if (scopes && !scopes.includes(context)) throw new AgentPresetError('PRESET_UNKNOWN_REFERENCE', `全局预设已解除当前工作区生效范围: ${normalized.presetId}`)
      if (store.readWorkspace(context).disabledGlobalPresetIds?.includes(normalized.presetId)) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在或已在当前工作区禁用: ${normalized.presetId}`)
    }
    if (enforceAvailability && normalized.presetScope === 'workspace' && store.readWorkspace(normalized.workspaceSlug!).disabledWorkspacePresetIds?.includes(normalized.presetId)) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在或已在当前工作区禁用: ${normalized.presetId}`)
    const candidates = normalized.presetScope === 'builtin-meta' ? BUILTIN_AGENT_PRESETS
      : normalized.presetScope === 'user-global' ? store.readGlobal().presets : store.readWorkspace(normalized.workspaceSlug!).presets
    const raw = candidates.find(preset => preset.id === normalized.presetId)
    if (!raw) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在: ${normalized.presetScope}/${normalized.presetId}`)
    if (raw.migrationStatus === 'invalid-base') throw new AgentPresetError('PRESET_INVALID_BASE', raw.migrationReason ?? `预设基座无效: ${normalized.presetId}`, { presetId: normalized.presetId })
    // presetVersion 是写入时的快照：用户/工作区预设严格比对（并发写入必须被发现）；
    // 内置元预设随应用升级改变版本，旧引用若按版本判失败，升级后工作区直接建不了会话，因此只认身份。
    if (normalized.presetScope !== 'builtin-meta' && normalized.presetVersion !== undefined && normalized.presetVersion !== raw.version) throw new AgentPresetError('PRESET_CONCURRENT_UPDATE', `预设版本已变化: ${normalized.presetId}`)
    const base = raw.basePresetReference ?? (raw.basePresetId ? { presetId: raw.basePresetId, presetScope: 'builtin-meta' as const } : undefined)
    return suppressMapping(base ? mergeAgentPreset(resolve(base, normalized.workspaceSlug, next, false), raw) : raw)
  }
  return resolve(reference, contextWorkspaceSlug, new Set(), true)
}

/** 只在新建派工时调用：不能把省略目标解释为选择父预设。 */
export function selectNewDelegationPreset(target: PresetReference | undefined, slug: string | undefined, store: PresetResolutionStore): PresetReference {
  if (target !== undefined) {
    if (target?.presetScope === 'workspace' && (!slug || target.workspaceSlug !== slug)) {
      throw new Error('目标工作区预设必须提供父工作区的 workspaceSlug')
    }
    const reference = normalizeAgentPresetReference(target, slug)
    if (reference.presetScope === 'workspace' && store.readWorkspace(slug!).disabledWorkspacePresetIds?.includes(reference.presetId)) {
      throw new Error(`目标预设已在当前工作区禁用: ${reference.presetId}`)
    }
    return reference // 调用方仍须严格解析版本与基座后才能创建。
  }
  const global = store.readGlobal(), local = slug ? store.readWorkspace(slug) : undefined
  const options: Array<{ name: string; presetReference: PresetReference }> = []
  const snapshot: PresetResolutionStore = { readGlobal: () => global, readWorkspace: key => key === slug && local ? local : store.readWorkspace(key) }
  const collect = (presets: AgentPreset[], presetScope: PresetReference['presetScope']) => {
    for (const preset of presets) {
      if (presetScope === 'workspace' && local?.disabledWorkspacePresetIds?.includes(preset.id)) continue
      const ref = { presetId: preset.id, presetScope, ...(presetScope === 'workspace' ? { workspaceSlug: slug } : {}), ...(preset.version ? { presetVersion: preset.version } : {}) }
      try { resolveAgentPresetReference(ref, slug, snapshot) }
      catch (error) { if (error instanceof AgentPresetError) continue; throw error }
      options.push({ name: preset.name, presetReference: ref })
    }
  }
  collect(BUILTIN_AGENT_PRESETS, 'builtin-meta')
  collect(global.presets, 'user-global')
  collect(local?.presets ?? [], 'workspace')
  if (!options.length) throw new Error('当前工作区没有可用于派工的预设')
  if (options.length > 1) throw new Error(`新建子会话必须按职责显式选择 presetReference（包括选用父预设）。可选预设：${JSON.stringify(options)}`)
  return options[0]!.presetReference
}
