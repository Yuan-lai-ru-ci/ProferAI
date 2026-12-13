/**
 * Agent 预设的有效运行策略。
 *
 * 该模块只包含与运行时无关的策略解释，不读取文件、不访问 Electron 或 MCP。
 * Manager 负责解析/合并预设；runtime 在一次 query 开始时创建并冻结本快照，
 * 后续会话切换只影响下一轮 query。
 */

import type {
  AgentPreset,
  AgentPresetScope,
  AgentPresetToolGroup,
  AgentPresetSuppressKey,
  PresetReference,
} from './agent-preset'
import type { AgentEffort, ProferPermissionMode } from './agent'
import { PROFER_DEFAULT_PERMISSION_MODE } from './agent'
import {
  AGENT_PRESET_CAPABILITY_GROUPS,
  getAgentPresetCapabilityTool,
  getAgentPresetCapabilityTools,
  AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP,
} from './agent-preset'

export type EffectiveAgentPresetPolicySource =
  | 'builtin'
  | 'global'
  | 'workspace'

export type EffectiveAgentPresetSnapshot = Omit<
  AgentPreset,
  'promptSections' | 'suppressPromptSections' | 'disabledToolGroups' | 'disabledTools' | 'skillSlugs' | 'mcpServerNames'
> & {
  readonly promptSections?: readonly string[]
  readonly suppressPromptSections?: readonly AgentPresetSuppressKey[]
  readonly disabledToolGroups?: readonly AgentPresetToolGroup[]
  readonly disabledTools?: readonly string[]
  readonly skillSlugs?: readonly string[]
  readonly mcpServerNames?: readonly string[]
}

/** 单次手动直发只允许收紧范围，字段缺省时沿用岗位与运行环境。 */
export interface TurnResourcePolicy {
  readonly skipSkillsOnce?: true
  readonly skipUserMcpOnce?: true
  readonly skipMemoryReadOnce?: true
  readonly skipMemoryWriteOnce?: true
  readonly skipDelegationOnce?: true
  readonly skipAutomationOnce?: true
  readonly skipGoalOnce?: true
}

export interface EffectiveAgentPresetPolicy extends TurnResourcePolicy {
  /** 当前运行使用的、已经完成基座合并的预设快照。 */
  readonly preset: EffectiveAgentPresetSnapshot
  /** 解析该预设时使用的稳定引用。 */
  readonly presetReference: Readonly<PresetReference>
  /** 组级禁用结果；allowSubagents=false 会统一折算为 collaboration。 */
  readonly disabledToolGroups: readonly AgentPresetToolGroup[]
  /** 单工具禁用结果；undefined 与空数组均表示没有单工具额外禁用。 */
  readonly disabledTools?: readonly string[]
  /** 预设显式隐藏段与组级禁用自动映射的并集。 */
  readonly suppressPromptSections: readonly AgentPresetSuppressKey[]
  /** undefined=不裁剪，空数组=不加载任何 Skill，非空数组=白名单。 */
  readonly allowedSkillSlugs?: readonly string[]
  /** undefined=不裁剪，空数组=不加载任何用户 MCP，非空数组=白名单。 */
  readonly allowedMcpServerNames?: readonly string[]
  /** 当前运行已经加载的 MCP 名称；由 runtime 注入完成后替换为新快照。 */
  readonly loadedMcpServerNames?: readonly string[]
  /** 预设对协作子 Agent 的策略意图；false 会统一禁用 collaboration 组。 */
  readonly allowSubagents: boolean
  /** runtime 理论能力；由编排器注入，不受预设本身伪造。 */
  readonly runtimeSupportsSubagents: boolean
  /** 当前 session 在 runtime 与预设门禁共同作用下的实际能力。 */
  readonly sessionCanUseSubagents: boolean
  readonly permissionMode: ProferPermissionMode
  readonly effort?: AgentEffort
  /** 会话级 PPT gate 结果；策略快照生成后不再随 UI 改变。 */
  readonly pptCapabilityActive: boolean
  readonly source: EffectiveAgentPresetPolicySource
}

export interface EffectiveAgentPresetPolicyOptions {
  /** 调用方请求的权限模式；只能保持或收紧预设声明的上限。 */
  permissionMode?: ProferPermissionMode
  /** 仅可信宿主根据已持久化的用户授权传入；可替换预设模式，不改变能力禁用。 */
  userPermissionMode?: ProferPermissionMode
  /** Profer 内部 Goal 循环需要保持无人值守权限语义。 */
  triggeredBy?: 'goal'
  pptCapabilityActive?: boolean
  loadedMcpServerNames?: readonly string[]
  /** runtime 理论上是否支持子 Agent；默认 false，避免静态信息意外放权。 */
  runtimeSupportsSubagents?: boolean
}

/**
 * 解析预设与调用方请求的最终权限模式。
 * 权限等级按 plan（最严格）→ auto → bypassPermissions（最宽松）排序，
 * 因此外部入口不能借由 override 静默放宽预设权限。
 */
export function resolveEffectivePermissionMode(
  presetPermissionMode: ProferPermissionMode | undefined,
  requestedOverride?: ProferPermissionMode,
): ProferPermissionMode {
  const presetMode = presetPermissionMode ?? PROFER_DEFAULT_PERMISSION_MODE
  if (!requestedOverride) return presetMode
  const strictness: Record<ProferPermissionMode, number> = {
    plan: 0,
    auto: 1,
    bypassPermissions: 2,
  }
  return strictness[requestedOverride] < strictness[presetMode] ? requestedOverride : presetMode
}

function sourceForScope(
  scope: AgentPresetScope | undefined,
): EffectiveAgentPresetPolicySource {
  if (scope === 'user-global') return 'global'
  if (scope === 'workspace') return 'workspace'
  return 'builtin'
}

function uniqueStrings(values: readonly string[] | undefined): readonly string[] {
  if (!values || values.length === 0) return Object.freeze([]) as readonly string[]
  return Object.freeze([...new Set(values)])
}

function clonePreset(preset: AgentPreset): EffectiveAgentPresetSnapshot {
  // 复制策略中会被 runtime 读取的数组，避免 Manager/UI 后续修改原对象污染当前 query。
  return Object.freeze({
    ...preset,
    ...(preset.promptSections !== undefined && {
      promptSections: Object.freeze([...preset.promptSections]),
    }),
    ...(preset.suppressPromptSections !== undefined && {
      suppressPromptSections: Object.freeze([...preset.suppressPromptSections]),
    }),
    ...(preset.disabledToolGroups !== undefined && {
      disabledToolGroups: Object.freeze([...preset.disabledToolGroups]),
    }),
    ...(preset.disabledTools !== undefined && {
      disabledTools: Object.freeze([...preset.disabledTools]),
    }),
    ...(preset.skillSlugs !== undefined && {
      skillSlugs: Object.freeze([...preset.skillSlugs]),
    }),
    ...(preset.mcpServerNames !== undefined && {
      mcpServerNames: Object.freeze([...preset.mcpServerNames]),
    }),
  })
}

/**
 * 从 Manager 已解析的预设创建一次 query 的不可变策略快照。
 *
 * 注意：这里刻意保留 undefined 与 [] 的区别，供 Skill/MCP loader 正确表达
 * “不裁剪”与“全部禁用”。permissionMode 的默认值与现有编排器一致。
 */
export function createEffectiveAgentPresetPolicy(
  preset: AgentPreset,
  presetReference: PresetReference,
  options: EffectiveAgentPresetPolicyOptions = {},
): EffectiveAgentPresetPolicy {
  const disabledToolGroups = new Set<AgentPresetToolGroup>(preset.disabledToolGroups ?? [])
  if (preset.allowSubagents === false || options.runtimeSupportsSubagents === false) {
    disabledToolGroups.add('collaboration')
  }

  const policy: EffectiveAgentPresetPolicy = {
    preset: clonePreset(preset),
    presetReference: Object.freeze({ ...presetReference }),
    disabledToolGroups: Object.freeze([...disabledToolGroups]),
    ...(preset.disabledTools !== undefined && {
      disabledTools: uniqueStrings(preset.disabledTools),
    }),
    suppressPromptSections: Object.freeze([
      ...new Set([
        ...(preset.suppressPromptSections ?? []),
        ...[...disabledToolGroups]
          .map((group) => AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP[group])
          .filter((key): key is AgentPresetSuppressKey => key !== undefined),
      ]),
    ]),
    ...(preset.skillSlugs !== undefined && {
      allowedSkillSlugs: uniqueStrings(preset.skillSlugs),
    }),
    ...(preset.mcpServerNames !== undefined && {
      allowedMcpServerNames: uniqueStrings(preset.mcpServerNames),
    }),
    ...(options.loadedMcpServerNames !== undefined && {
      loadedMcpServerNames: uniqueStrings(options.loadedMcpServerNames),
    }),
    allowSubagents: !disabledToolGroups.has('collaboration'),
    runtimeSupportsSubagents: options.runtimeSupportsSubagents === true,
    sessionCanUseSubagents: options.runtimeSupportsSubagents === true && !disabledToolGroups.has('collaboration'),
    // Goal 持续执行不改变用户或预设授予的权限级别。
    permissionMode: resolveEffectivePermissionMode(options.userPermissionMode ?? preset.permissionMode, options.permissionMode),
    ...(preset.effort !== undefined && { effort: preset.effort }),
    pptCapabilityActive: options.pptCapabilityActive === true,
    source: sourceForScope(presetReference.presetScope ?? preset.scope),
  }
  return Object.freeze(policy)
}

export const WORK_CONTRACT_LABELS = {
  skipMemoryReadOnce: '记忆读取',
  skipMemoryWriteOnce: '全局记忆追加',
  skipDelegationOnce: '子任务委派',
  skipAutomationOnce: '定时任务',
  skipGoalOnce: 'Goal 提议',
} as const

export const WORK_CONTRACT_KEYS = Object.keys(WORK_CONTRACT_LABELS) as (keyof typeof WORK_CONTRACT_LABELS)[]

export function hasWorkContract(input: TurnResourcePolicy): boolean {
  return WORK_CONTRACT_KEYS.some(key => input[key] === true)
}

export function describeTurnResources(input: TurnResourcePolicy): string {
  const skipped = [input.skipSkillsOnce && 'Skill', input.skipUserMcpOnce && '用户 MCP'].filter(Boolean)
  const restricted = WORK_CONTRACT_KEYS.filter(key => input[key]).map(key => WORK_CONTRACT_LABELS[key])
  return [skipped.length && `不加载 ${skipped.join('、')}`, restricted.length && `关闭${restricted.join('、')}`].filter(Boolean).join('；')
}

/** 仅传递单轮选项，不复制消息上下文。 */
export function turnResourceOptions(input: TurnResourcePolicy): TurnResourcePolicy {
  return {
    ...(input.skipSkillsOnce === true && { skipSkillsOnce: true as const }),
    ...(input.skipUserMcpOnce === true && { skipUserMcpOnce: true as const }),
    ...Object.fromEntries(WORK_CONTRACT_KEYS.filter(key => input[key] === true).map(key => [key, true])),
  }
}

function taskRestrictions(input: TurnResourcePolicy) {
  const tools = new Set<string>()
  const groups = new Set<AgentPresetToolGroup>()
  if (input.skipMemoryReadOnce && input.skipMemoryWriteOnce) groups.add('memory')
  if (input.skipMemoryReadOnce) ['search_memory', 'search_global_memory', 'read_global_memory'].forEach(name => tools.add(name))
  if (input.skipMemoryWriteOnce) tools.add('append_global_memory')
  if (input.skipDelegationOnce) groups.add('collaboration')
  if (input.skipAutomationOnce) {
    for (const name of ['list_automations', 'get_automation', 'create_automation', 'update_automation', 'delete_automation', 'run_automation_now']) tools.add(name)
  }
  if (input.skipGoalOnce) tools.add('propose_goal')
  return { tools, groups }
}

/** 在岗位与委派策略收敛后只收紧当前轮次，不改写预设。 */
export function applyTurnResourcePolicy(policy: EffectiveAgentPresetPolicy, input?: TurnResourcePolicy): EffectiveAgentPresetPolicy {
  if (!input || (!input.skipSkillsOnce && !input.skipUserMcpOnce && !hasWorkContract(input))) return policy
  const choices = { ...turnResourceOptions(policy), ...turnResourceOptions(input) }
  const { tools, groups } = taskRestrictions(choices)
  const suppress = new Set(policy.suppressPromptSections)
  for (const group of groups) {
    const section = AGENT_PRESET_TOOL_GROUP_SUPPRESS_MAP[group]
    if (section) suppress.add(section)
  }
  return Object.freeze({
    ...policy,
    ...choices,
    ...(choices.skipSkillsOnce && { allowedSkillSlugs: Object.freeze([]) }),
    ...(choices.skipUserMcpOnce && { allowedMcpServerNames: Object.freeze([]) }),
    ...(choices.skipDelegationOnce && { allowSubagents: false, sessionCanUseSubagents: false }),
    ...(tools.size > 0 && { disabledTools: uniqueStrings([...(policy.disabledTools ?? []), ...tools]) }),
    ...(groups.size > 0 && { disabledToolGroups: Object.freeze([...new Set([...policy.disabledToolGroups, ...groups])]), suppressPromptSections: Object.freeze([...suppress]) }),
  })
}

export function withLoadedMcpServerNames(
  policy: EffectiveAgentPresetPolicy,
  loadedMcpServerNames: readonly string[],
): EffectiveAgentPresetPolicy {
  return Object.freeze({
    ...policy,
    loadedMcpServerNames: uniqueStrings(loadedMcpServerNames),
  })
}

export function isEffectiveAgentPresetToolGroupDisabled(
  policy: EffectiveAgentPresetPolicy,
  group: AgentPresetToolGroup,
): boolean {
  return policy.disabledToolGroups.includes(group)
}

function shortToolName(toolName: string): string {
  return toolName.split('__').at(-1) ?? toolName
}

export function isEffectiveAgentPresetToolDisabled(
  policy: EffectiveAgentPresetPolicy,
  toolName: string,
): boolean {
  const shortName = shortToolName(toolName)
  if (shortName === 'create_skin') {
    if (!isEffectiveAgentPresetSkillAllowed(policy, 'profer-theme-authoring')) return true
    // 旧 image 整组禁用曾包含安装。默认全量 Skill 仍可制作包，但不能自动恢复安装。
    if (policy.disabledToolGroups.includes('image') && !policy.allowedSkillSlugs) return true
  }
  if (policy.disabledTools?.includes(shortName) === true) return true
  return AGENT_PRESET_CAPABILITY_GROUPS.some(
    (group) => policy.disabledToolGroups.includes(group.id) && (group.toolNames as readonly string[]).includes(shortName),
  )
}

/** 返回包含组级禁用和单工具禁用的统一短名集合。 */
export function getEffectiveDisabledToolNames(
  policy: EffectiveAgentPresetPolicy,
): readonly string[] {
  const names = new Set(policy.disabledTools ?? [])
  for (const group of AGENT_PRESET_CAPABILITY_GROUPS) {
    if (policy.disabledToolGroups.includes(group.id)) {
      for (const toolName of group.toolNames) names.add(toolName)
    }
  }
  if (isEffectiveAgentPresetToolDisabled(policy, 'create_skin')) names.add('create_skin')
  return Object.freeze([...names])
}

export function isEffectiveAgentPresetSkillAllowed(
  policy: EffectiveAgentPresetPolicy,
  skillSlug: string,
): boolean {
  return policy.allowedSkillSlugs === undefined || policy.allowedSkillSlugs.includes(skillSlug)
}

export function isEffectiveAgentPresetMcpServerAllowed(
  policy: EffectiveAgentPresetPolicy,
  serverName: string,
): boolean {
  return policy.allowedMcpServerNames === undefined || policy.allowedMcpServerNames.includes(serverName)
}

export type WorkPolicyRestriction = 'preset-group' | 'preset-tool' | 'runtime' | 'dependency' | 'session' | 'task'
export interface WorkPolicyGroup {
  id: AgentPresetToolGroup | 'other'
  label: string
  tools: { name: string; label: string; reason: WorkPolicyRestriction | null }[]
}

/** 仅投影策略边界。null 表示不额外限制，[] 表示全部关闭；不代表工具已加载。 */
export interface WorkPolicySummary extends TurnResourcePolicy {
  supportsTurnSkills?: true
  supportsTurnUserMcp?: true
  supportsWorkContract?: true
  phase: 'running' | 'preview'
  presetName: string
  source: EffectiveAgentPresetPolicySource
  permissionMode: ProferPermissionMode
  canDelegate: boolean
  /** 旧版 Core 只提供禁用摘要，无逐项说明。 */
  groups?: WorkPolicyGroup[]
  defaultMode?: ProferPermissionMode
  delegationReason?: 'runtime' | 'preset' | 'session' | 'tools' | 'task'
  skills: readonly string[] | null
  mcpServers: readonly string[] | null
  disabledGroups: string[]
  disabledTools: string[]
}

/** 预览只收紧已有策略；运行中始终显示已冻结的范围。 */
export function previewTurnPolicy(policy: WorkPolicySummary, choices: TurnResourcePolicy): WorkPolicySummary {
  if (policy.phase !== 'preview') return policy
  const selected = turnResourceOptions(choices)
  if (!Object.keys(selected).length) return policy
  const { tools, groups } = taskRestrictions(selected)
  const catalog = policy.groups?.map(group => ({
    ...group,
    tools: group.tools.map(tool => {
      if (tool.reason) return tool
      if (tools.has(tool.name) || (group.id !== 'other' && groups.has(group.id))) return { ...tool, reason: 'task' as const }
      if (selected.skipSkillsOnce && tool.name === 'create_skin') return { ...tool, reason: 'dependency' as const }
      return tool
    }),
  }))
  const other = catalog?.find(group => group.id === 'other')
  if (selected.skipGoalOnce && other && !other.tools.some(tool => tool.name === 'propose_goal')) {
    other.tools.push({ name: 'propose_goal', label: '提议 Goal', reason: 'task' })
  }
  const disabledGroups = new Set(policy.disabledGroups)
  const disabledTools = new Set(policy.disabledTools)
  for (const group of catalog ?? []) for (const tool of group.tools) {
    if (group.id !== 'other' && groups.has(group.id)) disabledTools.delete(tool.label)
    else if (tool.reason === 'task' || tool.reason === 'dependency') disabledTools.add(tool.label)
  }
  for (const group of catalog ?? []) if (group.id !== 'other' && groups.has(group.id)) disabledGroups.add(group.label)
  return {
    ...policy,
    ...selected,
    groups: catalog,
    disabledGroups: [...disabledGroups],
    disabledTools: [...disabledTools],
    ...(selected.skipSkillsOnce && { skills: [] }),
    ...(selected.skipUserMcpOnce && { mcpServers: [] }),
    ...(selected.skipDelegationOnce && policy.canDelegate && { canDelegate: false, delegationReason: 'task' as const }),
  }
}

export function projectWorkPolicy(
  policy: EffectiveAgentPresetPolicy,
  phase: WorkPolicySummary['phase'],
  permissionMode = policy.permissionMode,
): WorkPolicySummary {
  const groups = AGENT_PRESET_CAPABILITY_GROUPS.filter(group => policy.disabledToolGroups.includes(group.id))
  const grouped = new Set(groups.flatMap(group => group.toolNames))
  const disabled = new Set(getEffectiveDisabledToolNames(policy))
  const preset = policy.preset
  const task = taskRestrictions(policy)
  const delegationReason = !policy.runtimeSupportsSubagents ? 'runtime'
    : preset.allowSubagents === false || preset.disabledToolGroups?.includes('collaboration') ? 'preset'
    : policy.skipDelegationOnce ? 'task'
    : !policy.sessionCanUseSubagents ? 'session'
    : disabled.has('delegate_agent') && disabled.has('delegate_agents') ? 'tools' : undefined

  // 仅解释已有规则。不把“未被裁剪”当成已注册、已连接或已批准。
  function reasonFor(name: string, group?: AgentPresetToolGroup): WorkPolicyRestriction | null {
    if (group && preset.disabledToolGroups?.includes(group)) return 'preset-group'
    if (group === 'collaboration' && preset.allowSubagents === false) return 'preset-group'
    if (group === 'collaboration' && !policy.runtimeSupportsSubagents) return 'runtime'
    if (preset.disabledTools?.includes(name) && disabled.has(name)) return 'preset-tool'
    if (task.tools.has(name) || (group && task.groups.has(group))) return 'task'
    if (group && policy.disabledToolGroups.includes(group)) return 'session'
    if (group === 'collaboration' && !policy.sessionCanUseSubagents && (name === 'delegate_agent' || name === 'delegate_agents')) return 'session'
    if (!disabled.has(name)) return null
    if (name === 'create_skin' && !policy.disabledTools?.includes(name)) return 'dependency'
    return 'session'
  }
  const groupLabel = (group: { id: AgentPresetToolGroup; label: string }) => group.id === 'mcp' ? 'MCP 连接管理' : group.label
  const catalog: WorkPolicyGroup[] = AGENT_PRESET_CAPABILITY_GROUPS.map(group => ({
    id: group.id, label: groupLabel(group),
    tools: group.tools.map(({ name, label }) => ({ name, label, reason: reasonFor(name, group.id) })),
  }))
  const known = new Set(catalog.flatMap(group => group.tools.map(tool => tool.name)))
  const other = new Set([...getAgentPresetCapabilityTools().map(tool => tool.name), ...disabled].filter(name => !known.has(name)))
  if (other.size) catalog.push({ id: 'other', label: '其他工具', tools: [...other].map(name => ({
    name, label: name === 'propose_goal' ? '提议 Goal' : name.startsWith('mcp__') ? name : getAgentPresetCapabilityTool(name)?.label ?? name, reason: reasonFor(name),
  })) })
  return {
    phase,
    supportsTurnSkills: true,
    supportsTurnUserMcp: true,
    supportsWorkContract: true,
    ...turnResourceOptions(policy),
    presetName: policy.preset.name,
    source: policy.source,
    permissionMode,
    canDelegate: !delegationReason,
    delegationReason,
    groups: catalog,
    defaultMode: preset.permissionMode ?? PROFER_DEFAULT_PERMISSION_MODE,
    skills: policy.allowedSkillSlugs ?? null,
    mcpServers: policy.allowedMcpServerNames ?? null,
    disabledGroups: groups.map(groupLabel),
    disabledTools: [...disabled]
      .filter(name => !grouped.has(name))
      .map(name => name === 'propose_goal' ? '提议 Goal' : name.startsWith('mcp__') ? name : getAgentPresetCapabilityTool(name)?.label ?? name),
  }
}
