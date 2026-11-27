import { DEFAULT_PRESET_ID } from '@profer/shared'
import type { AgentPreset, AgentPresetScope, PresetReference } from '@profer/shared'

export function getSelectablePresetScope(preset: AgentPreset): AgentPresetScope {
  return preset.scope ?? (preset.isBuiltin ? 'builtin-meta' : 'workspace')
}

export function referenceForSelectablePreset(preset: AgentPreset, workspaceSlug?: string): PresetReference {
  const presetScope = getSelectablePresetScope(preset)
  return {
    presetId: preset.id,
    presetScope,
    ...(presetScope === 'workspace' && (preset.workspaceSlug ?? workspaceSlug) ? { workspaceSlug: preset.workspaceSlug ?? workspaceSlug } : {}),
    // 内置元预设版本随应用升级变化；写入引用时只记身份，旧版本引用由匹配逻辑忽略版本。
    ...(presetScope !== 'builtin-meta' && preset.version !== undefined ? { presetVersion: preset.version } : {}),
  }
}

export function selectablePresetMatchesReference(
  preset: AgentPreset,
  reference: PresetReference | undefined,
  workspaceSlug?: string,
): boolean {
  if (!reference || preset.id !== reference.presetId || getSelectablePresetScope(preset) !== reference.presetScope) return false
  // 内置元预设的 presetVersion 是历史快照，应用升级会变化；用户/工作区预设仍严格比对版本。
  if (reference.presetScope !== 'builtin-meta' && reference.presetVersion !== undefined && reference.presetVersion !== preset.version) return false
  if (reference.presetScope !== 'workspace') return reference.workspaceSlug === undefined
  const candidateWorkspace = preset.workspaceSlug ?? workspaceSlug
  return Boolean(candidateWorkspace
    && reference.workspaceSlug === candidateWorkspace
    && (workspaceSlug === undefined || workspaceSlug === candidateWorkspace))
}

/** 停用或继承链无效的预设不进入任何选择入口。 */
export function selectableAgentPresets(presets: readonly AgentPreset[]): AgentPreset[] {
  return presets.filter((preset) => preset.enabledInWorkspace !== false && preset.migrationStatus !== 'invalid-base')
}

/** 显式引用优先；裸 ID 必须唯一，只有真正未绑定的旧数据保留 standard 默认。 */
export function resolveSelectableSessionPreset(
  presets: readonly AgentPreset[],
  presetId?: string,
  reference?: PresetReference,
  workspaceSlug?: string,
): AgentPreset | undefined {
  const matches = reference
    ? presets.filter(preset => selectablePresetMatchesReference(preset, reference, workspaceSlug))
    : presets.filter(preset => preset.id === (presetId ?? DEFAULT_PRESET_ID))
  if (matches.length !== 1) return undefined
  const match = selectableAgentPresets(matches)[0]
  if (match && getSelectablePresetScope(match) === 'workspace' && match.workspaceSlug !== undefined && workspaceSlug !== undefined && match.workspaceSlug !== workspaceSlug) return undefined
  return match
}

/** 加载中、加载失败、空目录和无效引用都不可发送。 */
export function requiresSessionPresetSelection(loaded: boolean, preset: AgentPreset | undefined): boolean {
  return !loaded || !preset
}

export function isLegacyUnsetPreset(presetId?: string, reference?: PresetReference): boolean {
  return presetId === undefined && reference === undefined
}

/** 作用域/工作区/版本共同决定 React key，不能用裸 ID。 */
export function selectablePresetKey(preset: AgentPreset, workspaceSlug?: string): string {
  const reference = referenceForSelectablePreset(preset, workspaceSlug)
  return JSON.stringify([reference.presetScope, reference.workspaceSlug, reference.presetId, reference.presetVersion])
}
