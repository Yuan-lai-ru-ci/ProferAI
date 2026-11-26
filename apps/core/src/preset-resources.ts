import { globalConfig, preset as validatePreset } from './resource-preset-validation'
import { assertResourcePath } from './resource-paths'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import {
  AgentPresetError, BUILTIN_AGENT_PRESETS, DEFAULT_PRESET_ID, createEffectiveAgentPresetPolicy,
  resolveAgentPresetReference,
} from '@profer/shared'
import type { AgentPreset, AgentPresetConfig, AgentSessionMeta, AgentWorkspace, GlobalAgentPresetConfig, PresetReference } from '@profer/shared'
import type { CoreConfig } from './config'

function readObject(path: string): Record<string, unknown> | undefined {
  assertResourcePath(path)
  if (!existsSync(path)) return undefined
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Core资源配置格式错误：${path}`)
  return parsed as Record<string, unknown>
}

/** 只读Core资源边界；不迁移、不创建资源，不读取桌面或另一Core的全局目录。 */
export function corePresetStore(config: CoreConfig, workspace: AgentWorkspace | undefined) {
  if(workspace?.storageMode==='project' && (!workspace.rootPath || !isAbsolute(workspace.rootPath))) throw new Error('Core项目根必须为绝对路径')
  const configDir = workspace?.storageMode === 'project' && workspace.rootPath ? join(workspace.rootPath, '.profer')
    : workspace ? join(config.workspaceRoot, workspace.slug) : undefined
  const readWorkspace = (slug: string): AgentPresetConfig => {
    if (!workspace || slug !== workspace.slug || !configDir) throw new Error('预设引用不属于当前Core工作区')
    assertResourcePath(configDir)
    const directory = join(configDir, 'presets')
    const directoryConfig = readObject(join(directory, '_config.json'))
    const legacy = directoryConfig ?? readObject(join(configDir, 'agent-presets.json')) ?? {}
    if(legacy.version!==undefined && legacy.version!==1) throw new Error('Core不支持预设未来version')
    let presets: AgentPreset[]
    if (directoryConfig) {
      if (directoryConfig.schema !== 'profer.presets/1') throw new Error('Core不支持此预设目录schema')
      presets = readdirSync(directory).filter(file => file.endsWith('.json') && file !== '_config.json').sort().map(file => {
        const record = readObject(join(directory, file))!
        if (record.schema !== 'profer.preset/1') throw new Error('Core不支持此预设文件schema')
        const preset = (record.preset ?? record) as AgentPreset
        if (!preset.id || `${preset.id}.json` !== file) throw new Error('Core预设文件名与身份不一致')
        return preset
      })
    } else {
      if (legacy.presets !== undefined && !Array.isArray(legacy.presets)) throw new Error('Core预设列表格式错误')
      presets = (legacy.presets ?? []) as AgentPreset[]
    }
    presets = presets.map(validatePreset)
    if (presets.some(preset => !preset || typeof preset.id !== 'string' || typeof preset.name !== 'string')) throw new Error('Core预设条目无效')
    for (const key of ['disabledWorkspacePresetIds', 'disabledGlobalPresetIds']) if (legacy[key] !== undefined && (!Array.isArray(legacy[key]) || (legacy[key] as unknown[]).some(value => typeof value !== 'string'))) throw new Error('Core预设禁用列表损坏')
    // 身份消歧保留禁用实体；availability由共享resolver在选择明确scope后统一拒绝。
    return { ...legacy, presets: presets.map(preset => ({ ...preset, scope: 'workspace', workspaceSlug: slug })), defaultPresetId: String(legacy.defaultPresetId ?? DEFAULT_PRESET_ID) } as AgentPresetConfig
  }
  const readGlobal = (): GlobalAgentPresetConfig => {
    return globalConfig({ config })
  }
  return { readGlobal, readWorkspace, configDir }
}

export function resolveCorePreset(config: CoreConfig, session: AgentSessionMeta, workspace: AgentWorkspace | undefined) {
  if (session.workspaceId && !workspace) throw new Error('Core资源所属工作区不存在')
  const { readGlobal, readWorkspace, configDir } = corePresetStore(config, workspace)
  let reference = session.presetReference
  if (!reference && session.presetId) {
    reference = uniqueCorePresetReference(session.presetId, workspace?.slug, workspace ? readWorkspace(workspace.slug) : { presets: [], defaultPresetId: DEFAULT_PRESET_ID }, readGlobal())
  }
  if (!reference && workspace) {
    const workspaceConfig = readWorkspace(workspace.slug)
    reference = workspaceConfig.defaultPresetReference
    if (!reference && workspaceConfig.defaultPresetExplicitlyCleared) throw new Error('Core工作区默认预设已显式清空；请先选择预设')
    if (!reference && workspaceConfig.defaultPresetId) {
      reference = uniqueCorePresetReference(workspaceConfig.defaultPresetId, workspace.slug, workspaceConfig, readGlobal())
      // 未显式选择默认时 standard 只是隐式回退：它在本工作区被禁用或解除生效范围时改选首个可用预设，
      // 否则新建会话直接失败。显式默认与已绑定会话仍必须报错，不能悄悄换岗。
      if (workspaceConfig.defaultPresetId === DEFAULT_PRESET_ID) reference = availablePresetReference(reference, workspace.slug, workspaceConfig, readGlobal(), { readGlobal, readWorkspace }) ?? reference
    }
  }
  reference ??= { presetId: DEFAULT_PRESET_ID, presetScope: 'builtin-meta' }
  const preset = resolveAgentPresetReference(reference, workspace?.slug, { readGlobal, readWorkspace })
  const policy = createEffectiveAgentPresetPolicy(preset, reference, {
    permissionMode: session.permissionModeSource === 'user' ? undefined : session.permissionMode,
    userPermissionMode: session.permissionModeSource === 'user' ? session.permissionMode : undefined,
    runtimeSupportsSubagents: true,
  })
  return { preset, reference, policy, configDir }
}

/** 隐式默认不可用时按「内置 → 全局 → 工作区」顺序取首个可解析预设，与本地 manager 的默认回退一致。 */
function availablePresetReference(
  current: PresetReference, slug: string, config: AgentPresetConfig, global: GlobalAgentPresetConfig,
  store: { readGlobal: () => GlobalAgentPresetConfig; readWorkspace: (slug: string) => AgentPresetConfig },
): PresetReference | undefined {
  const resolves = (candidate: PresetReference): boolean => {
    try { resolveAgentPresetReference(candidate, slug, store); return true }
    catch (error) { if (error instanceof AgentPresetError) return false; throw error }
  }
  if (resolves(current)) return undefined
  const candidates: PresetReference[] = [
    ...BUILTIN_AGENT_PRESETS.map(item => ({ presetId: item.id, presetScope: 'builtin-meta' as const })),
    ...global.presets.map(item => ({ presetId: item.id, presetScope: 'user-global' as const })),
    ...config.presets.map(item => ({ presetId: item.id, presetScope: 'workspace' as const, workspaceSlug: slug })),
  ]
  return candidates.find(candidate => !(candidate.presetId === current.presetId && candidate.presetScope === current.presetScope) && resolves(candidate))
}

/** Legacy IDs remain readable only when all owned scopes identify exactly one entity.
 * Keep disabled candidates in the uniqueness check; runtime availability is resolved separately. */
export function uniqueCorePresetReference(id: string, slug: string | undefined, config: AgentPresetConfig, global: GlobalAgentPresetConfig): PresetReference {
  const candidates: PresetReference[] = []
  if (BUILTIN_AGENT_PRESETS.some(p => p.id === id)) candidates.push({ presetId: id, presetScope: 'builtin-meta' })
  if (slug && config.presets.some(p => p.id === id)) candidates.push({ presetId: id, presetScope: 'workspace', workspaceSlug: slug })
  if (global.presets.some(p => p.id === id)) candidates.push({ presetId: id, presetScope: 'user-global' })
  if (candidates.length > 1) throw new AgentPresetError('PRESET_SCOPE_MISMATCH', `Core预设ID存在多个作用域，请提供严格引用：${id}`)
  if (!candidates.length) throw new AgentPresetError('PRESET_NOT_FOUND', `Core预设不存在：${id}`)
  return candidates[0]!
}
