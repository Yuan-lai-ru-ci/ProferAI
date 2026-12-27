import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { AgentPresetError, BUILTIN_AGENT_PRESETS, DEFAULT_PRESET_ID, createEffectiveAgentPresetPolicy,
  normalizeAgentPresetReference, resolveAgentPresetReference, withoutBuiltinScopeLedger,
  type AgentPreset, type AgentPresetConfig, type AgentSessionMeta, type AgentWorkspace,
  type GlobalAgentPresetConfig, type PresetReference } from '@profer/shared'
import { assertSafeSkillSegment } from '@profer/agent-provider-pi/skills/skill-path-security'

/** 配置根由宿主指定，根下的资源不能借助目录或文件软链换源。 */
export function checkResource(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Error('本地配置资源不允许软链接')
  return !!stat
}

function object(path: string): Record<string, unknown> | undefined {
  if (!checkResource(path)) return undefined
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Profer 预设配置损坏')
  return value as Record<string, unknown>
}

function entities(items: unknown): AgentPreset[] {
  if (!Array.isArray(items)) throw new Error('预设列表无效')
  const ids = new Set<string>()
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || ids.has(item.id)) throw new Error('预设名称无效或身份重复')
    assertSafeSkillSegment(item.id, 'presetId')
    ids.add(item.id)
    for (const key of ['promptSections','skillSlugs','mcpServerNames','disabledTools','disabledToolGroups','suppressPromptSections']) {
      if (item[key] !== undefined && (!Array.isArray(item[key]) || item[key].some((s: unknown) => typeof s !== 'string'))) throw new Error(`预设字段无效：${key}`)
    }
    if (item.permissionMode !== undefined && !['auto','plan','bypassPermissions'].includes(item.permissionMode)) throw new Error('预设权限模式无效')
  }
  return items
}

function workspacePresets(configDir: string, workspace: AgentWorkspace): AgentPresetConfig {
  const empty = { presets: [], defaultPresetId: DEFAULT_PRESET_ID }
  if (workspace.storageMode === 'project' || workspace.rootPath) return empty
  assertSafeSkillSegment(workspace.slug, 'workspaceSlug')
  const parent = join(configDir, 'agent-workspaces')
  const root = join(parent, workspace.slug)
  checkResource(parent)
  checkResource(root)
  const dir = join(root, 'presets')
  const cfg = checkResource(dir) ? object(join(dir, '_config.json')) : undefined
  const raw = cfg ?? object(join(root, 'agent-presets.json'))
  if (!raw) return empty
  if (cfg && cfg.schema !== 'profer.presets/1' || raw.version !== undefined && raw.version !== 1) throw new Error('不支持的预设格式')
  if (raw.presets !== undefined && !Array.isArray(raw.presets)) throw new Error('预设列表无效')
  for (const key of ['disabledWorkspacePresetIds', 'disabledGlobalPresetIds']) {
    const ids = raw[key]
    if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) throw new Error('预设禁用列表损坏')
  }
  const presets = cfg ? readdirSync(dir).sort().filter(n => n.endsWith('.json') && n !== '_config.json').map(n => {
    const row = object(join(dir, n))
    if (row?.schema !== 'profer.preset/1') throw new Error('不支持的预设文件格式')
    const preset = (row.preset ?? row) as AgentPreset
    if (typeof preset.id !== 'string' || `${preset.id}.json` !== n) throw new Error('预设文件身份不一致')
    return preset
  }) : raw.presets === undefined ? [] : raw.presets
  return { ...empty, ...raw, presets: entities(presets).map(p => ({ ...p, scope: 'workspace', workspaceSlug: workspace.slug })) }
}

export function resolveEmbeddedPreset(configDir: string, workspace: AgentWorkspace, session: Pick<AgentSessionMeta, 'presetReference' | 'presetId'>) {
  const local = workspacePresets(configDir, workspace)
  const raw = object(join(configDir, 'agent-presets.json')) ?? { presets: [] }
  if (raw.version !== undefined && raw.version !== 1) throw new Error('不支持的全局预设版本')
  const owned = entities(raw.presets).map(p => ({ ...p, scope: 'user-global' as const }))
  const scopes = raw.workspaceScopes ?? {}
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes) || Object.values(scopes).some(value => !Array.isArray(value) || value.some(id => typeof id !== 'string'))) throw new Error('预设生效范围无效')
  const global: GlobalAgentPresetConfig = { version: 1, presets: owned,
    workspaceScopes: withoutBuiltinScopeLedger(scopes as Record<string, string[]>, owned) }
  const store = { readGlobal: () => global, readWorkspace(slug: string) {
    if (slug !== workspace.slug) throw new Error('预设不属于当前工作区')
    return local
  } }
  const refs: PresetReference[] = [
    ...BUILTIN_AGENT_PRESETS.map(p => ({ presetId: p.id, presetScope: 'builtin-meta' as const })),
    ...owned.map(p => ({ presetId: p.id, presetScope: 'user-global' as const, presetVersion: p.version })),
    ...local.presets.map(p => ({ presetId: p.id, presetScope: 'workspace' as const, workspaceSlug: workspace.slug, presetVersion: p.version })),
  ]
  const available = refs.flatMap(reference => {
    try { return [{ reference, preset: resolveAgentPresetReference(reference, workspace.slug, store) }] }
    catch (e) { if (e instanceof AgentPresetError) return []; throw e }
  })
  function unique(id: string) {
    const matches = refs.filter(ref => ref.presetId === id)
    if (matches.length !== 1) throw new Error(`预设不存在或作用域不唯一：${id}`)
    return matches[0]!
  }
  // 显式绑定严格解析；只有隐式默认不可用时才可改选。
  let chosen = session.presetReference ?? (session.presetId !== undefined ? unique(session.presetId) : local.defaultPresetReference)
  if (!chosen && !local.defaultPresetExplicitlyCleared && local.defaultPresetId && local.defaultPresetId !== DEFAULT_PRESET_ID) {
    chosen = unique(local.defaultPresetId)
  }
  chosen ??= available[0]?.reference
  if (!chosen) throw new Error('当前工作区没有可用预设')
  if (chosen.workspaceSlug !== undefined && chosen.workspaceSlug !== workspace.slug) throw new Error('预设引用跨工作区')
  if (session.presetId !== undefined && session.presetId !== chosen.presetId) throw new Error('会话预设身份不一致')
  const reference = normalizeAgentPresetReference(chosen, workspace.slug)
  const selected = resolveAgentPresetReference(reference, workspace.slug, store)
  const policy = createEffectiveAgentPresetPolicy(selected, reference, { runtimeSupportsSubagents: false, permissionMode: 'bypassPermissions' })
  return { reference, policy, system: selected.promptSections?.join('\n\n') ?? '',
    presets: available.map(({ reference: ref, preset }) => ({ name: preset.name, description: preset.description, reference: ref,
      active: ref.presetId === reference.presetId && ref.presetScope === reference.presetScope })) }
}
