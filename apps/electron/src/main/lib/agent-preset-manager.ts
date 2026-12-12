/**
 * Agent Preset 管理服务（工作区级）
 *
 * 管理 Agent 预设配置，存储在每个工作区的 agent-presets.json
 * （~/.profer/agent-workspaces/{slug}/agent-presets.json，与 mcp.json 同构）。
 *
 * 内置预设（standard/code/minimal）以源码为准、不可改删，对所有工作区恒可见；
 * 配置文件存该工作区的 defaultPresetId + 自定义预设数组。
 * 无工作区（workspaceSlug 为空）时仅提供内置三预设，默认 standard，自定义 CRUD 拒绝。
 */

import { existsSync, readFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import {
  createEffectiveAgentPresetPolicy,
  AGENT_PRESET_SUPPRESS_KEYS,
  AGENT_PRESET_TOOL_GROUPS,
  AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP,
  AGENT_PRESET_TOOL_NAMES,
  BUILTIN_AGENT_PRESETS,
  DEFAULT_PRESET_ID,
  PROFER_PERMISSION_MODES,
  mergeAgentPreset,
  normalizeAgentPresetReference,
  selectNewDelegationPreset,
  resolveAgentPresetReference,
  toAgentPresetExportEntry,
} from '@profer/shared'
import type {
  AgentEffort,
  AgentPreset,
  AgentPresetConfig,
  AgentPresetCreateInput,
  AgentPresetExportEntry,
  AgentPresetExportFile,
  AgentPresetImportResult,
  AgentPresetSuppressKey,
  AgentPresetToolGroup,
  AgentPresetUpdateInput,
  ProferPermissionMode,
  AgentSessionMeta,
  Automation,
} from '@profer/shared'
import { getAgentPresetMigrationPath, getGlobalAgentPresetsPath, getWorkspaceAgentPresetsPath, getAgentWorkspacesIndexPath, getAgentSessionsIndexPath, getAutomationsPath } from './config-paths'
import { writeJsonFileAtomic, readJsonFileSafe } from './safe-file'
import {
  getPresetStorageMode,
  presetStore,
  withPresetScope,
  __resetPresetStoreBaseDirForTest,
  __setPresetStoreBaseDirForTest,
} from './preset-store'
import type { PresetStoreDiagnostic } from './preset-store'
import { AgentPresetError } from '@profer/shared'
import type { AgentPresetScope, PresetReference, PresetReferenceReport, PresetScopeRebindResult, PresetWorkspaceReference, GlobalAgentPresetConfig } from '@profer/shared'

// ============================================================
// 测试替身：允许测试把真实 ~/.profer 路径替换成临时基础目录
// ============================================================

let testBaseDirOverride: string | null = null
let testWorkspaceSlugs: string[] | null = null

/** 测试用：覆盖预设配置基础目录（真实路径 = baseDir/{slug}/agent-presets.json） */
export function __setAgentPresetsBaseDirForTest(path: string): void {
  testBaseDirOverride = path
  __setPresetStoreBaseDirForTest(path)
}

/** 测试用：恢复真实路径 */
export function __resetAgentPresetsBaseDirForTest(): void {
  testBaseDirOverride = null
  testWorkspaceSlugs = null
  __resetPresetStoreBaseDirForTest()
}

/** 测试用：让迁移覆盖临时目录中的指定工作区；生产代码从工作区索引读取。 */
export function __setAgentPresetMigrationWorkspacesForTest(slugs: string[]): void {
  testWorkspaceSlugs = [...new Set(slugs)]
}

/** 兼容旧测试替身命名（deprecated，请用 __setAgentPresetsBaseDirForTest） */
export function __setAgentPresetsConfigPathForTest(path: string): void {
  testBaseDirOverride = path
  __setPresetStoreBaseDirForTest(path)
}

export function __resetAgentPresetsConfigPathForTest(): void {
  testBaseDirOverride = null
  testWorkspaceSlugs = null
  __resetPresetStoreBaseDirForTest()
}

function getConfigFilePath(workspaceSlug: string | undefined): string | null {
  if (!workspaceSlug) return null
  return testBaseDirOverride
    ? join(testBaseDirOverride, workspaceSlug, 'agent-presets.json')
    : getWorkspaceAgentPresetsPath(workspaceSlug)
}

function getGlobalConfigFilePath(): string {
  return testBaseDirOverride ? join(testBaseDirOverride, 'agent-presets.json') : getGlobalAgentPresetsPath()
}

function getMigrationIndexPath(getPath: () => string, filename: string): string {
  return testBaseDirOverride ? join(testBaseDirOverride, filename) : getPath()
}

function listManagedWorkspaces(): Array<{ id: string; slug: string; name: string }> {
  if (testWorkspaceSlugs) return testWorkspaceSlugs.map((slug) => ({ id: slug, slug, name: slug }))
  return (require('./agent-workspace-manager') as typeof import('./agent-workspace-manager'))
    .listAgentWorkspaces()
    .filter((workspace) => !workspace.isDeleted)
    .map((workspace) => ({ id: workspace.id, slug: workspace.slug, name: workspace.name }))
}

function getMigrationWorkspaces(): Array<{ id: string; slug: string; name: string }> {
  return listManagedWorkspaces()
}

function backupPresetMigrationFile(filePath: string, workspaceSlug: string, startedAt: string): void {
  const backupDir = join(dirname(filePath), '.migration-backup')
  const backupPath = join(backupDir, `preset-system-${startedAt.replace(/[:.]/g, '-')}.json`)
  if (!existsSync(backupPath)) {
    mkdirSync(backupDir, { recursive: true })
    copyFileSync(filePath, backupPath)
  }
  void workspaceSlug
}

function presetScopeOf(preset: AgentPreset, fallback: AgentPresetScope): AgentPresetScope {
  return preset.scope ?? fallback
}

function withScope(preset: AgentPreset, scope: AgentPresetScope, workspaceSlug?: string): AgentPreset {
  return withPresetScope(preset, scope, workspaceSlug)
}

// ============================================================
// 配置读写
// ============================================================

/** 默认配置；兼容旧版本与新工作区均使用 standard，用户可主动清除。 */
function getDefaultConfig(_workspaceSlug?: string): AgentPresetConfig {
  return { presets: [], defaultPresetId: DEFAULT_PRESET_ID, defaultPresetReference: { presetId: DEFAULT_PRESET_ID, presetScope: 'builtin-meta' }, disabledGlobalPresetIds: [], disabledWorkspacePresetIds: [] }
}

function getDefaultGlobalConfig(): GlobalAgentPresetConfig {
  return { version: 1, presets: [], workspaceScopes: {} }
}

function readGlobalConfig(): GlobalAgentPresetConfig {
  const data = readJsonFileSafe<Partial<GlobalAgentPresetConfig>>(getGlobalConfigFilePath())
  if (!data || !Array.isArray(data.presets)) return getDefaultGlobalConfig()
  const workspaceScopes = data.workspaceScopes && typeof data.workspaceScopes === 'object'
    ? Object.fromEntries(Object.entries(data.workspaceScopes).map(([presetId, slugs]) => [presetId, Array.isArray(slugs) ? slugs.filter((slug): slug is string => typeof slug === 'string' && slug.trim().length > 0) : []]))
    : {}
  return { version: 1, presets: data.presets.map((preset) => withScope(preset, 'user-global')), workspaceScopes }
}

function writeGlobalConfig(config: GlobalAgentPresetConfig): void {
  mkdirSync(dirname(getGlobalConfigFilePath()), { recursive: true })
  try {
    writeJsonFileAtomic(getGlobalConfigFilePath(), config)
  } catch (error) {
    throw new AgentPresetError('PRESET_WRITE_FAILED', `全局预设写入失败: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 读取工作区配置；无工作区返回默认配置 */
function readConfig(workspaceSlug: string | undefined): AgentPresetConfig {
  if (!workspaceSlug) return getDefaultConfig()

  try {
    // 存储细节（单文件 / presets 目录、旧格式兼容、逐文件容错、脏数据清洗）全部下沉到 PresetStore。
    // 这里只保留「默认引用解析」——它依赖全局预设配置，属于 manager 的职责。
    const data = presetStore.readConfig(workspaceSlug)
    const presets = data.presets
    // 规范化：允许空默认值；优先使用仍在当前工作区生效的稳定引用。
    // 旧版本可能留下 defaultPresetId=standard，但 defaultPresetReference 已指向用户全局预设；
    // 以 ID 优先会把已解除范围的 standard 再次带入 runtime，最终触发作用域错误。
    const globalConfig = readGlobalConfig()
    const disabledGlobalPresetIds = data.disabledGlobalPresetIds ?? []
    const disabledWorkspacePresetIds = data.disabledWorkspacePresetIds ?? []
    // 作用域账本只描述用户全局预设；内置元预设的开关是工作区禁用列表（与共享解析器同一口径）。
    const isUserGlobalPresetEnabled = (presetId: string): boolean => {
      if (disabledGlobalPresetIds.includes(presetId)) return false
      const scopes = globalConfig.workspaceScopes?.[presetId]
      return scopes === undefined || Boolean(workspaceSlug && scopes.includes(workspaceSlug))
    }
    const isBuiltinPresetEnabled = (presetId: string): boolean => !disabledGlobalPresetIds.includes(presetId)
    const resolveDefaultReference = (reference: unknown): PresetReference | undefined => {
      if (!reference || typeof reference !== 'object') return undefined
      const candidate = reference as Partial<PresetReference>
      if (typeof candidate.presetId !== 'string' || !candidate.presetId.trim()) return undefined
      if (!['builtin-meta', 'user-global', 'workspace'].includes(String(candidate.presetScope))) return undefined
      const presetId = candidate.presetId.trim()
      if (candidate.presetScope === 'builtin-meta') {
        if (!BUILTIN_AGENT_PRESETS.some((preset) => preset.id === presetId) || !isBuiltinPresetEnabled(presetId)) return undefined
        return { presetId, presetScope: 'builtin-meta' }
      }
      if (candidate.presetScope === 'user-global') {
        const preset = globalConfig.presets.find((item) => item.id === presetId)
        if (!preset || !isUserGlobalPresetEnabled(presetId)) return undefined
        return { presetId, presetScope: 'user-global', ...(candidate.presetVersion ? { presetVersion: candidate.presetVersion } : {}) }
      }
      if (!workspaceSlug || candidate.workspaceSlug !== undefined && candidate.workspaceSlug !== workspaceSlug) return undefined
      if (!presets.some((preset) => preset.id === presetId) || disabledWorkspacePresetIds.includes(presetId)) return undefined
      return { presetId, presetScope: 'workspace', workspaceSlug, ...(candidate.presetVersion ? { presetVersion: candidate.presetVersion } : {}) }
    }
    const referenceFromId = (presetId: string): PresetReference | undefined => {
      if (BUILTIN_AGENT_PRESETS.some((preset) => preset.id === presetId) && isBuiltinPresetEnabled(presetId)) {
        return { presetId, presetScope: 'builtin-meta' }
      }
      if (globalConfig.presets.some((preset) => preset.id === presetId) && isUserGlobalPresetEnabled(presetId)) {
        return { presetId, presetScope: 'user-global' }
      }
      if (presets.some((preset) => preset.id === presetId) && !disabledWorkspacePresetIds.includes(presetId)) {
        return { presetId, presetScope: 'workspace', workspaceSlug }
      }
      return undefined
    }
    const configuredReference = resolveDefaultReference(data.defaultPresetReference)
    const rawDefault = typeof data.defaultPresetId === 'string' ? data.defaultPresetId.trim() : (data.defaultPresetExplicitlyCleared ? '' : DEFAULT_PRESET_ID)
    const rawDefaultReference = rawDefault ? referenceFromId(rawDefault) : undefined
    const fallbackReference = data.defaultPresetExplicitlyCleared
      ? undefined
      : configuredReference ?? rawDefaultReference ?? [
          ...BUILTIN_AGENT_PRESETS.map((preset) => preset.id),
          ...globalConfig.presets.map((preset) => preset.id),
          ...presets.map((preset) => preset.id),
        ].map((presetId) => referenceFromId(presetId)).find((reference): reference is PresetReference => reference !== undefined)
    const defaultPresetReference = fallbackReference
    const defaultPresetId = defaultPresetReference?.presetId ?? ''

    return { presets, defaultPresetId, ...(defaultPresetReference ? { defaultPresetReference } : {}), ...(data.defaultPresetExplicitlyCleared ? { defaultPresetExplicitlyCleared: true } : {}), disabledGlobalPresetIds, disabledWorkspacePresetIds }
  } catch (error) {
    console.error('[Agent 预设] 读取配置失败:', error)
    return getDefaultConfig()
  }
}

/** 写入工作区配置文件；无工作区拒绝。project 模式由 PresetStore 拆分到 `presets/` 目录 */
function writeConfig(workspaceSlug: string | undefined, config: AgentPresetConfig): void {
  if (!workspaceSlug) throw new AgentPresetError('PRESET_WORKSPACE_REQUIRED', '预设管理需要工作区')
  presetStore.writeConfig(workspaceSlug, config)
}

// ============================================================
// 查询 API
// ============================================================

/**
 * 只读诊断：存储问题（非法文件 / 未知 schema / 遗留单文件）+ 引用一致性。
 *
 * 只供 UI / IPC 展示，不影响运行时裁剪与保存结果（A14：白名单原样保留）。
 */
export function listAgentPresetDiagnostics(workspaceSlug: string | undefined): PresetStoreDiagnostic[] {
  if (!workspaceSlug) return []
  return presetStore.listDiagnostics(workspaceSlug)
}

/**
 * 列出指定工作区的全部可用预设：内置在前，自定义在后。
 * 内置预设始终以源码为准（与 system-prompt-manager 对齐）；无工作区时仅内置。
 */
export function listAgentPresets(workspaceSlug?: string, includeInactiveGlobal = false): AgentPreset[] {
  const workspaceConfig = readConfig(workspaceSlug)
  const globalPresets = readGlobalConfig().presets
  // 内置遮蔽规则：用户数据不允许占用内置 ID（过滤残留，但不覆盖用户数据）。
  const globals = globalPresets.filter((p) => !BUILTIN_AGENT_PRESETS.some((b) => b.id === p.id))
  const workspacePresets = workspaceConfig.presets.filter((p) => !BUILTIN_AGENT_PRESETS.some((b) => b.id === p.id)).map((preset) => ({
    ...preset,
    enabledInWorkspace: !workspaceConfig.disabledWorkspacePresetIds?.includes(preset.id),
  }))
  const visibleGlobals = workspaceSlug
    ? globals
      .filter((preset) => {
        const scopes = readGlobalConfig().workspaceScopes?.[preset.id]
        const explicitlyDisabled = workspaceConfig.disabledGlobalPresetIds?.includes(preset.id)
        return includeInactiveGlobal || (!explicitlyDisabled && (scopes === undefined || scopes.includes(workspaceSlug)))
      })
      .map((preset) => ({
        ...preset,
        enabledInWorkspace: !workspaceConfig.disabledGlobalPresetIds?.includes(preset.id) && (readGlobalConfig().workspaceScopes?.[preset.id] === undefined || readGlobalConfig().workspaceScopes?.[preset.id]?.includes(workspaceSlug)),
      }))
    : globals
  return [
    ...BUILTIN_AGENT_PRESETS.map((preset) => {
      // 内置元预设的开关只认工作区禁用列表；workspaceScopes 账本只描述用户全局预设。
      // 历史账本里残留的内置 ID 若在这里生效，新建工作区会被误判「已解除范围」，拿不到默认预设。
      const explicitlyDisabled = workspaceConfig.disabledGlobalPresetIds?.includes(preset.id) ?? false
      return { ...preset, ...(workspaceSlug ? { enabledInWorkspace: !explicitlyDisabled } : {}) }
    }),
    ...visibleGlobals,
    ...workspacePresets,
  ]
}

/** 只列出全局预设（内置元预设 + 用户全局预设）。 */
export function listGlobalAgentPresets(workspaceSlug?: string): AgentPreset[] {
  const config = readGlobalConfig()
  return [
    ...BUILTIN_AGENT_PRESETS.map((preset) => {
      // 同 listAgentPresets：内置预设只按工作区禁用列表判定，不被 workspaceScopes 账本拦截。
      const disabled = workspaceSlug ? readConfig(workspaceSlug).disabledGlobalPresetIds?.includes(preset.id) ?? false : false
      return { ...preset, ...(workspaceSlug ? { enabledInWorkspace: !disabled } : {}) }
    }),
    ...config.presets.map((preset) => {
      const scopes = config.workspaceScopes?.[preset.id]
      const enabledInWorkspace = workspaceSlug ? scopes === undefined || scopes.includes(workspaceSlug) : undefined
      return { ...preset, ...(workspaceSlug ? { enabledInWorkspace } : {}) }
    }),
  ]
}

/** 将 reference 校验为严格、可审计的形式；不会为未知 ID 静默回退。 */
export function normalizePresetReference(reference: PresetReference, contextWorkspaceSlug?: string): PresetReference {
  return normalizeAgentPresetReference(reference, contextWorkspaceSlug)
}

/** Core 与 Electron 复用同一严格引用/版本/继承解析。 */
export function resolvePresetReference(reference: PresetReference, contextWorkspaceSlug?: string): AgentPreset {
  return resolveAgentPresetReference(reference, contextWorkspaceSlug, {
    readGlobal: readGlobalConfig,
    readWorkspace: readConfig,
  })
}

export function newDelegationPresetReference(target: PresetReference | undefined, workspaceSlug?: string): PresetReference {
  return selectNewDelegationPreset(target, workspaceSlug, { readGlobal: readGlobalConfig, readWorkspace: readConfig })
}

function referenceForPreset(preset: AgentPreset, workspaceSlug?: string): PresetReference {
  const scope = presetScopeOf(preset, workspaceSlug ? 'workspace' : 'builtin-meta')
  return {
    presetId: preset.id,
    presetScope: scope,
    ...(scope === 'workspace' ? { workspaceSlug: preset.workspaceSlug ?? workspaceSlug } : {}),
    ...(preset.version ? { presetVersion: preset.version } : {}),
  }
}

/**
 * 按 ID 获取工作区预设；未知 ID 返回 standard。
 * 派生预设（basePresetId）在此处合并基座为生效配置（内置升级自动跟随）。
 * 出口统一兜底「三层一致」：disabledToolGroups 经 AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP
 * 自动补齐对应 suppressPromptSections（UI 表单与模型工具路径一致，模型漏传 suppress 也不会出现工具已裁但提示词段残留）。
 */
export function getAgentPreset(workspaceSlug: string | undefined, presetId: string | undefined): AgentPreset {
  const normalized = presetId ? resolvePresetId(workspaceSlug, presetId) : DEFAULT_PRESET_ID
  const raw = listAgentPresets(workspaceSlug).find((p) => p.id === normalized)
  if (!raw) return BUILTIN_AGENT_PRESETS[0]!
  return resolvePresetReference(referenceForPreset(raw, workspaceSlug), workspaceSlug)
}

/** Runtime 唯一引用入口；Claude/Pi 不应自行按名称或裸 ID 推断作用域。 */
export function getAgentPresetByReference(reference: PresetReference, contextWorkspaceSlug?: string): AgentPreset {
  return resolvePresetReference(reference, contextWorkspaceSlug)
}

/** 三层一致兜底：disabledToolGroups → 对应 suppressPromptSections 并集（shared 唯一事实表） */
function withSuppressMapping(preset: AgentPreset): AgentPreset {
  const mapped = (preset.disabledToolGroups ?? [])
    .map((g) => AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP[g])
    .filter((key): key is AgentPresetSuppressKey => key !== undefined)
  const suppress = [...new Set([...(preset.suppressPromptSections ?? []), ...mapped])]
  return suppress.length > 0 ? { ...preset, suppressPromptSections: suppress } : preset
}

/** 获取工作区默认预设 ID；空字符串表示用户未设置默认预设。 */
export function getDefaultPresetId(workspaceSlug?: string): string {
  return readConfig(workspaceSlug).defaultPresetId
}

/** 当前默认预设停用时，按列表顺序选择首个仍可用的预设。 */
function assignFallbackDefaultPreset(config: AgentPresetConfig, workspaceSlug: string, excludedPresetId: string): void {
  const fallback = listAgentPresets(workspaceSlug).find(
    (preset) => preset.id !== excludedPresetId && preset.enabledInWorkspace !== false,
  )
  if (!fallback) {
    config.defaultPresetId = ''
    config.defaultPresetExplicitlyCleared = true
    delete config.defaultPresetReference
    return
  }
  config.defaultPresetId = fallback.id
  config.defaultPresetReference = referenceForPreset(fallback, workspaceSlug)
  delete config.defaultPresetExplicitlyCleared
}

/** 获取带作用域的工作区默认引用；兼容旧配置中的裸 ID。 */
export function getDefaultPresetReference(workspaceSlug: string): PresetReference {
  const config = readConfig(workspaceSlug)
  return config.defaultPresetReference ?? presetReferenceForId(workspaceSlug, config.defaultPresetId)
}

/** 设置或清除工作区默认预设；传空字符串清除默认值，不回退 standard。 */
export function setDefaultPresetId(workspaceSlug: string | undefined, presetId: string): string {
  const config = readConfig(workspaceSlug)
  if (!presetId.trim()) {
    config.defaultPresetId = ''
    config.defaultPresetExplicitlyCleared = true
    delete config.defaultPresetReference
    writeConfig(workspaceSlug, config)
    return ''
  }
  const preset = listAgentPresets(workspaceSlug).find((candidate) => candidate.id === presetId && candidate.enabledInWorkspace !== false)
  if (!preset) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在或未在当前工作区生效: ${presetId}`)
  config.defaultPresetId = preset.id
  delete config.defaultPresetExplicitlyCleared
  config.defaultPresetReference = referenceForPreset(preset, workspaceSlug)
  writeConfig(workspaceSlug, config)
  return preset.id
}

/** 将旧裸 ID 转为带作用域引用；未知值必须显式失败，禁止静默回退 standard。 */
export function presetReferenceForId(workspaceSlug: string | undefined, presetId: string | undefined): PresetReference {
  // 没有 ID 时给出「未指定」信号，由调用方决定兜底；不能伪造一个空 presetId 的引用，
  // 那会让严格解析器抛 PRESET_UNKNOWN_REFERENCE，把「没选预设」误报成「引用损坏」。
  if (!presetId?.trim()) return { presetId: '', presetScope: 'builtin-meta' }
  const id = presetId.trim()
  const builtin = BUILTIN_AGENT_PRESETS.find((preset) => preset.id === id)
  if (builtin) return referenceForPreset(builtin)
  const global = readGlobalConfig().presets.find((preset) => preset.id === id)
  if (global) return referenceForPreset(global)
  const workspace = workspaceSlug ? readConfig(workspaceSlug).presets.find((preset) => preset.id === id) : undefined
  if (workspace) return referenceForPreset(workspace, workspaceSlug)
  throw new AgentPresetError('PRESET_UNKNOWN_REFERENCE', `无法将旧预设 ID 转换为稳定引用: ${id}`)
}

/**
 * 会话/自动化没有可用预设时的统一兜底：工作区默认预设 → 首个可用预设。
 *
 * 旧会话、导入项目会话、迁移丢字段的草稿都可能既没有 `presetReference` 也没有 `presetId`。
 * 这种情况不是「引用损坏」，而是「从未选过」：应当落到当前工作区默认预设，
 * 而不是让严格解析器抛错、把发送拦死。只有工作区确实没有任何可用预设时才返回 undefined，
 * 由调用方给出可操作的配置提示。
 */
export function resolveFallbackPresetReference(workspaceSlug: string | undefined): PresetReference | undefined {
  if (workspaceSlug) {
    try {
      const config = readConfig(workspaceSlug)
      const configured = config.defaultPresetReference ?? (config.defaultPresetId ? presetReferenceForId(workspaceSlug, config.defaultPresetId) : undefined)
      if (configured?.presetId) return configured
    } catch { /* 配置损坏时继续尝试首个可用预设 */ }
  }
  for (const preset of listAgentPresets(workspaceSlug)) {
    if (preset.enabledInWorkspace === false) continue
    try {
      const reference = referenceForPreset(preset, preset.scope === 'workspace' ? workspaceSlug : undefined)
      if (reference.presetId) return reference
    } catch { /* 单个预设引用无效不影响其余候选 */ }
  }
  return undefined
}

/**
 * 把「会话的工作区级预设引用」对齐到会话当前所属工作区。
 *
 * 为什么必要：预设引用带 `workspaceSlug`，而会话的 `workspaceId` 会因移动工作区、
 * 导入项目会话、chat→agent 迁移等操作变化。两者一旦拆开，解析器会拿「别人的工作区」
 * 去查预设，报 `预设不存在: workspace/<id>`，用户在该会话里再也发不出消息。
 *
 * 规则（唯一实现，所有“会话改了工作区”的入口都应走这里）：
 * - 内置/全局引用与工作区无关：原样返回；
 * - 已属于当前工作区（或没有上下文工作区）：原样返回；
 * - 目标工作区存在同一 id（工作区预设或同名全局/内置）：改绑到目标工作区；
 * - 目标工作区没有该 id：回退目标工作区的默认预设 / 首个可用预设。
 */
export function rebindSessionPresetReference(
  reference: PresetReference | undefined,
  workspaceSlug: string | undefined,
): PresetReference | undefined {
  if (!reference?.presetId) return reference
  if (reference.presetScope !== 'workspace') return reference
  if (!workspaceSlug || reference.workspaceSlug === workspaceSlug) return reference
  try {
    return presetReferenceForId(workspaceSlug, reference.presetId)
  } catch {
    // 目标工作区没有该预设 id：按目标工作区的真实能力回退，而不是把旧引用带下去变成永久报错。
    return resolveFallbackPresetReference(workspaceSlug)
  }
}

/** 解析会话的有效预设引用：已有引用/裸 ID 优先，且必须属于会话当前工作区；缺失时落工作区默认预设。 */
export function resolveSessionPresetReference(
  session: { presetReference?: PresetReference; presetId?: string } | undefined,
  workspaceSlug: string | undefined,
): PresetReference | undefined {
  // 工作区级引用跨工作区时必须重绑：直接返回旧引用会让 validatePreset / runtime 用错上下文解析，
  // 报「预设不存在」并把发送拦死（会话被移动/迁移后的典型症状）。
  if (session?.presetReference?.presetId) return rebindSessionPresetReference(session.presetReference, workspaceSlug)
  if (session?.presetId?.trim()) return presetReferenceForId(workspaceSlug, session.presetId)
  return resolveFallbackPresetReference(workspaceSlug)
}

/**
 * 会话工作区变更（移动会话 / 导入项目会话）后的有效预设引用。
 *
 * 与 `resolveSessionPresetReference` 的区别：这里把「解析失败」也收敛成目标工作区的默认预设——
 * 迁移动作本身不能因为源预设在新工作区不存在而失败；目标工作区确实没有可用预设时才返回 undefined，
 * 由调用方给出可操作的配置提示。
 */
export function resolvePresetReferenceForWorkspaceChange(
  session: { presetReference?: PresetReference; presetId?: string } | undefined,
  workspaceSlug: string,
): PresetReference | undefined {
  try {
    return resolveSessionPresetReference(session, workspaceSlug)
  } catch {
    return resolveFallbackPresetReference(workspaceSlug)
  }
}

function assertPresetRouting(channelId: string | null | undefined, modelId: string | null | undefined): void {
  if (channelId?.trim() && !modelId?.trim()) {
    throw new AgentPresetError('PRESET_WRITE_FAILED', '预设绑定渠道时必须同时选择模型')
  }
}

/** 全局用户预设 CRUD；builtin-meta 永远不进入此存储。 */
export function createGlobalAgentPreset(input: AgentPresetCreateInput): AgentPreset {
  const name = input.name?.trim()
  if (!name) throw new AgentPresetError('PRESET_WRITE_FAILED', '预设名称不能为空')
  assertSuppressKeys(input.suppressPromptSections)
  assertToolGroups(input.disabledToolGroups)
  assertToolNames(input.disabledTools)
  assertBuiltinBaseId(input.basePresetId)
  assertPresetRouting(input.channelId, input.modelId)
  const now = Date.now()
  const preset: AgentPreset = withScope({
    id: randomUUID(), name, description: input.description?.trim() || '', isBuiltin: false,
    ...(input.promptSections?.length && { promptSections: input.promptSections }),
    ...(input.suppressPromptSections?.length && { suppressPromptSections: input.suppressPromptSections }),
    ...(input.disabledToolGroups?.length && { disabledToolGroups: input.disabledToolGroups }),
    ...(input.disabledTools?.length && { disabledTools: input.disabledTools }),
    ...(input.channelId?.trim() && { channelId: input.channelId.trim() }),
    ...(input.modelId?.trim() && { modelId: input.modelId.trim() }),
    ...(input.effort && { effort: input.effort }), ...(input.permissionMode && { permissionMode: input.permissionMode }),
    ...(input.skillSlugs !== undefined && { skillSlugs: input.skillSlugs }),
    ...(input.mcpServerNames !== undefined && { mcpServerNames: input.mcpServerNames }),
    ...(input.allowSubagents !== undefined && { allowSubagents: input.allowSubagents }),
    ...(input.basePresetId !== undefined && { basePresetId: input.basePresetId }),
    createdAt: now, updatedAt: now,
  }, 'user-global')
  const config = readGlobalConfig()
  // 新建全局预设默认对所有工作区可见；只有发生移除范围时才物化 workspaceScopes。
  writeGlobalConfig({ ...config, presets: [...config.presets, preset] })
  return preset
}

/** 将工作区预设提升为用户全局预设；原工作区预设是否保留由调用方明确传入。 */
export function promoteWorkspacePresetToGlobal(workspaceSlug: string, presetId: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy = true): AgentPreset {
  const source = readConfig(workspaceSlug).presets.find((preset) => preset.id === presetId)
  if (!source) throw new AgentPresetError('PRESET_NOT_FOUND', `工作区预设不存在: ${presetId}`)
  const created = createGlobalAgentPreset({
    name: source.name,
    description: source.description,
    promptSections: source.promptSections,
    suppressPromptSections: source.suppressPromptSections,
    disabledToolGroups: source.disabledToolGroups,
    disabledTools: source.disabledTools,
    channelId: source.channelId,
    modelId: source.modelId,
    effort: source.effort,
    permissionMode: source.permissionMode,
    skillSlugs: source.skillSlugs,
    mcpServerNames: source.mcpServerNames,
    allowSubagents: source.allowSubagents,
    basePresetId: source.basePresetId,
  })
  const config = readGlobalConfig()
  const scopes = [...new Set(targetWorkspaceSlugs)]
  config.workspaceScopes = { ...(config.workspaceScopes ?? {}), [created.id]: scopes }
  writeGlobalConfig(config)
  if (!keepWorkspaceCopy) {
    deleteAgentPreset(workspaceSlug, presetId)
  } else {
    setWorkspacePresetEnabled(workspaceSlug, presetId, false)
  }
  return created
}

export function updateGlobalAgentPreset(presetId: string, updates: AgentPresetUpdateInput): AgentPreset {
  assertNotBuiltin(presetId)
  const config = readGlobalConfig()
  const index = config.presets.findIndex((preset) => preset.id === presetId)
  if (index < 0) throw new AgentPresetError('PRESET_NOT_FOUND', `全局预设不存在: ${presetId}`)
  // 复用工作区更新逻辑的校验与字段语义，但不把全局配置映射为 workspace。
  const existing = config.presets[index]!
  assertSuppressKeys(updates.suppressPromptSections ?? undefined)
  assertToolGroups(updates.disabledToolGroups ?? undefined)
  assertToolNames(updates.disabledTools ?? undefined)
  if (updates.basePresetId !== null) assertBuiltinBaseId(updates.basePresetId)
  assertPresetRouting(
    updates.channelId !== undefined ? updates.channelId : existing.channelId,
    updates.modelId !== undefined ? updates.modelId : existing.modelId,
  )
  const updated = applyPresetUpdates(existing, updates)
  config.presets[index] = withScope(updated, 'user-global')
  writeGlobalConfig(config)
  return config.presets[index]!
}

function applyPresetUpdates(existing: AgentPreset, updates: AgentPresetUpdateInput): AgentPreset {
  const next = { ...existing }
  if (updates.name !== undefined) { const name = updates.name.trim(); if (!name) throw new AgentPresetError('PRESET_WRITE_FAILED', '预设名称不能为空'); next.name = name }
  if (updates.description !== undefined) next.description = updates.description.trim()
  if (updates.promptSections !== undefined) next.promptSections = updates.promptSections?.length ? updates.promptSections : undefined
  if (updates.suppressPromptSections !== undefined) next.suppressPromptSections = updates.suppressPromptSections?.length ? updates.suppressPromptSections : undefined
  if (updates.disabledToolGroups !== undefined) next.disabledToolGroups = updates.disabledToolGroups?.length ? updates.disabledToolGroups : undefined
  if (updates.disabledTools !== undefined) next.disabledTools = updates.disabledTools?.length ? updates.disabledTools : undefined
  if (updates.channelId !== undefined) next.channelId = updates.channelId?.trim() || undefined
  if (updates.modelId !== undefined) next.modelId = updates.modelId?.trim() || undefined
  if (updates.effort !== undefined) next.effort = updates.effort ?? undefined
  if (updates.permissionMode !== undefined) next.permissionMode = updates.permissionMode ?? undefined
  if (updates.skillSlugs !== undefined) next.skillSlugs = updates.skillSlugs ?? undefined
  if (updates.mcpServerNames !== undefined) next.mcpServerNames = updates.mcpServerNames ?? undefined
  if (updates.allowSubagents !== undefined) next.allowSubagents = updates.allowSubagents ?? undefined
  if (updates.basePresetId === null) {
    const base = next.basePresetId ? BUILTIN_AGENT_PRESETS.find((preset) => preset.id === next.basePresetId) : undefined
    const resolved = base ? mergeAgentPreset(base, next) : next
    Object.assign(next, { promptSections: resolved.promptSections, suppressPromptSections: resolved.suppressPromptSections, disabledToolGroups: resolved.disabledToolGroups, disabledTools: resolved.disabledTools, channelId: resolved.channelId, modelId: resolved.modelId, effort: resolved.effort, permissionMode: resolved.permissionMode, skillSlugs: resolved.skillSlugs, mcpServerNames: resolved.mcpServerNames, allowSubagents: resolved.allowSubagents })
    delete next.basePresetId
  } else if (updates.basePresetId !== undefined) next.basePresetId = updates.basePresetId
  next.updatedAt = Date.now()
  return next
}

export function copyPresetToWorkspace(source: PresetReference, workspaceSlug: string, name?: string): AgentPreset {
  const sourcePreset = resolvePresetReference(source, workspaceSlug)
  const copied = createAgentPreset(workspaceSlug, {
    name: name?.trim() || `${sourcePreset.name} 副本`, description: sourcePreset.description,
    promptSections: sourcePreset.promptSections, suppressPromptSections: sourcePreset.suppressPromptSections,
    disabledToolGroups: sourcePreset.disabledToolGroups, disabledTools: sourcePreset.disabledTools,
    channelId: sourcePreset.channelId,
    modelId: sourcePreset.modelId,
    effort: sourcePreset.effort, permissionMode: sourcePreset.permissionMode, skillSlugs: sourcePreset.skillSlugs,
    mcpServerNames: sourcePreset.mcpServerNames, allowSubagents: sourcePreset.allowSubagents,
  })
  const config = readConfig(workspaceSlug)
  const stored = config.presets.find((preset) => preset.id === copied.id)
  if (stored) {
    stored.sourcePresetId = sourcePreset.id
    stored.sourcePresetScope = sourcePreset.scope ?? source.presetScope
    stored.sourceVersion = sourcePreset.version
    stored.copiedAt = Date.now()
    writeConfig(workspaceSlug, config)
    return stored
  }
  return copied
}

interface PresetMigrationState {
  version: 2 | 3
  status: 'completed' | 'failed'
  result: 'migrated' | 'no-history'
  startedAt: string
  completedAt?: string
  completedWorkspaces: string[]
  remappedIds: Array<{ workspaceSlug: string; oldId: string; newId: string; reason: 'builtin-conflict' | 'duplicate-id' }>
  diagnostics: Array<{ workspaceSlug?: string; presetId?: string; status: string; reason: string }>
  failures: string[]
}

function presetJsonFingerprint(preset: AgentPreset): string {
  const { id: _id, isBuiltin: _isBuiltin, scope: _scope, version: _version, workspaceSlug: _workspaceSlug, enabledInWorkspace: _enabled, updatedAt: _updatedAt, createdAt: _createdAt, migrationStatus: _migrationStatus, migrationReason: _migrationReason, ...content } = preset
  return JSON.stringify(content)
}

function isValidLegacyPreset(value: unknown): value is AgentPreset {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AgentPreset>
  return typeof candidate.id === 'string' && candidate.id.trim().length > 0
    && typeof candidate.name === 'string' && candidate.name.trim().length > 0
    && typeof candidate.description === 'string'
    && typeof candidate.createdAt === 'number' && typeof candidate.updatedAt === 'number'
}

function baseReferenceForLegacyPreset(preset: AgentPreset, workspaceSlug: string, presetsById: Map<string, AgentPreset>): PresetReference | undefined {
  if (preset.basePresetReference) return normalizePresetReference(preset.basePresetReference, workspaceSlug)
  if (!preset.basePresetId) return undefined
  if (BUILTIN_AGENT_PRESETS.some((builtin) => builtin.id === preset.basePresetId)) {
    return { presetId: preset.basePresetId, presetScope: 'builtin-meta', presetVersion: BUILTIN_AGENT_PRESETS.find((builtin) => builtin.id === preset.basePresetId)?.version }
  }
  if (presetsById.has(preset.basePresetId)) return { presetId: preset.basePresetId, presetScope: 'workspace', workspaceSlug }
  return undefined
}

function hasPresetBaseCycle(preset: AgentPreset, presetsById: Map<string, AgentPreset>, workspaceSlug: string, trail = new Set<string>()): boolean {
  if (!preset.basePresetId && !preset.basePresetReference) return false
  if (trail.has(preset.id)) return true
  const next = preset.basePresetId ?? preset.basePresetReference?.presetId
  if (!next || BUILTIN_AGENT_PRESETS.some((builtin) => builtin.id === next)) return false
  const parent = presetsById.get(next)
  return parent ? hasPresetBaseCycle(parent, presetsById, workspaceSlug, new Set([...trail, preset.id])) : true
}

/** 启动前幂等迁移；C/D 分类、备份、稳定引用和失败重试均在 Manager 内完成。 */
export function ensurePresetSystemReady(): PresetMigrationState {
  const migrationPath = testBaseDirOverride ? join(testBaseDirOverride, 'agent-preset-migration.json') : getAgentPresetMigrationPath()
  const previous = readJsonFileSafe<PresetMigrationState>(migrationPath)
  // version 3 重新盘点旧迁移结果：version 2 可能已把 D1/D2 当作
  // workspace 副本或漏掉部分裸引用，不能再以 completed 短路。
  if (previous?.version === 3 && previous.status === 'completed') return previous
  const startedAt = previous?.startedAt ?? new Date().toISOString()
  const remappedIds: PresetMigrationState['remappedIds'] = []
  const diagnostics: PresetMigrationState['diagnostics'] = []
  const failures: string[] = []
  const completedWorkspaces: string[] = []
  let changedAny = false

  try {
    const workspaces = getMigrationWorkspaces()
    const workspaceIdToSlug = new Map(workspaces.map((workspace) => [workspace.id, workspace.slug]))
    const remaps = new Map<string, string>()
    for (const workspace of workspaces) {
      // project 模式走「读时惰性兼容 + 首次写入拆分」，不进入单文件迁移状态机，
      // 也绝不在用户项目里写 `.migration-backup/`（审计 §8.3）。
      if (getPresetStorageMode(workspace.slug) === 'project') continue
      const filePath = getConfigFilePath(workspace.slug)
      if (!filePath || !existsSync(filePath)) continue
      try {
        // 无论后续 JSON/条目校验是否成功，先保存原文，保证 D4 失败路径仍可恢复。
        backupPresetMigrationFile(filePath, workspace.slug, startedAt)
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<AgentPresetConfig>
        if (!Array.isArray(raw.presets)) {
          if (raw.presets !== undefined) throw new Error('presets 不是数组')
          continue
        }
        const malformed = raw.presets.filter((preset) => !isValidLegacyPreset(preset))
        const malformedUnknown = malformed.find((preset) => {
          const id = typeof preset === 'object' && preset !== null ? (preset as { id?: unknown }).id : undefined
          return typeof id !== 'string' || !BUILTIN_AGENT_PRESETS.some((builtin) => builtin.id === id)
        })
        if (malformedUnknown) throw new Error('存在无法识别且缺少必要字段的损坏预设')
        const legacyPresets = raw.presets.filter((preset): preset is AgentPreset => isValidLegacyPreset(preset))
        const malformedBuiltins = malformed.map((preset) => (preset as { id: string }).id)
        const duplicateIds = [...new Set(legacyPresets.map((preset) => preset.id).filter((id, index, ids) => ids.indexOf(id) !== index))]
        if (duplicateIds.length > 0) {
          diagnostics.push({ workspaceSlug: workspace.slug, status: 'id-conflict', reason: `旧配置包含重复预设 ID（${duplicateIds.join(', ')}），旧裸引用无法精确消歧；已保留源文件，需人工处理后重试` })
          throw new Error(`存在无法精确消歧的重复预设 ID: ${duplicateIds.join(', ')}`)
        }
        const originalById = new Map(legacyPresets.map((preset) => [preset.id, preset]))
        const used = new Set<string>()
        const migrated: AgentPreset[] = []
        for (const malformedBuiltinId of malformedBuiltins) {
          diagnostics.push({ workspaceSlug: workspace.slug, presetId: malformedBuiltinId, status: 'builtin-corrupt', reason: '内置预设字段损坏，已备份原配置并恢复为 builtin-meta 引用' })
        }
        for (const legacy of legacyPresets) {
          const builtin = BUILTIN_AGENT_PRESETS.find((candidate) => candidate.id === legacy.id)
          const looksLikeBuiltin = Boolean(builtin)
          const isNormalBuiltinCopy = Boolean(builtin && presetJsonFingerprint(legacy) === presetJsonFingerprint(builtin))
          if (isNormalBuiltinCopy) {
            // D1/D2：旧物理副本不再作为 workspace 定义，只保留稳定 builtin-meta 引用。
            // 若旧文件明确记录了关闭状态，迁移到工作区 override，禁止默认重新开启。
            if (legacy.enabledInWorkspace === false) {
              const disabled = new Set(raw.disabledGlobalPresetIds ?? [])
              disabled.add(legacy.id)
              raw.disabledGlobalPresetIds = [...disabled]
            }
            continue
          }
          let id = legacy.id
          let status: AgentPreset['migrationStatus']
          let reason: string | undefined
          if (looksLikeBuiltin) {
            id = randomUUID()
            status = 'builtin-corrupt'
            reason = '内置 ID 内容与官方基线不一致，按 D3/D5 保护为 workspace 预设'
            remappedIds.push({ workspaceSlug: workspace.slug, oldId: legacy.id, newId: id, reason: 'builtin-conflict' })
          } else if (used.has(id)) {
            // 理论上 duplicateIds 已在上方拦截；此守卫防止未来新增输入路径绕过消歧检查。
            throw new Error(`存在无法精确消歧的重复预设 ID: ${id}`)
          }
          used.add(id)
          const migratedPreset = withScope({ ...legacy, id, isBuiltin: false }, 'workspace', workspace.slug)
          if (status) { migratedPreset.migrationStatus = status; migratedPreset.migrationReason = reason }
          const base = baseReferenceForLegacyPreset(legacy, workspace.slug, originalById)
          if (base) migratedPreset.basePresetReference = base
          if (legacy.basePresetId && !base) {
            migratedPreset.migrationStatus = 'invalid-base'
            migratedPreset.migrationReason = `无法解析旧基座: ${legacy.basePresetId}`
            diagnostics.push({ workspaceSlug: workspace.slug, presetId: id, status: 'invalid-base', reason: migratedPreset.migrationReason })
          } else if (hasPresetBaseCycle(legacy, originalById, workspace.slug)) {
            migratedPreset.migrationStatus = 'invalid-base'
            migratedPreset.migrationReason = '检测到预设继承循环，保留原基座字段并禁止静默修复'
            diagnostics.push({ workspaceSlug: workspace.slug, presetId: id, status: 'invalid-base', reason: migratedPreset.migrationReason })
          }
          if (status) diagnostics.push({ workspaceSlug: workspace.slug, presetId: id, status, reason: reason! })
          migrated.push(migratedPreset)
          if (id !== legacy.id) remaps.set(`${workspace.slug}:${legacy.id}`, id)
        }
        const oldDefault = typeof raw.defaultPresetId === 'string' ? raw.defaultPresetId : DEFAULT_PRESET_ID
        const defaultId = remaps.get(`${workspace.slug}:${oldDefault}`) ?? oldDefault
        const defaultReference: PresetReference = BUILTIN_AGENT_PRESETS.some((builtin) => builtin.id === defaultId)
          ? { presetId: defaultId, presetScope: 'builtin-meta', presetVersion: BUILTIN_AGENT_PRESETS.find((builtin) => builtin.id === defaultId)?.version }
          : { presetId: defaultId, presetScope: 'workspace', workspaceSlug: workspace.slug }
        const next: AgentPresetConfig = { ...raw, presets: migrated, defaultPresetId: defaultId, defaultPresetReference: defaultReference, migrationDiagnostics: diagnostics.filter((item) => item.workspaceSlug === workspace.slug).map(({ presetId, status, reason }) => ({ presetId, status, reason })) }
        if (JSON.stringify(next) !== JSON.stringify(raw)) {
          writeJsonFileAtomic(filePath, next)
          changedAny = true
        }
        completedWorkspaces.push(workspace.slug)
      } catch (error) {
        failures.push(`${workspace.slug}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    migratePresetReferencesInFile(getMigrationIndexPath(getAgentSessionsIndexPath, 'agent-sessions.json'), (value) => {
      const workspaceSlug = typeof value.workspaceId === 'string' ? workspaceIdToSlug.get(value.workspaceId) : undefined
      return migrateLegacyReference(value, workspaceSlug, remaps, failures)
    }, startedAt)
    migratePresetReferencesInFile(getMigrationIndexPath(getAutomationsPath, 'automations.json'), (value) => {
      const workspaceSlug = typeof value.workspaceId === 'string' ? workspaceIdToSlug.get(value.workspaceId) : undefined
      return migrateLegacyReference(value, workspaceSlug, remaps, failures)
    }, startedAt)
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  }
  const state: PresetMigrationState = {
    version: 3,
    status: failures.length ? 'failed' : 'completed',
    result: changedAny ? 'migrated' : 'no-history',
    startedAt,
    ...(failures.length === 0 ? { completedAt: new Date().toISOString() } : {}),
    completedWorkspaces: [...new Set(completedWorkspaces)],
    remappedIds,
    diagnostics,
    failures,
  }
  mkdirSync(dirname(migrationPath), { recursive: true })
  writeJsonFileAtomic(migrationPath, state)
  return state
}

function migrateLegacyReference<T extends Record<string, unknown>>(value: T, workspaceSlug: string | undefined, remaps: Map<string, string>, failures: string[]): T {
  if (typeof value.presetId !== 'string' || value.presetReference) return value
  if (!workspaceSlug) {
    failures.push(`引用 ${value.presetId} 缺少可确认的 workspaceSlug，保留裸引用待处理`)
    return value
  }
  const oldId = value.presetId
  const remappedId = remaps.get(`${workspaceSlug}:${oldId}`) ?? oldId
  const presetScope: AgentPresetScope = BUILTIN_AGENT_PRESETS.some((preset) => preset.id === remappedId) ? 'builtin-meta' : 'workspace'
  return { ...value, presetId: remappedId, presetReference: { presetId: remappedId, presetScope, ...(presetScope === 'workspace' ? { workspaceSlug } : {}) } }
}

function migratePresetReferencesInFile(filePath: string, transform: (value: Record<string, unknown>) => Record<string, unknown>, startedAt: string): void {
  const data = readJsonFileSafe<Record<string, unknown>>(filePath)
  if (!data) return
  const collectionKey = Array.isArray(data.sessions) ? 'sessions' : Array.isArray(data.automations) ? 'automations' : undefined
  if (!collectionKey) return
  const collection = data[collectionKey] as unknown[]
  const migrated = collection.map((item) => typeof item === 'object' && item !== null ? transform(item as Record<string, unknown>) : item)
  if (JSON.stringify(migrated) === JSON.stringify(collection)) return
  backupPresetMigrationFile(filePath, collectionKey, startedAt)
  writeJsonFileAtomic(filePath, { ...data, [collectionKey]: migrated })
}

/**
 * 查询预设的持久引用；副本 source 元数据不算 blocker。
 *
 * 已解除作用域、已归档会话和已暂停自动任务仍持有稳定引用，删除全局实体前也必须
 * 改绑，否则对象恢复使用时会变成悬空引用。status 只描述预设在该工作区是否生效。
 */
/** 只描述“谁引用了这个预设”所需的最小字段；桌面与会话所属 Core 的数据都能直接喂进来。 */
export interface PresetReferenceSource {
  sessions?: ReadonlyArray<{ id: string; workspaceId?: string; presetId?: string; presetReference?: PresetReference }>
  automations?: ReadonlyArray<{ id: string; workspaceId?: string; presetId?: string; presetReference?: PresetReference }>
}

export function getPresetReferenceReport(reference: PresetReference, source?: PresetReferenceSource): PresetReferenceReport {
  const normalized = normalizePresetReference(reference)
  const preset = resolvePresetReference(normalized)
  const blockers: PresetWorkspaceReference[] = []
  const { listAgentSessions } = require('./agent-session-manager') as typeof import('./agent-session-manager')
  const { listAutomations } = require('./automation-manager') as typeof import('./automation-manager')
  const workspaces = listManagedWorkspaces()
  const globalConfig = readGlobalConfig()
  const configuredScopes = globalConfig.workspaceScopes?.[normalized.presetId]
  const isGlobalReference = normalized.presetScope === 'user-global' || normalized.presetScope === 'builtin-meta'
  const sessions = source?.sessions ?? listAgentSessions(true)
  // 本机 Core 接管 Automation 后，桌面账本只读会抛错；调用方可传入 Core 数据。
  const automations = source?.automations ?? listAutomations()
  const workspaceScopes = isGlobalReference
    ? workspaces.filter((workspace) => {
        const workspaceConfig = readConfig(workspace.slug)
        return !workspaceConfig.disabledGlobalPresetIds?.includes(normalized.presetId)
          && (configuredScopes === undefined || configuredScopes.includes(workspace.slug))
      }).map((workspace) => ({ workspaceSlug: workspace.slug, workspaceName: workspace.name }))
    : []

  for (const workspace of workspaces) {
    const objects: Array<{ reason: PresetWorkspaceReference['reason']; id: string }> = []
    const workspaceConfig = readConfig(workspace.slug)
    const globalScopeActive = !isGlobalReference || (
      !workspaceConfig.disabledGlobalPresetIds?.includes(normalized.presetId)
      && (configuredScopes === undefined || configuredScopes.includes(workspace.slug))
    )
    const defaultReference = workspaceConfig.defaultPresetReference ?? presetReferenceForId(workspace.slug, workspaceConfig.defaultPresetId)
    if (defaultReference.presetScope === normalized.presetScope && defaultReference.presetId === preset.id) objects.push({ reason: 'workspace-default', id: workspace.slug })
    for (const session of sessions) {
      if (session.workspaceId !== workspace.id) continue
      const sessionReference = (session as AgentSessionMetaWithReference).presetReference
        ?? presetReferenceForId(workspace.slug, session.presetId)
      if (sessionReference.presetScope === normalized.presetScope && sessionReference.presetId === preset.id) objects.push({ reason: 'session', id: session.id })
    }
    for (const automation of automations) {
      if (automation.workspaceId !== workspace.id) continue
      const automationReference = (automation as AutomationWithReference).presetReference
        ?? presetReferenceForId(workspace.slug, automation.presetId)
      if (automationReference.presetScope === normalized.presetScope && automationReference.presetId === preset.id) objects.push({ reason: 'automation', id: automation.id })
    }
    for (const group of ['workspace-default', 'session', 'automation'] as const) {
      const ids = objects.filter((item) => item.reason === group).map((item) => item.id)
      if (!ids.length) continue
      blockers.push({
        workspaceSlug: workspace.slug,
        workspaceName: workspace.name,
        status: globalScopeActive ? 'active' : 'inactive',
        reason: group,
        objectIds: ids,
        objectCount: ids.length,
        actions: ['rebind', 'disable', 'inspect'],
      })
    }
  }
  return { preset: normalized, blockers, workspaceScopes, totalCount: blockers.reduce((sum, item) => sum + item.objectCount, 0), canDelete: blockers.length === 0 }
}

interface AgentSessionMetaWithReference { presetReference?: PresetReference }
interface AutomationWithReference { presetReference?: PresetReference }

/** 工作区默认预设改绑：显式 scope 校验并返回更新后的引用。 */
export function setDefaultPresetReference(workspaceSlug: string, reference: PresetReference): PresetReference {
  const normalized = normalizePresetReference(reference, workspaceSlug)
  if (normalized.presetScope === 'user-global' || normalized.presetScope === 'builtin-meta') {
    const workspaceConfig = readConfig(workspaceSlug)
    if (workspaceConfig.disabledGlobalPresetIds?.includes(normalized.presetId)) {
      throw new AgentPresetError('PRESET_NOT_FOUND', `预设已在当前工作区禁用: ${normalized.presetId}`)
    }
    // 先在无工作区上下文中确认实体存在且继承关系有效，再扩展作用域；否则
    // “设为默认”会因为当前工作区尚未在 scope 中而永远无法完成。
    const preset = resolvePresetReference(normalized)
    const globalConfig = readGlobalConfig()
    globalConfig.workspaceScopes = { ...(globalConfig.workspaceScopes ?? {}), [normalized.presetId]: [...new Set([...(globalConfig.workspaceScopes?.[normalized.presetId] ?? []), workspaceSlug])] }
    writeGlobalConfig(globalConfig)
    const config = readConfig(workspaceSlug)
    config.defaultPresetId = preset.id
    config.defaultPresetReference = normalized
    writeConfig(workspaceSlug, config)
    return normalized
  }
  const preset = resolvePresetReference(normalized, workspaceSlug)
  const config = readConfig(workspaceSlug)
  config.defaultPresetId = preset.id
  config.defaultPresetReference = normalized
  writeConfig(workspaceSlug, config)
  return normalized
}

/** 全局预设尚未物化白名单时，默认对所有现存工作区生效。 */
function listKnownWorkspaceSlugs(): string[] {
  return listManagedWorkspaces().map((workspace) => workspace.slug)
}

export function enableGlobalPresetInWorkspace(workspaceSlug: string, reference: PresetReference): void {
  const normalized = normalizePresetReference(reference)
  if (normalized.presetScope !== 'user-global' && normalized.presetScope !== 'builtin-meta') throw new AgentPresetError('PRESET_READ_ONLY', '只有全局或元预设可以添加工作区范围')
  resolvePresetReference(normalized)
  const config = readGlobalConfig()
  const scopes = config.workspaceScopes?.[normalized.presetId]
  const nextScopes = [...new Set([...(scopes ?? listKnownWorkspaceSlugs()), workspaceSlug])]
  writeGlobalConfig({ ...config, workspaceScopes: { ...(config.workspaceScopes ?? {}), [normalized.presetId]: nextScopes } })

  // 迁移旧内置副本时可能在 workspace 配置中留下显式禁用 override；只扩大
  // workspaceScopes 不能恢复它，因此启用操作必须同时清除该本地 override。
  const workspaceConfig = readConfig(workspaceSlug)
  const disabled = workspaceConfig.disabledGlobalPresetIds ?? []
  if (disabled.includes(normalized.presetId)) {
    workspaceConfig.disabledGlobalPresetIds = disabled.filter((id) => id !== normalized.presetId)
    writeConfig(workspaceSlug, workspaceConfig)
  }
}

export function disableGlobalPresetInWorkspace(workspaceSlug: string, reference: PresetReference): void {
  const normalized = normalizePresetReference(reference)
  if (normalized.presetScope !== 'user-global' && normalized.presetScope !== 'builtin-meta') throw new AgentPresetError('PRESET_READ_ONLY', '只有全局或元预设可以解除工作区范围')
  resolvePresetReference(normalized)
  const report = getPresetReferenceReport(normalized)
  const workspaceBlockers = report.blockers.filter((item) => item.workspaceSlug === workspaceSlug)
  // 工作区默认是单一值，可以在同一事务边界内清空；会话/自动任务则必须由调用方
  // 先显式改绑，避免范围移除后留下可恢复但无法解析的持久引用。
  const blockers = workspaceBlockers.filter((item) => item.reason !== 'workspace-default')
  if (blockers.length > 0) {
    throw new AgentPresetError(
      'PRESET_DELETE_BLOCKED',
      '预设仍被当前工作区的会话或自动任务引用，请先完成改绑，再解除生效范围',
      { ...report, blockers, totalCount: blockers.reduce((sum, item) => sum + item.objectCount, 0), canDelete: false },
    )
  }
  const config = readConfig(workspaceSlug)
  const defaultReference = config.defaultPresetReference
  const defaultMatches = defaultReference
    ? defaultReference.presetScope === normalized.presetScope && defaultReference.presetId === normalized.presetId
    : config.defaultPresetId === normalized.presetId
  // 账本（workspaceScopes）只描述 user-global 预设；内置元预设的真正开关是工作区禁用列表。
  // Core 读取时会丢弃账本里的内置 ID，因此这里必须落一条显式禁用，否则解除范围只影响桌面列表，
  // 新建会话仍会解析到该内置预设。
  // user-global 的作用域由账本决定，写入禁用列表会误伤「尚未生效但可直接设为默认」的流程。
  const disabledGlobal = config.disabledGlobalPresetIds ?? []
  const needsDisable = normalized.presetScope === 'builtin-meta' && !disabledGlobal.includes(normalized.presetId)
  if (needsDisable) config.disabledGlobalPresetIds = [...disabledGlobal, normalized.presetId]
  if (defaultMatches || needsDisable) {
    if (defaultMatches) assignFallbackDefaultPreset(config, workspaceSlug, normalized.presetId)
    writeConfig(workspaceSlug, config)
  }
  const globalConfig = readGlobalConfig()
  const scopes = globalConfig.workspaceScopes?.[normalized.presetId]
  const activeScopes = scopes ?? listKnownWorkspaceSlugs()
  globalConfig.workspaceScopes = { ...(globalConfig.workspaceScopes ?? {}), [normalized.presetId]: activeScopes.filter((slug) => slug !== workspaceSlug) }
  writeGlobalConfig(globalConfig)
}

/** 会话预设改绑；同时写入兼容 presetId 和唯一 reference。 */
export function rebindAgentSessionPreset(sessionId: string, reference: PresetReference): AgentSessionMeta {
  const { getAgentSessionMeta, updateAgentSessionMeta } = require('./agent-session-manager') as typeof import('./agent-session-manager')
  const session = getAgentSessionMeta(sessionId)
  if (!session) throw new AgentPresetError('PRESET_NOT_FOUND', `会话不存在: ${sessionId}`)
  const workspaceSlug = session.workspaceId
    ? (require('./agent-workspace-manager') as typeof import('./agent-workspace-manager')).getAgentWorkspace(session.workspaceId)?.slug
    : undefined
  const normalized = normalizePresetReference(reference, workspaceSlug)
  const preset = resolvePresetReference(normalized, workspaceSlug)
  return updateAgentSessionMeta(sessionId, {
    presetId: preset.id, presetReference: normalized,
    permissionMode: createEffectiveAgentPresetPolicy(preset, normalized).permissionMode,
    permissionModeSource: 'preset',
  })
}

/** 自动任务预设改绑；undefined/空引用表示跟随工作区默认。 */
export function rebindAutomationPreset(automationId: string, reference: PresetReference | null): Automation {
  const { getAutomation, updateAutomation } = require('./automation-manager') as typeof import('./automation-manager')
  const automation = getAutomation(automationId)
  if (!automation) throw new AgentPresetError('PRESET_NOT_FOUND', `自动任务不存在: ${automationId}`)
  if (reference === null) {
    const updated = updateAutomation({ id: automationId, presetId: '' })
    if (!updated) throw new AgentPresetError('PRESET_NOT_FOUND', `自动任务不存在: ${automationId}`)
    return updated
  }
  const { getAgentWorkspace } = require('./agent-workspace-manager') as typeof import('./agent-workspace-manager')
  const workspaceSlug = automation.workspaceId ? getAgentWorkspace(automation.workspaceId)?.slug : undefined
  const normalized = normalizePresetReference(reference, workspaceSlug)
  const preset = resolvePresetReference(normalized, workspaceSlug)
  const updated = updateAutomation({ id: automationId, presetId: preset.id, presetReference: normalized })
  if (!updated) throw new AgentPresetError('PRESET_NOT_FOUND', `自动任务不存在: ${automationId}`)
  return updated
}

export interface RebindAndDisableDependencies {
  getReport(reference: PresetReference): PresetReferenceReport
  getDefaultReference(workspaceSlug: string): PresetReference
  setDefaultReference(workspaceSlug: string, reference: PresetReference): void
  getSessionReference(sessionId: string, workspaceSlug: string): PresetReference
  rebindSession(sessionId: string, reference: PresetReference): void
  getAutomationReference(automationId: string, workspaceSlug: string): PresetReference | null
  rebindAutomation(automationId: string, reference: PresetReference | null): void
  disableScope(workspaceSlug: string, reference: PresetReference): void
}

const DEFAULT_REBIND_AND_DISABLE_DEPENDENCIES: RebindAndDisableDependencies = {
  getReport(reference) { return getPresetReferenceReport(reference) },
  getDefaultReference(workspaceSlug) {
    const config = readConfig(workspaceSlug)
    return config.defaultPresetReference ?? presetReferenceForId(workspaceSlug, config.defaultPresetId)
  },
  setDefaultReference(workspaceSlug, reference) { setDefaultPresetReference(workspaceSlug, reference) },
  getSessionReference(sessionId, workspaceSlug) {
    const { getAgentSessionMeta } = require('./agent-session-manager') as typeof import('./agent-session-manager')
    const session = getAgentSessionMeta(sessionId)
    if (!session) throw new AgentPresetError('PRESET_NOT_FOUND', `会话不存在: ${sessionId}`)
    return (session as AgentSessionMetaWithReference).presetReference
      ?? presetReferenceForId(workspaceSlug, session.presetId)
  },
  rebindSession(sessionId, reference) { rebindAgentSessionPreset(sessionId, reference) },
  getAutomationReference(automationId, workspaceSlug) {
    const { getAutomation } = require('./automation-manager') as typeof import('./automation-manager')
    const automation = getAutomation(automationId)
    if (!automation) throw new AgentPresetError('PRESET_NOT_FOUND', `自动任务不存在: ${automationId}`)
    return (automation as AutomationWithReference).presetReference
      ?? (automation.presetId ? presetReferenceForId(workspaceSlug, automation.presetId) : null)
  },
  rebindAutomation(automationId, reference) { rebindAutomationPreset(automationId, reference) },
  disableScope(workspaceSlug, reference) { disableGlobalPresetInWorkspace(workspaceSlug, reference) },
}

function samePresetReference(left: PresetReference, right: PresetReference): boolean {
  return left.presetId === right.presetId
    && left.presetScope === right.presetScope
    && left.workspaceSlug === right.workspaceSlug
}

/**
 * 主进程补偿事务：基于最新引用报告改绑一个工作区中的全部持久引用，最后解除来源预设作用域。
 * 任一步失败时逆序恢复已经完成的写入；来源作用域始终最后修改。
 */
export function rebindAndDisableGlobalPresetScope(
  workspaceSlug: string,
  sourceReference: PresetReference,
  replacementReference?: PresetReference,
  dependencies: RebindAndDisableDependencies = DEFAULT_REBIND_AND_DISABLE_DEPENDENCIES,
): PresetScopeRebindResult {
  const source = normalizePresetReference(sourceReference)
  if (source.presetScope !== 'user-global' && source.presetScope !== 'builtin-meta') {
    throw new AgentPresetError('PRESET_READ_ONLY', '只有全局或元预设可以解除工作区范围')
  }
  resolvePresetReference(source, workspaceSlug)
  const report = dependencies.getReport(source)
  const blockers = report.blockers.filter((item) => item.workspaceSlug === workspaceSlug)
  const requiresReplacement = blockers.some((item) => item.reason === 'workspace-default' || item.reason === 'session' || item.reason === 'automation')
  const replacement = replacementReference
    ? normalizePresetReference(replacementReference, workspaceSlug)
    : undefined
  if (requiresReplacement && !replacement) {
    throw new AgentPresetError('PRESET_DELETE_BLOCKED', '当前工作区仍有预设引用，必须选择替代预设', { ...report, blockers })
  }
  if (replacement) {
    if (samePresetReference(source, replacement)) throw new AgentPresetError('PRESET_SCOPE_MISMATCH', '替代预设不能与待解除作用域的预设相同')
    resolvePresetReference(replacement, workspaceSlug)
  }

  const rollback: Array<() => void> = []
  let reboundDefaults = 0
  let reboundSessions = 0
  let reboundAutomations = 0
  try {
    for (const blocker of blockers) {
      if (blocker.reason === 'workspace-default') {
        const previousReference = dependencies.getDefaultReference(workspaceSlug)
        dependencies.setDefaultReference(workspaceSlug, replacement!)
        rollback.push(() => { dependencies.setDefaultReference(workspaceSlug, previousReference) })
        reboundDefaults += 1
      } else if (blocker.reason === 'session') {
        for (const sessionId of blocker.objectIds) {
          const previousReference = dependencies.getSessionReference(sessionId, workspaceSlug)
          dependencies.rebindSession(sessionId, replacement!)
          rollback.push(() => { dependencies.rebindSession(sessionId, previousReference) })
          reboundSessions += 1
        }
      } else if (blocker.reason === 'automation') {
        for (const automationId of blocker.objectIds) {
          const previousReference = dependencies.getAutomationReference(automationId, workspaceSlug)
          dependencies.rebindAutomation(automationId, replacement!)
          rollback.push(() => { dependencies.rebindAutomation(automationId, previousReference) })
          reboundAutomations += 1
        }
      }
    }
    dependencies.disableScope(workspaceSlug, source)
  } catch (error) {
    const rollbackFailures: string[] = []
    for (const restore of rollback.reverse()) {
      try { restore() } catch (rollbackError) {
        rollbackFailures.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError))
      }
    }
    if (rollbackFailures.length > 0) {
      throw new AgentPresetError('PRESET_WRITE_FAILED', '预设作用域改绑失败，且部分回滚未完成', {
        cause: error instanceof Error ? error.message : String(error),
        rollbackFailures,
      })
    }
    throw error
  }

  return {
    workspaceSlug,
    source,
    ...(replacement ? { replacement } : {}),
    reboundDefaults,
    reboundSessions,
    reboundAutomations,
    scopeDisabled: true,
  }
}

export function deleteGlobalAgentPreset(reference: PresetReference): void {
  const normalized = normalizePresetReference(reference)
  if (normalized.presetScope !== 'user-global') throw new AgentPresetError('PRESET_READ_ONLY', '只有 user-global 预设可以删除')
  const report = getPresetReferenceReport(normalized)
  if (!report.canDelete) throw new AgentPresetError('PRESET_DELETE_BLOCKED', '预设仍被工作区有效引用，请先解除或改绑', report)
  const config = readGlobalConfig()
  const next = config.presets.filter((preset) => preset.id !== normalized.presetId)
  if (next.length === config.presets.length) throw new AgentPresetError('PRESET_NOT_FOUND', `全局预设不存在: ${normalized.presetId}`)
  const workspaceScopes = { ...(config.workspaceScopes ?? {}) }
  delete workspaceScopes[normalized.presetId]
  writeGlobalConfig({ ...config, presets: next, workspaceScopes })
}

// ============================================================
// 自定义预设 CRUD（工作区级）
// ============================================================

/** 内置 ID 守卫：内置预设不可修改/删除。 */
function assertNotBuiltin(presetId: string): void {
  if (BUILTIN_AGENT_PRESETS.some((b) => b.id === presetId)) {
    throw new AgentPresetError('PRESET_READ_ONLY', `内置预设不可修改或删除: ${presetId}`)
  }
}

/**
 * suppressPromptSections 运行时校验：非合法 key 直接拒绝（含具体非法项），
 * 避免 Agent/用户传任意字符串后静默无效。
 */
function assertSuppressKeys(keys: string[] | undefined): void {
  if (!keys?.length) return
  const invalid = keys.filter((k) => !AGENT_PRESET_SUPPRESS_KEYS.includes(k as AgentPresetSuppressKey))
  if (invalid.length > 0) {
    throw new Error(`非法的提示词段 key: ${invalid.join(', ')}（合法值: ${AGENT_PRESET_SUPPRESS_KEYS.join(' / ')}）`)
  }
}

/** disabledToolGroups 运行时校验：非合法工具组直接拒绝。 */
function assertToolGroups(groups: string[] | undefined): void {
  if (!groups?.length) return
  const invalid = groups.filter((g) => !AGENT_PRESET_TOOL_GROUPS.includes(g as AgentPresetToolGroup))
  if (invalid.length > 0) {
    throw new Error(`非法的工具组: ${invalid.join(', ')}（合法值: ${AGENT_PRESET_TOOL_GROUPS.join(' / ')}）`)
  }
}

/** basePresetId 运行时校验：派生基座只能是内置预设（限制为内置避免循环派生，也与「内置不可改删」语义对齐）。 */
function assertBuiltinBaseId(basePresetId: string | undefined): void {
  if (basePresetId === undefined) return
  if (!BUILTIN_AGENT_PRESETS.some((b) => b.id === basePresetId)) {
    throw new Error(`派生基座必须是内置预设: ${basePresetId}（可选: ${BUILTIN_AGENT_PRESETS.map((b) => b.id).join(' / ')}）`)
  }
}

/** disabledTools 运行时校验：非已知单工具短名直接拒绝（含具体非法项）。 */
function assertToolNames(tools: string[] | undefined): void {
  if (!tools?.length) return
  const invalid = tools.filter((t) =>
    !AGENT_PRESET_TOOL_NAMES.includes(t as (typeof AGENT_PRESET_TOOL_NAMES)[number]))
  if (invalid.length > 0) {
    throw new Error(`非法的单工具短名: ${invalid.join(', ')}（可用工具见 AGENT_PRESET_GROUP_TOOL_NAMES）`)
  }
}

/** 解析预设 ID：内置 → 工作区自定义 → standard 回退。 */
export function resolvePresetId(workspaceSlug: string | undefined, presetId: string): string {
  if (BUILTIN_AGENT_PRESETS.some((b) => b.id === presetId)) return presetId
  if (readGlobalConfig().presets.some((p) => p.id === presetId)) return presetId
  const config = readConfig(workspaceSlug)
  if (config.presets.some((p) => p.id === presetId)) return presetId
  return DEFAULT_PRESET_ID
}

/** 新建工作区自定义预设。 */
export function createAgentPreset(workspaceSlug: string | undefined, input: AgentPresetCreateInput): AgentPreset {
  const name = input.name?.trim()
  if (!name) throw new Error('预设名称不能为空')
  assertSuppressKeys(input.suppressPromptSections)
  assertToolGroups(input.disabledToolGroups)
  assertToolNames(input.disabledTools)
  assertBuiltinBaseId(input.basePresetId)
  assertPresetRouting(input.channelId, input.modelId)

  const now = Date.now()
  const preset: AgentPreset = {
    id: randomUUID(),
    name,
    description: input.description?.trim() || '',
    isBuiltin: false,
    scope: 'workspace',
    version: '1.0.0',
    workspaceSlug,
    ...(input.promptSections?.length && { promptSections: input.promptSections }),
    ...(input.suppressPromptSections?.length && { suppressPromptSections: input.suppressPromptSections }),
    ...(input.disabledToolGroups?.length && { disabledToolGroups: input.disabledToolGroups }),
    ...(input.disabledTools?.length && { disabledTools: input.disabledTools }),
    ...(input.channelId?.trim() && { channelId: input.channelId.trim() }),
    ...(input.modelId?.trim() && { modelId: input.modelId.trim() }),
    ...(input.effort && { effort: input.effort }),
    ...(input.permissionMode && { permissionMode: input.permissionMode }),
    ...(input.skillSlugs !== undefined && { skillSlugs: input.skillSlugs }),
    // undefined=不裁剪，[]=禁用全部用户 MCP，非空=白名单。
    ...(input.mcpServerNames !== undefined && { mcpServerNames: input.mcpServerNames }),
    ...(input.allowSubagents !== undefined && { allowSubagents: input.allowSubagents }),
    ...(input.basePresetId !== undefined && { basePresetId: input.basePresetId }),
    createdAt: now,
    updatedAt: now,
  }

  const config = readConfig(workspaceSlug)
  config.presets.push(preset)
  writeConfig(workspaceSlug, config)
  console.log(`[Agent 预设] 已创建预设: ${workspaceSlug ?? '(无工作区)'}/${preset.name} (${preset.id})`)
  return preset
}

/** 复制预设（内置或自定义）为该工作区新的自定义预设。 */
export function copyAgentPreset(workspaceSlug: string | undefined, fromId: string, name?: string): AgentPreset {
  const source = listAgentPresets(workspaceSlug).find((p) => p.id === fromId)
  if (!source) throw new Error(`源预设不存在: ${fromId}`)

  // 完整复制能力字段：suppressPromptSections / disabledToolGroups 若不复制，
  // 「极简」副本会出现提示词说精简但工具未裁剪的矛盾（违反三层一致原则）。
  // basePresetId 一并保留：派生预设的副本继续跟随基座升级。
  return createAgentPreset(workspaceSlug, {
    name: name?.trim() || `${source.name} 副本`,
    description: source.description,
    promptSections: source.promptSections,
    suppressPromptSections: source.suppressPromptSections,
    disabledToolGroups: source.disabledToolGroups,
    disabledTools: source.disabledTools,
    channelId: source.channelId,
    modelId: source.modelId,
    effort: source.effort,
    permissionMode: source.permissionMode,
    skillSlugs: source.skillSlugs,
    mcpServerNames: source.mcpServerNames,
    allowSubagents: source.allowSubagents,
    ...(source.basePresetId !== undefined && { basePresetId: source.basePresetId }),
  })
}

/** 恢复工作区自定义预设的原始快照；仅供主进程补偿事务使用。 */
export function restoreAgentPresetSnapshot(workspaceSlug: string, snapshot: AgentPreset): void {
  assertNotBuiltin(snapshot.id)
  const config = readConfig(workspaceSlug)
  const index = config.presets.findIndex((preset) => preset.id === snapshot.id)
  if (index === -1) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在: ${snapshot.id}`)
  const { enabledInWorkspace: _enabledInWorkspace, ...storedSnapshot } = snapshot
  config.presets[index] = { ...storedSnapshot, scope: 'workspace', workspaceSlug }
  writeConfig(workspaceSlug, config)
}

/** 更新工作区自定义预设；内置预设拒绝。字段省略=不修改，null=清除，空数组=有效值（skillSlugs 空数组=禁用全部 skill）。 */
export function updateAgentPreset(workspaceSlug: string | undefined, presetId: string, updates: AgentPresetUpdateInput): AgentPreset {
  assertNotBuiltin(presetId)
  // 可选能力字段：null 表示清除（跳过校验）；数组校验后取非空再落盘
  assertSuppressKeys(updates.suppressPromptSections ?? undefined)
  assertToolGroups(updates.disabledToolGroups ?? undefined)
  assertToolNames(updates.disabledTools ?? undefined)
  // 切换/设置基座必须是内置 ID；null 表示脱离基座（无需校验）
  if (updates.basePresetId !== null) assertBuiltinBaseId(updates.basePresetId)
  const config = readConfig(workspaceSlug)
  const index = config.presets.findIndex((p) => p.id === presetId)
  if (index === -1) throw new Error(`预设不存在: ${presetId}`)

  const existing = config.presets[index]!
  assertPresetRouting(
    updates.channelId !== undefined ? updates.channelId : existing.channelId,
    updates.modelId !== undefined ? updates.modelId : existing.modelId,
  )
  if (updates.name !== undefined) {
    const name = updates.name.trim()
    if (!name) throw new Error('预设名称不能为空')
    existing.name = name
  }
  if (updates.description !== undefined) existing.description = updates.description.trim()
  // 可选能力字段：null 或空数组均清除（回退为跟随默认/不裁剪）
  if (updates.promptSections !== undefined) existing.promptSections = updates.promptSections?.length ? updates.promptSections : undefined
  if (updates.suppressPromptSections !== undefined) existing.suppressPromptSections = updates.suppressPromptSections?.length ? updates.suppressPromptSections : undefined
  if (updates.disabledToolGroups !== undefined) existing.disabledToolGroups = updates.disabledToolGroups?.length ? updates.disabledToolGroups : undefined
  if (updates.disabledTools !== undefined) existing.disabledTools = updates.disabledTools?.length ? updates.disabledTools : undefined
  if (updates.channelId !== undefined) existing.channelId = updates.channelId?.trim() || undefined
  if (updates.modelId !== undefined) existing.modelId = updates.modelId?.trim() || undefined
  if (updates.effort !== undefined) existing.effort = updates.effort ?? undefined
  if (updates.permissionMode !== undefined) existing.permissionMode = updates.permissionMode ?? undefined
  // skillSlugs 语义：null=清除（回退全量），[]=禁用全部 skill（保留），非空=白名单
  if (updates.skillSlugs !== undefined) existing.skillSlugs = updates.skillSlugs ?? undefined
  // undefined=不修改，null=清除（不裁剪），[]=禁用全部用户 MCP。
  if (updates.mcpServerNames !== undefined) existing.mcpServerNames = updates.mcpServerNames ?? undefined
  if (updates.allowSubagents !== undefined) existing.allowSubagents = updates.allowSubagents ?? undefined
  // 派生基座：null=脱离（冻结当前生效配置），值=切换（内置 ID，已校验）
  if (updates.basePresetId === null) {
    const base = existing.basePresetId
      ? BUILTIN_AGENT_PRESETS.find((b) => b.id === existing.basePresetId)
      : undefined
    const resolved = base ? mergeAgentPreset(base, existing) : existing
    existing.promptSections = resolved.promptSections
    existing.suppressPromptSections = resolved.suppressPromptSections
    existing.disabledToolGroups = resolved.disabledToolGroups
    existing.disabledTools = resolved.disabledTools
    existing.channelId = resolved.channelId
    existing.modelId = resolved.modelId
    existing.effort = resolved.effort
    existing.permissionMode = resolved.permissionMode
    existing.skillSlugs = resolved.skillSlugs
    existing.mcpServerNames = resolved.mcpServerNames
    existing.allowSubagents = resolved.allowSubagents
    delete existing.basePresetId
  } else if (updates.basePresetId !== undefined) {
    existing.basePresetId = updates.basePresetId
  }
  // enabledInWorkspace 只用于本地显示/启停，不写入预设内容字段。
  existing.updatedAt = Date.now()

  writeConfig(workspaceSlug, config)
  return existing
}

/** 切换工作区级预设的显示/生效状态；排序和内容保持不变。 */
export function setWorkspacePresetEnabled(workspaceSlug: string, presetId: string, enabled: boolean): void {
  const config = readConfig(workspaceSlug)
  if (!config.presets.some((preset) => preset.id === presetId)) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在: ${presetId}`)
  const disabled = new Set(config.disabledWorkspacePresetIds ?? [])
  if (enabled) disabled.delete(presetId)
  else disabled.add(presetId)
  config.disabledWorkspacePresetIds = [...disabled]
  if (!enabled && config.defaultPresetId === presetId) {
    assignFallbackDefaultPreset(config, workspaceSlug, presetId)
  }
  writeConfig(workspaceSlug, config)
}

/**
 * 删除工作区自定义预设；内置预设拒绝。
 * 默认引用可以在同一份配置写入中切换 fallback，但会话/自动任务引用必须先改绑，
 * 避免删除后留下悬空 presetReference。
 */
export function deleteAgentPreset(workspaceSlug: string | undefined, presetId: string): void {
  assertNotBuiltin(presetId)
  const config = readConfig(workspaceSlug)
  const index = config.presets.findIndex((p) => p.id === presetId)
  if (index === -1) throw new AgentPresetError('PRESET_NOT_FOUND', `预设不存在: ${presetId}`)
  if (!workspaceSlug) throw new AgentPresetError('PRESET_WORKSPACE_REQUIRED', '删除工作区预设需要工作区')

  const reference = presetReferenceForId(workspaceSlug, presetId)
  const report = getPresetReferenceReport(reference)
  const nonDefaultBlockers = report.blockers.filter((blocker) => blocker.reason !== 'workspace-default')
  if (nonDefaultBlockers.length > 0) {
    throw new AgentPresetError('PRESET_DELETE_BLOCKED', '预设仍被会话或自动任务引用，请先改绑', {
      ...report,
      blockers: nonDefaultBlockers,
      canDelete: false,
    })
  }

  const nextConfig = { ...config, presets: config.presets.filter((p) => p.id !== presetId) }
  if (config.defaultPresetId === presetId) assignFallbackDefaultPreset(nextConfig, workspaceSlug, presetId)
  writeConfig(workspaceSlug, nextConfig)
}

// ============================================================
// 预设导出 / 导入（跨机器分享文件）
// ============================================================

const AGENT_EFFORT_VALUES = ['low', 'medium', 'high', 'max'] as const
const EXPORT_FORMAT = 'profer-agent-presets'
const EXPORT_VERSION = 1
/** 重名冲突时追加的后缀 */
const IMPORT_NAME_SUFFIX = '（导入）'

/**
 * 序列化预设为导出文件 JSON 字符串（内置与自定义通用，剥离 id/isBuiltin/时间戳）。
 * 纯函数：文件写盘与保存对话框由 IPC 层负责。
 */
export function serializeAgentPresetsForExport(presets: AgentPreset[], exportedAt = new Date()): string {
  const file: AgentPresetExportFile = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: exportedAt.toISOString(),
    presets: presets.map(toAgentPresetExportEntry),
  }
  return JSON.stringify(file, null, 2)
}

/** 导入校验错误（带条目定位，供整体拒绝时给出可读信息） */
class AgentPresetImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgentPresetImportError'
  }
}

function assertStringArray(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new AgentPresetImportError(`${label} 必须是字符串数组`)
  }
}

/** 校验单个导出条目；非法直接抛错（含条目定位），未知字段静默忽略（前向兼容） */
function assertImportEntry(entry: unknown, index: number): AgentPresetExportEntry {
  const at = `第 ${index + 1} 个预设`
  if (typeof entry !== 'object' || entry === null) throw new AgentPresetImportError(`${at}不是对象`)
  const value = entry as Record<string, unknown>

  if (typeof value.name !== 'string' || !value.name.trim()) throw new AgentPresetImportError(`${at}的 name 缺失或为空`)
  if (value.description !== undefined && typeof value.description !== 'string') {
    throw new AgentPresetImportError(`${at}的 description 必须是字符串`)
  }
  if (value.promptSections !== undefined) assertStringArray(value.promptSections, `${at}的 promptSections`)
  if (value.suppressPromptSections !== undefined) {
    assertStringArray(value.suppressPromptSections, `${at}的 suppressPromptSections`)
    const invalid = (value.suppressPromptSections as string[]).filter((k) => !AGENT_PRESET_SUPPRESS_KEYS.includes(k as AgentPresetSuppressKey))
    if (invalid.length > 0) throw new AgentPresetImportError(`${at}的 suppressPromptSections 含非法 key: ${invalid.join(', ')}`)
  }
  if (value.disabledToolGroups !== undefined) {
    assertStringArray(value.disabledToolGroups, `${at}的 disabledToolGroups`)
    const invalid = (value.disabledToolGroups as string[]).filter((g) => !AGENT_PRESET_TOOL_GROUPS.includes(g as AgentPresetToolGroup))
    if (invalid.length > 0) throw new AgentPresetImportError(`${at}的 disabledToolGroups 含非法工具组: ${invalid.join(', ')}`)
  }
  if (value.disabledTools !== undefined) {
    assertStringArray(value.disabledTools, `${at}的 disabledTools`)
    // 导入文件可能来自旧版本，允许旧工具名但按正式名校验。
    const invalid = (value.disabledTools as string[]).filter((t) =>
      !AGENT_PRESET_TOOL_NAMES.includes(t as (typeof AGENT_PRESET_TOOL_NAMES)[number]))
    if (invalid.length > 0) throw new AgentPresetImportError(`${at}的 disabledTools 含非法单工具短名: ${invalid.join(', ')}`)
  }
  if (value.channelId !== undefined && (typeof value.channelId !== 'string' || !value.channelId.trim())) {
    throw new AgentPresetImportError(`${at}的 channelId 必须是非空字符串`)
  }
  if (value.modelId !== undefined && (typeof value.modelId !== 'string' || !value.modelId.trim())) {
    throw new AgentPresetImportError(`${at}的 modelId 必须是非空字符串`)
  }
  if (typeof value.channelId === 'string' && value.channelId.trim() && !(typeof value.modelId === 'string' && value.modelId.trim())) {
    throw new AgentPresetImportError(`${at}绑定 channelId 时必须同时提供 modelId`)
  }
  if (value.effort !== undefined && !AGENT_EFFORT_VALUES.includes(value.effort as (typeof AGENT_EFFORT_VALUES)[number])) {
    throw new AgentPresetImportError(`${at}的 effort 非法: ${String(value.effort)}（合法值: ${AGENT_EFFORT_VALUES.join(' / ')}）`)
  }
  if (value.permissionMode !== undefined && !PROFER_PERMISSION_MODES.includes(value.permissionMode as ProferPermissionMode)) {
    throw new AgentPresetImportError(`${at}的 permissionMode 非法: ${String(value.permissionMode)}（合法值: ${PROFER_PERMISSION_MODES.join(' / ')}）`)
  }
  if (value.skillSlugs !== undefined) assertStringArray(value.skillSlugs, `${at}的 skillSlugs`)
  if (value.mcpServerNames !== undefined) assertStringArray(value.mcpServerNames, `${at}的 mcpServerNames`)
  if (value.allowSubagents !== undefined && typeof value.allowSubagents !== 'boolean') {
    throw new AgentPresetImportError(`${at}的 allowSubagents 必须是布尔值`)
  }
  if (value.basePresetId !== undefined) {
    if (typeof value.basePresetId !== 'string' || !BUILTIN_AGENT_PRESETS.some((b) => b.id === value.basePresetId)) {
      throw new AgentPresetImportError(`${at}的 basePresetId 必须是内置预设 ID（${BUILTIN_AGENT_PRESETS.map((b) => b.id).join(' / ')}）`)
    }
  }

  return {
    name: value.name.trim(),
    description: typeof value.description === 'string' ? value.description.trim() : '',
    ...(Array.isArray(value.promptSections) && { promptSections: value.promptSections as string[] }),
    ...(Array.isArray(value.suppressPromptSections) && { suppressPromptSections: value.suppressPromptSections as AgentPresetSuppressKey[] }),
    ...(Array.isArray(value.disabledToolGroups) && { disabledToolGroups: value.disabledToolGroups as AgentPresetToolGroup[] }),
    ...(Array.isArray(value.disabledTools) && { disabledTools: value.disabledTools as string[] }),
    ...(typeof value.channelId === 'string' && { channelId: value.channelId.trim() }),
    ...(typeof value.modelId === 'string' && { modelId: value.modelId.trim() }),
    ...(value.effort !== undefined && { effort: value.effort as AgentEffort }),
    ...(value.permissionMode !== undefined && { permissionMode: value.permissionMode as ProferPermissionMode }),
    ...(value.skillSlugs !== undefined && { skillSlugs: value.skillSlugs as string[] }),
    ...(Array.isArray(value.mcpServerNames) && { mcpServerNames: value.mcpServerNames as string[] }),
    ...(value.allowSubagents !== undefined && { allowSubagents: value.allowSubagents as boolean }),
    ...(typeof value.basePresetId === 'string' && { basePresetId: value.basePresetId }),
  }
}

/**
 * 从导出文件 JSON 导入预设到工作区。
 *
 * 语义：整体校验先行（任一非法条目则全部拒绝，保证原子性）；
 * 通过后逐条创建自定义预设（新 UUID，不保留源 ID），重名自动追加「（导入）」后缀。
 */
export function importAgentPresets(workspaceSlug: string | undefined, jsonText: string): AgentPresetImportResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    throw new AgentPresetImportError('文件不是合法的 JSON')
  }

  if (typeof parsed !== 'object' || parsed === null) throw new AgentPresetImportError('文件内容必须是 JSON 对象')
  const envelope = parsed as Record<string, unknown>
  if (envelope.format !== EXPORT_FORMAT) {
    throw new AgentPresetImportError(`不是 Profer 预设导出文件（format 应为 ${EXPORT_FORMAT}）`)
  }
  if (envelope.version !== EXPORT_VERSION) {
    throw new AgentPresetImportError(`导出文件版本不受支持: ${String(envelope.version)}（当前支持 ${EXPORT_VERSION}）`)
  }
  if (!Array.isArray(envelope.presets)) throw new AgentPresetImportError('导出文件缺少 presets 数组')
  if (envelope.presets.length === 0) throw new AgentPresetImportError('导出文件不包含任何预设')

  const entries = envelope.presets.map((entry, index) => assertImportEntry(entry, index))

  // 重名检测：与内置 + 已有自定义对比，冲突时追加后缀
  const existingNames = new Set(listAgentPresets(workspaceSlug).map((p) => p.name))
  const imported: AgentPreset[] = []
  const renamedNames: string[] = []
  for (const entry of entries) {
    const conflicts = existingNames.has(entry.name)
    const finalName = conflicts ? `${entry.name}${IMPORT_NAME_SUFFIX}` : entry.name
    if (conflicts) renamedNames.push(entry.name)
    imported.push(createAgentPreset(workspaceSlug, { ...entry, name: finalName }))
    existingNames.add(finalName)
  }

  console.log(`[Agent 预设] 已导入 ${imported.length} 个预设: ${imported.map((p) => p.name).join(' / ')}`)
  return { imported, renamedNames }
}

// ============================================================
// 会话绑定辅助
// ============================================================

/**
 * 规范化会话预设 ID：内置/该工作区自定义存在则保留，缺失/未知 → standard（历史会话兼容）。
 *
 * 注意：不能用 shared 的 normalizePresetId——它只认内置 ID，自定义预设会被误回退。
 */
export function normalizeSessionPresetId(workspaceSlug: string | undefined, presetId: string | undefined): string {
  // 空串与 undefined 都表示「渲染层没有明确选择」：按文档回退 standard，
  // 不能把「没选」落成空 presetId，否则新会话创建后发送会被预设校验拦下。
  if (presetId === undefined || !presetId.trim()) return DEFAULT_PRESET_ID
  return resolvePresetId(workspaceSlug, presetId)
}
