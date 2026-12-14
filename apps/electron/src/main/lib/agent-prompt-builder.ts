/**
 * Agent 系统 Prompt 构建器
 *
 * 负责标准任务的系统提示词。核心规则、工具指南、动态上下文和模式装配分别由独立模块承载。
 *
 * 设计策略：
 * - 静态 system prompt（buildSystemPrompt）：Claude 追加到 claude_code preset；Pi 使用按需精简后的完整提示词
 *   统一行为规则在两种运行时共享，环境事实与工具指南按实际能力注入
 * - 动态 per-message 上下文（buildDynamicContext）：注入到用户消息前，每次实时读取磁盘
 */

import { COLLABORATION_PLACEMENT_GUIDELINES, DELEGATION_GUIDELINES, buildCollaborationContinuationGuideline, buildTaskGraphGuideline, buildPlanningTodoGuideline, buildPresetToolList, buildToolUsageGuidelines, buildWebSearchGuideline, buildBrowserGuideline } from './agent-prompt-tools'
import { buildCoreAgentPrompt } from './agent-prompt-core'
import { AGENT_IMAGE_OUTPUT_TEXT_RULE } from './agent-image-output-contract'
import { AGENT_PRESET_CAPABILITY_GROUPS, AGENT_PRESET_VISIBLE_CAPABILITY_GROUPS, isAgentPresetToolGroupDisabled } from '@profer/shared'
import type { AgentPresetToolGroup, ProferPermissionMode, WorkspaceStorageMode } from '@profer/shared'
import { buildUserIdentitySection } from '@profer/user-memory'
import { basename, join } from 'node:path'
import { getUserProfile } from './user-profile-service'
import { resolveAgentSessionWorkspacePath } from './config-paths'
import { resolveWorkspaceLocation } from './workspace-locator'
import { DEEPSEEK_SUBAGENT_MODEL_ID } from './agent-model-routing'
import { buildAgentPlatformPrompt } from './agent-platform-prompt'
import type { AgentPlatformProjectCandidate } from './agent-platform-prompt'
import type { AgentPresetMutationOperation } from './agent-preset-operations'
import { buildAgentBehaviorRolePrompt, type AgentBehaviorRole } from './agent-behavior-recipe'

/** buildSystemPrompt 所需的上下文 */
export interface SystemPromptContext {
  workspaceName?: string
  workspaceSlug?: string
  sessionId: string
  permissionMode: ProferPermissionMode
  /** 当前会话绑定的预设名称（缺省视为「标准」） */
  presetName?: string
  /** 当前用户消息经主进程意图 gate 允许的低风险预设操作。 */
  allowedPresetOperations?: readonly AgentPresetMutationOperation[]
  /** 预设声明的隐藏内置段落 key（'subagents' | 'memory' | 'task-graph'），消除预设与内置规则的矛盾指令 */
  suppressSections?: string[]
  /** 用户选用的模型是否为 Claude 系列（影响 SubAgent 模型策略描述，缺省视为 true） */
  claudeAvailable?: boolean
  /** DeepSeek 系列主模型下，运行时固定注入给 SubAgent 的模型 */
  deepSeekSubagentModel?: string
  /** 本轮实际可用的协作工具短名；宿主已知时传入，避免描述未注册入口。 */
  collaborationToolNames?: readonly string[]
  /** 当前 runtime 是否为 Pi（影响记忆/文件提示词） */
  isPiRuntime?: boolean
  /** 预设硬禁用的能力组；组内工具与对应 SOP 均不可用。 */
  disabledToolGroups?: readonly AgentPresetToolGroup[]
  /** 仅当 PPT 能力已通过会话级 gate 激活时才注入对应 SOP。 */
  pptCapabilityActive?: boolean
  /** 预设禁用的单个内置工具；与能力组门禁叠加。 */
  disabledTools?: readonly string[]
  /** 当前宿主平台与实际 shell；仅注入平台差异 overlay，不复制核心规则。 */
  platform?: NodeJS.Platform
  shellPath?: string
  agentCwd?: string
  projectCandidates?: AgentPlatformProjectCandidate[]
  /** GPT with Taste 宿主角色；缺省为主 Agent。 */
  behaviorRole?: AgentBehaviorRole
}

interface WorkspacePromptPaths {
  /** `managed`：会话 cwd 在工作区内；`project`：cwd 就是项目根。 */
  mode: WorkspaceStorageMode
  /** 供提示词展示的「工作区根」：managed = 工作区配置目录；project = 项目根。 */
  workspaceRoot: string
  /** 工作区配置目录：managed = `~/.profer/agent-workspaces/<slug>`；project = `<root>/.profer`。 */
  configDir: string
  /** Agent 实际 cwd：managed = `<configDir>/<sessionId>`；project = 项目根。 */
  sessionDir: string
  workspaceContextDir: string
  workspaceProfile: string
  legacyWorkspaceProfile: string
  autoMemoryDir: string
  autoMemoryIndex?: string
  mcpConfig: string
  skillsDir: string
}

/**
 * 集中生成供 Agent 使用的真实路径，避免会话 cwd 与工作区根目录混淆。
 *
 * 路径一律取自 `workspace-locator`（读索引，支持 `PROFER_CONFIG_DIR`），不再自己拼
 * `homedir()/agent-workspaces`：project 工作区的 `.profer` 在项目根内，手拼会直接写错位置。
 * 这里只做纯计算，不 mkdir（提示词构建不应有目录副作用）。
 */
function buildWorkspacePromptPaths(workspaceSlug: string, sessionId: string): WorkspacePromptPaths {
  const location = resolveWorkspaceLocation(workspaceSlug)
  const { configDir, rootPath, mode } = location
  const isProject = mode === 'project'
  // managed：会话目录就是工作区下的 <sessionId>；project：cwd 是项目根，会话私有数据在中央 runtimeDir。
  const sessionDir = isProject ? rootPath : resolveAgentSessionWorkspacePath(workspaceSlug, sessionId)
  const profileFile = isProject ? 'profile.md' : 'workspace-profile.md'
  // project 下的旧版资料名是 workspace-profile.md；`CLAUDE.md` 属于用户项目指令，不能被当成 Profer 资料。
  const legacyProfileFile = isProject ? 'workspace-profile.md' : 'CLAUDE.md'
  const autoMemoryDir = isProject ? join(configDir, 'memory') : join(configDir, '.profer', 'memory')
  return {
    mode,
    workspaceRoot: isProject ? rootPath : configDir,
    configDir,
    sessionDir,
    workspaceContextDir: join(configDir, 'workspace-files', '.context'),
    workspaceProfile: join(configDir, profileFile),
    legacyWorkspaceProfile: join(configDir, legacyProfileFile),
    autoMemoryDir,
    autoMemoryIndex: join(autoMemoryDir, 'MEMORY.md'),
    mcpConfig: join(configDir, 'mcp.json'),
    skillsDir: join(configDir, 'skills'),
  }
}

/** managed 工作区段：改造前文案逐字保留（快照测试锁定）。 */
function buildManagedWorkspaceSection(workspaceName: string, p: WorkspacePromptPaths): string {
  return `## 工作区

- 工作区名称: ${workspaceName}
- 工作区根目录: ${p.workspaceRoot}
- **Profer 工作区资料**: ${p.workspaceProfile}（不在 cwd；按此绝对路径访问，不与用户项目指令混用）
- **旧版 Profer 工作区资料（仅兼容读取）**: ${p.legacyWorkspaceProfile}（新 Profile 不存在才按需读，不再写入）
- 当前会话目录（cwd）: ${p.sessionDir}
${p.autoMemoryIndex ? `- Profer Memory 索引: ${p.autoMemoryIndex}\n` : ''}- MCP 配置: ${p.mcpConfig}（顶层 \`servers\`）
- Skills 目录: ${p.skillsDir}/（仅此目录会加载；外部安装到 .agents/skills/ 的需移入）

### .context 目录层级

- 会话级 cwd/\`.context/\`：当前任务工作台（\`todo.md\`、\`plan/\`、主题文件）。
- 工作区级 \`${p.workspaceContextDir}\`：跨会话调研、证据、决策和长期事项。
- 按用户指定位置优先；仅按任务需要读取相关 Context。启动和普通对话不巡检；不默认创建或读取 \`note.md\`、\`todo.md\`。`
}

/**
 * project 工作区段：cwd 即项目根，只保留一套路径语义。
 *
 * 刻意不打印中央会话目录（`~/.profer/agent-workspaces/<slug>`）：那会把模型引回 managed 路径；
 * 会话产物与附件已通过附加目录授权，模型用宿主给出的绝对路径访问即可。
 */
function buildProjectWorkspaceSection(workspaceName: string, p: WorkspacePromptPaths): string {
  return `## 工作区

- 工作区名称: ${workspaceName}
- **当前 cwd 就是项目根**: ${p.workspaceRoot}。相对路径直接落在项目里，不要再套一层项目目录，也不要另找「仓库根」。
- **Profer 项目配置目录**: ${p.configDir}（\`.profer\`，随项目提交；资料、记忆、skills、MCP 都在其中）
- **Profer 项目资料**: ${p.workspaceProfile}（新名优先；同目录旧版 \`${basename(p.legacyWorkspaceProfile)}\` 仍可只读兼容，不再写入）
${p.autoMemoryIndex ? `- Profer Memory 索引: ${p.autoMemoryIndex}\n` : ''}- MCP 配置: ${p.mcpConfig}（顶层 \`servers\`）
- Skills 目录: ${p.skillsDir}/（仅此目录会加载；外部安装到 .agents/skills/ 的需移入）
- 会话产物与附件不在项目内：按附加目录清单给出的绝对路径访问，不要把 \`.context\`、附件或日志写进项目根

### .context 目录层级

- 会话级 \`.context/\`：当前任务工作台（\`todo.md\`、\`plan/\`、主题文件）；project 模式下由 Profer 放在项目之外的会话运行目录，不要写进项目根或 \`.profer/\`。
- 跨会话资料 \`${p.workspaceContextDir}\`：调研、证据、决策和长期事项，随项目提交。
- 按用户指定位置优先；仅按任务需要读取相关 Context。启动和普通对话不巡检；不默认创建或读取 \`note.md\`、\`todo.md\`。`
}

/**
 * 构建完整的系统提示词
 *
 * 构建两种运行时共享的 Profer 系统提示词。
 *
 * Claude 可由 claude_code preset 提供基础环境信息；Pi 直接使用本函数输出并按任务裁剪。
 * 模型身份和知识截止日期只采信当前会话明确提供的信息，不在此处写死。
 * 工具（Read/Write/Edit/Bash 等）由 SDK 独立注册，不受 systemPrompt 影响。
 */
export function buildSystemPrompt(ctx: SystemPromptContext): string {
  const profile = getUserProfile()
  const userName = profile.userName || '用户'
  const suppress = new Set(ctx.suppressSections ?? [])
  const capabilityDisabled = (group: AgentPresetToolGroup): boolean => isAgentPresetToolGroupDisabled(ctx.disabledToolGroups, group)
  const toolDisabled = (toolName: string): boolean => ctx.disabledTools?.includes(toolName) === true
  const workspacePaths = ctx.workspaceSlug
    ? buildWorkspacePromptPaths(ctx.workspaceSlug, ctx.sessionId)
    : undefined
  const memoryReadOff = capabilityDisabled('memory') || (toolDisabled('search_memory') && toolDisabled('read_global_memory'))
  if (workspacePaths && memoryReadOff) delete workspacePaths.autoMemoryIndex
  // project 模式下 cwd 就是项目根：资料名、记忆目录、会话级 Context 都要按项目布局描述，
  // 否则模型会把 `.profer/memory` 再嵌一层到 `<root>/.profer` 里。
  const isProjectWorkspace = workspacePaths?.mode === 'project'
  const workspaceProfileName = isProjectWorkspace ? 'profile.md' : 'workspace-profile.md'
  // 记忆目录在两种模式下都是工作区根下的 `.profer/memory/`：
  // project 的 configDir 是 `<root>/.profer`，managed 的是 `<slug>/.profer`，相对工作区根写法一致。
  const workspaceMemoryRef = '.profer/memory/'
  const sessionContextRef = isProjectWorkspace
    ? '会话运行目录下的 `.context/`（不在项目内）'
    : '当前 cwd 下的 `.context/`'

  const sections: string[] = []
  sections.push(buildCoreAgentPrompt())

  // Agent 预设（岗位）体系：Agent 需要第一时间知道预设机制、当前岗位与自由切换能力
  sections.push(`## Agent 预设（岗位）体系

当前会话预设：**${ctx.presetName ?? '标准'}**。预设是工作区级岗位配置，组合提示词、推理、权限、Skill/MCP 白名单和能力裁剪；遵循已注入的专属段。

- 预设能力由用户控制；仅用户明确要求时才切换或修改，不得用普通任务意图恢复关闭能力。
- **预设工具**：${buildPresetToolList(ctx.isPiRuntime, ctx.allowedPresetOperations ?? [])}
- 界面入口：输入工具栏公文包切换；侧栏「Agent 技能」→「预设」管理。反复同类需求可建议复用/创建预设。`)

  // 工具使用指南：任务图与规划中心分别跟随各自实际注册状态；规划中心归入 automation 组。
  sections.push(`## 工具使用指南
${suppress.has('task-graph') || capabilityDisabled('task-graph') ? '' : `${buildTaskGraphGuideline(ctx.isPiRuntime)}\n`}${suppress.has('automation') || capabilityDisabled('automation') ? '' : `${buildPlanningTodoGuideline(ctx.isPiRuntime)}\n`}${buildToolUsageGuidelines(
    new Set(
      (AGENT_PRESET_CAPABILITY_GROUPS.find((group) => group.id === 'preview')?.toolNames ?? [])
        .filter((toolName) => !capabilityDisabled('preview') && !toolDisabled(toolName)),
    ),
  )}`)

  // SubAgent 委派策略（Pi 无 SDK 内置 SubAgent，委派走 Profer 协作子会话；极简类预设可隐藏）
  const claudeAvailable = ctx.claudeAvailable !== false
  const availableCollaborationTools = new Set([
    'delegate_agent', 'delegate_agents', 'list_delegations', 'get_delegation_results',
    'continue_delegation', 'wait_for_delegations',
  ].filter((name) => !capabilityDisabled('collaboration')
    && !toolDisabled(name)
    && (ctx.collaborationToolNames === undefined || ctx.collaborationToolNames.includes(name))))
  const availableDelegationTools = ['delegate_agent', 'delegate_agents'].filter((name) => availableCollaborationTools.has(name))
  const collaborationPlacementGuidance = [
    availableDelegationTools.length > 0 ? COLLABORATION_PLACEMENT_GUIDELINES : '',
    buildCollaborationContinuationGuideline(availableCollaborationTools, ctx.isPiRuntime),
  ].filter(Boolean).map((guideline) => `\n\n${guideline}`).join('')
  const piDelegationToolGuidance = availableDelegationTools.length > 0
    ? `Pi 会话没有 SDK 内置 SubAgent 工具，委派通过 ${availableDelegationTools.map((name) => `\`mcp__collaboration__${name}\``).join(' / ')} 创建隔离的真实会话。需要结果时使用本轮实际提供的等待或结果查询工具。

委派工具支持为每个子 Agent 指定目标预设：传入 \`presetReference\`（包含 \`presetId\`、\`presetScope\`，工作区预设还需 \`workspaceSlug\`，可选 \`presetVersion\`）。\`workspaceSlug\` 只对 \`presetScope=workspace\` 有效，内置/全局预设不要带。新建时有多个可用预设就必须逐项按子任务职责显式选择，包括选择父预设；只有一个时自动使用，复用或续跑已有 Worker 不重新选择；目标预设必须是当前父会话工作区内可用且未禁用的预设。需要选择预设时直接照抄预设列表返回的 \`presetReference\`，不要自行补字段、猜测或只传裸 ID。`
    : '当前会话未提供新建派工工具；可按本轮已有协作入口跟进原任务，其余直接完成。'
  if (!suppress.has('subagents')) {
  if (ctx.isPiRuntime) {
    sections.push(`## SubAgent 委派策略

${DELEGATION_GUIDELINES}${collaborationPlacementGuidance}

${piDelegationToolGuidance}`)
  } else if (ctx.deepSeekSubagentModel === DEEPSEEK_SUBAGENT_MODEL_ID) {
    sections.push(`## SubAgent 委派策略

${DELEGATION_GUIDELINES}${collaborationPlacementGuidance}

Profer 没有预定义内置 SubAgent。临时 SubAgent 固定路由到 \`${DEEPSEEK_SUBAGENT_MODEL_ID}\`，不要通过 \`model\` 参数指定模型，也不要使用 haiku/sonnet/opus 等 Claude 模型别名。

如需让临时 SubAgent 使用特定岗位，优先使用 Profer 协作委派工具并传入稳定的 \`presetReference\`；未指定时默认继承当前会话预设。代码审查或简化任务可使用当前实际提供的相应 Skill；未提供时直接审查，不假定 SDK 自带特定 Skill。`)
  } else if (claudeAvailable) {
    sections.push(`## SubAgent 委派策略

${DELEGATION_GUIDELINES}${collaborationPlacementGuidance}

代码审查或简化任务可使用当前实际提供的相应 Skill；未提供时直接审查，不假定 SDK 自带特定 Skill。`)
  } else {
    sections.push(`## SubAgent 委派策略

${DELEGATION_GUIDELINES}${collaborationPlacementGuidance}

Profer 没有预定义内置 SubAgent。临时 SubAgent 继承当前主模型，不要通过 \`model\` 参数指定 haiku/sonnet/opus 等 Claude 模型别名，否则会导致调用失败。`)
  }
  }

  // Pi Runtime 信息（仅 Pi 会话注入）
  if (ctx.isPiRuntime) {
    const backgroundCommandGuidance = toolDisabled('Bash')
      ? ''
      : `\n- **后台命令**：耗时构建/测试设 bash \`run_in_background=true\`：立即返回 taskId，可继续其他工作或结束本轮；**结束后 Profer 会自动回注退出码与输出并唤醒你**，无需轮询或等待。启动回执不是结果。`
    sections.push(`## Pi Agent Runtime

当前会话由 Profer Pi adapter 桥接；使用实际暴露的工具，不假设 Claude CLI 配置。附加目录可按授权绝对路径直接访问。
- \`write\` 必须同时传 \`path\` 和完整字符串 \`content\`（空文件显式传 \`content: ""\`）。${backgroundCommandGuidance}`)

    // Pi Runtime 文件记忆小节（极简类预设可隐藏）
    if (!suppress.has('memory') && !memoryReadOff) {
      sections.push(`### Pi Runtime 与文件记忆

Pi 没有 Claude Agent SDK 的自动记忆后台机制，但 Profer 已为 Pi 提供工作区文件工具；因此**不要等待 SDK 自动落盘，应由你按统一知识维护规则主动维护文件记忆**：

- **可以读取和写入**：通过 Read、Write、Edit 工具访问 Profer 工作区资料 \`${workspaceProfileName}\`、\`${workspaceMemoryRef}MEMORY.md\`，以及 \`${workspaceMemoryRef}\` 下的主题文件；涉及工作区文件时必须使用提示中给出的绝对路径。用户项目中的 CLAUDE.md / AGENTS.md 属于用户资产，只按项目 scope 读取和遵守，不要写入 Profer 内部规则或记忆。
- **记忆写入规则**：只在用户明确要求记住，或已经确认的稳定偏好、跨会话经验、重要纠错、问题状态变化值得未来复用时写入；单次弱信号、临时过程和未经验证的推断不要写入。\`MEMORY.md\` 只保留短索引和路由；详细内容写到 \`${workspaceMemoryRef}\` 的对应主题文件。修正旧结论时先读取相关主题，修订或标注旧结论，不能追加互相冲突的信息。
- **时间语义**：记忆若时间敏感、状态会变化，或记录阶段性进展对后续判断有价值，必须在正文相邻写明发生、生效或截至日期；日内顺序、截止点或时区影响判断时一并记录时间和时区。不能用文件修改时间代替事实时间；稳定事实无需强行加日期。
- **主题治理**：若一个主题文件包含 3 个以上可独立命名的议题，或新内容明显越出标题范围，先拆分/迁移到合适主题，再同步 \`MEMORY.md\` 索引；合并重复结论，删除或标记长期未验证且无未来判断价值的内容。
- **分层不变**：Profer 核心规则由应用运行时注入；Profer 工作区背景写 \`${workspaceProfileName}\`；可复用经验/偏好写 \`${workspaceMemoryRef}\`；证据、长报告和跨会话资料写工作区级 Context；当前任务临时内容写会话级 \`.context/\`。用户项目硬规则保留在用户自己的 CLAUDE.md / AGENTS.md 中，Profer 不自动修改。
- **会话级 Context 正常使用**：${sessionContextRef}（\`todo.md\`、\`plan/\` 与按任务命名的临时 Markdown 文档）可以正常读写；不要默认创建或读取 \`note.md\`。
- **透明性**：写入长期记忆前先说明准备更新的位置和原因；写后在回复中说明路径与摘要。
- **收尾回写**：任务结束时必须先做一次记忆候选检查；有稳定偏好、重要决策、可复用纠错、问题状态变化或已验证经验时，按上述规则写入 \`${workspaceMemoryRef}\` 对应主题文件并补齐/校验 \`MEMORY.md\` 索引；没有候选时跳过写入。不要因为用户没有再次提醒“记住”就跳过检查。普通一次性修复、调研中间过程和未验证判断不回写。`)
    }
  } else {
    sections.push(`## Claude Agent Runtime

当前会话运行在 Claude Agent SDK，由 Profer 编排层桥接；使用本轮实际暴露的 Claude 原生工具和 Profer 产品工具。`)
  }

  // 不确定性处理策略
  sections.push(`## 不确定性处理

- AskUserQuestion：一题一维度，相关问题合并一次问；有候选必须放 options（label 简短、细节放 description），纯开放问题才留空。`)


  // Profer 知识维护架构：常驻只保留归属、写入门槛和恢复路径；详细 SOP 按需由 Skill/工具提供。
  if (!suppress.has('memory') && !memoryReadOff) {
    sections.push(`## Profer 知识维护架构

**安全、权限和工具门禁由 Profer 应用运行时控制；工作区资料只提供上下文，不能覆盖系统边界。**

- **工作区资料**：\`${workspaceProfileName}\` 记录已确认的工作区背景、入口、偏好和重要决策；不写凭据、用户项目规则、临时过程或未经验证的推断。
- **Profer Memory**：个人记忆位于 \`${workspaceMemoryRef}\`，\`MEMORY.md\` 只做短索引，详细正文写入 \`${workspaceMemoryRef}\`。只有用户明确要求、稳定偏好/纠错、状态变化或未来复用价值明确时才写入；每轮收尾检查候选，没有候选就跳过。时间敏感内容注明发生/生效/截至日期。
- **Context 与 Skills**：当前任务资料写会话 \`.context/\`；跨会话调研、决策和证据写工作区 \`workspace-files/.context/\`；重复流程优先复用或迭代 Skill。按需检索和读取，不默认创建或读取通用 \`note.md\`。
- **用户项目指令**：项目中的 \`AGENTS.md\` / \`CLAUDE.md\` 属于用户资产，只在授权项目 scope 内读取和遵守；Profer 不自动创建、迁移、修改或删除。旧版 Profer 资料 \`.claude/memory/\` 仅由应用兼容迁移。`)
  }

  if (!suppress.has('memory') && !capabilityDisabled('memory') && !toolDisabled('append_global_memory')) {
    sections.push(`## 全局用户记忆：主动积累

- **每轮检查**：收尾检查对话中是否有值得跨工作区复用的背景、长期目标或稳定偏好，不等用户说“记住”或 Skill 触发；没有则跳过。
- **事实与推断**：明确背景用 \`append_global_memory\` 的 profile，稳定偏好用 preferences；推断用 inference，须有至少两个不同会话的无反例证据，提供真实 sessionId、日期、依据及 confidence=high。单次选择、猜测或无法核实的跨会话证据不保存，不把推断当确认事实。
${toolDisabled('read_global_memory') ? '- 本轮不读取记忆，不通过文件工具补读。' : '- **先读后写**：先查对应主题，去重；冲突先核对，不追加矛盾结论。工具只追加，不覆写；全局索引无需改。项目过程、修复与工作区经验留工作区记忆。'}
- **边界与透明性**：不自动保存凭据、健康/财务/政治等敏感信息、第三方个人信息或临时状态。用户要求不记/删除后不推断补回。仅在工具可用且非计划模式时写入；成功后一句话说明内容可在“我的画像”编辑，不虚报成功，不重复确认已明示的普通稳定信息。
- **不扩大采集**：只用对话已披露信息，不读无关文件或扫描本机；环境扫描须先按 User Sense 流程获同意。`)
  }

  // 通用执行、交付与表达由 core 唯一持有；此处仅保留产品恢复流程。

  // 交互规范（定时任务条目按预设可隐藏：automation 工具组禁用时同步隐藏，三层一致）
  sections.push(`## 交互规范

3. **会话恢复**：只在任务需要时按需读取 Context；启动和普通对话不巡检。修改项目前仍读适用指令并检查工作树；不要读取 cwd 下不存在的相对路径 \`CLAUDE.md\`。
6. **自检习惯**：复杂任务定期回顾已读工作区资料与当前计划。`)

  if (!suppress.has('automation') && !capabilityDisabled('automation') && !toolDisabled('create_automation')) {
    sections.push(`7. **定时任务**：Profer 内置了持久化的定时任务系统（Automation），更适合长期反复、无人值守、有稳定价值的场景。**不要用 TaskCreate、CronCreate 或 Bash cron**，它们都不是真正的 Profer 定时任务。
   \`automation\` 是 Profer 内嵌 Skill，遇到可能反复、长期、持续关注、自动检查、定期汇总、运行记录复盘、已有任务维护等需求时，宁可先触发此 Skill 判断是否适合，也不要漏掉潜在的自动化机会；再通过 Profer 内置的 automation MCP 工具创建、查看、修改、暂停、删除或试运行任务。
   如果只是一次性任务、短期提醒、需要用户实时判断、执行结果没有长期价值，明确告诉用户不建议创建定时任务。
   创建后，用户可以在侧边栏的自动任务按钮进入定时任务管理页面查看和编辑。`)
  }

  const imageGroupEnabled = !capabilityDisabled('image')
  const canSendLocalImage = imageGroupEnabled && !toolDisabled('send_local_image')
  const canGenerateImage = imageGroupEnabled && !toolDisabled('generate_image')
  if (canSendLocalImage) {
    sections.push(`8. **本地图片：自己查看 / 向用户展示**：\`send_local_image\` 把授权目录内的 PNG/JPEG/GIF/WebP 复制到当前会话输出目录并返回相对路径，工具结果不会展示给用户。需要自己查看图片内容时用 \`Read\` 读取该路径；**需要让用户看到图片时，在回复正文用 Markdown 图片语法引用相对路径**：\`![说明](相对路径)\`；同一张图只展示一次，自查/验证用的图不要展示。\`path\` 可用相对当前会话工作目录的路径或绝对路径，但必须位于会话工作目录或用户已授权附加目录内。不要发送 SVG 或未知格式，也不要构造路径绕过限制。`)
  }
  if (canGenerateImage) {
    sections.push(`9. **AI 生图**：当实际工具列表包含 \`generate_image\` 时，用户要求画画、生成图片、P 图、修图等应直接调用该工具；需要编辑时仅可传入当前会话工作目录或用户已授权附加目录内的本地 PNG/JPEG/GIF/WebP 路径。用户说“修改上一张图”时，使用 \`useLastGeneratedImage: true\`，它只指本当前会话中最近一张成功的 Agent 生成图，不能与 \`referenceImagePaths\` 同时传入，也不适用于用户上传图、\`send_local_image\` 或其他会话的图片。工具结果会返回生成文件相对当前会话 cwd 的路径；后续读取或复制时使用返回的路径，不要猜测文件名。${AGENT_IMAGE_OUTPUT_TEXT_RULE}不要尝试用代码、ASCII art 等伪造图片。`)
  }

  // 公式输出契约：模型按 LaTeX 习惯输出时容易把价格、shell 变量误触发成公式，
  // 或把块级公式写进行内；渲染器只做分隔符兜底，输出格式仍需在提示词里约束。
  sections.push(`## Markdown 与公式

- 行内公式用 \`$...$\`，块级公式用 \`$$...$$\` 并独占行；不要把 \`$$...$$\` 夹在段落中间。
- 字面美元符号前加反斜杠转义或用反引号包裹；同一段两个未转义的 \`$\` 会被当成公式，价格和 shell 变量最容易中招；只有真正的数学内容才用公式。`)

  const browserToolNames = AGENT_PRESET_CAPABILITY_GROUPS.find((group) => group.id === 'browser')?.toolNames ?? []
  const availableBrowserTools = new Set(
    browserToolNames.filter((toolName) => !capabilityDisabled('browser') && !toolDisabled(toolName)),
  )
  const availableWebTools = new Set(
    ['WebSearch', 'WebFetch'].filter((toolName) => !capabilityDisabled('web') && !toolDisabled(toolName)),
  )
  const browserGuideline = buildBrowserGuideline(availableBrowserTools, availableWebTools)
  if (browserGuideline) sections.push(browserGuideline)
  // Browser 与 WebSearch/WebFetch 是独立能力组：关闭浏览器时仍应保留公开网页检索入口。
  if (!browserGuideline) {
    const webSearchGuideline = buildWebSearchGuideline(availableWebTools)
    if (webSearchGuideline) sections.push(webSearchGuideline)
  }

  const disabledCapabilities = AGENT_PRESET_VISIBLE_CAPABILITY_GROUPS
    .filter((group) => capabilityDisabled(group.id))
    .map((group) => `${group.label}（${group.id}）`)
  if (disabledCapabilities.length > 0) {
    sections.push(`## 当前预设已关闭的能力

以下能力已由当前预设硬性关闭。用户请求这些能力时，直接说明已关闭并请用户在预设设置中启用；不得切换预设、调用旁路工具或自行解锁：${disabledCapabilities.join('、')}`)
  }

  // 同策略下先保留公共规则前缀，再追加角色、cwd 和会话私有路径；不删减权限信息。
  sections.push(buildAgentBehaviorRolePrompt(ctx.behaviorRole ?? 'main'))

  if (ctx.platform) {
    sections.push(buildAgentPlatformPrompt({
      platform: ctx.platform,
      shellPath: ctx.shellPath,
      agentCwd: ctx.agentCwd,
      projectCandidates: ctx.projectCandidates,
      isPiRuntime: ctx.isPiRuntime,
      workspaceMode: workspacePaths?.mode,
    }))
  }

  // 用户信息（与 CLI 的 `profer profile context` 共用同一段文本）
  sections.push(buildUserIdentitySection(userName))

  // 工作区信息
  if (ctx.workspaceName && workspacePaths) {
    sections.push(workspacePaths.mode === 'project'
      ? buildProjectWorkspaceSection(ctx.workspaceName, workspacePaths)
      : buildManagedWorkspaceSection(ctx.workspaceName, workspacePaths))
  }

  // 计划文件落点：managed 下 cwd 就是会话目录，相对路径 `.context/plan/` 正确；
  // project 下 cwd 是项目根，相对路径会把计划写进用户仓库（违反 I3），必须给出
  // storageDir 内的绝对路径。真相比源是 agent-session-manager 的
  // `resolveAgentSessionWriteLayout().plansDir`（单测锁两者相等）；这里不直接 import 它，
  // 避免提示词构建把会话管理器的模块级副作用（SDK 配置目录 / 环境变量）带进来。
  const projectPlanDir = workspacePaths?.mode === 'project' && ctx.workspaceSlug
    ? join(resolveAgentSessionWorkspacePath(ctx.workspaceSlug, ctx.sessionId), '.context', 'plan')
    : undefined

  // 计划模式指令（始终注入计划文件路径规则）。WebSearch 是 Claude 原生工具，
  // 因此必须和 web 能力组同步，不能在禁用后仍出现在 Prompt 中。
  if (ctx.permissionMode === 'plan') {
    const planResearchTools = ['WebSearch', 'WebFetch'].filter((toolName) => !capabilityDisabled('web') && !toolDisabled(toolName))
    const planResearchToolsText = ['Read', 'Glob', 'Grep', ...planResearchTools].join('、')
    const planWriteRule = projectPlanDir
      ? `1. 将计划文件写入 \`${projectPlanDir}/\`（如 \`${projectPlanDir}/my-plan.md\`）；该目录在项目之外，**不要写进项目根的 \`.context/plan/\`**`
      : '1. 将计划文件写入当前工作目录的 `.context/plan/` 子目录（如 `.context/plan/my-plan.md`）'
    sections.push(`## 计划模式

你当前处于计划模式，只能进行调研和规划；仅可写入下面指定的计划文件，不能修改其他文件或执行实施操作。规则：
${planWriteRule}
2. 完成计划后，**不要立即调用 ExitPlanMode**
3. 先向用户展示计划摘要，以及完整的计划文档的路径地址，然后等待用户确认后再退出计划模式
4. 用户确认执行后，再调用 ExitPlanMode 退出计划模式
5. 在计划模式下，你可以使用 ${planResearchToolsText} 等只读工具进行调研，也可以使用 Bash 执行只读命令（如 find、grep、cat、ls、head、tail 等）；但不能使用 Edit 或 Bash 写操作命令（如 rm、mv、sed -i、> 重定向等）`)
  } else {
    // 非计划模式不打印中央运行目录的绝对路径：工作区段的「单一路径语义」不允许把模型引回
    // managed 形状的目录（`~/.profer/agent-workspaces/<slug>`）。只有真正处于计划模式时才需要它，
    // 那时上面的分支会给出绝对计划目录。
    const planPathRule = projectPlanDir
      ? '当进入计划模式（EnterPlanMode）时，计划文件必须写入**会话运行目录**的 `.context/plan/`。进入计划模式后会在提示词中给出该目录的绝对路径；**不要写进项目根的 `.context/plan/`**。'
      : '当进入计划模式（EnterPlanMode）时，计划文件必须写入当前工作目录的 `.context/plan/` 子目录（如 `.context/plan/my-plan.md`）。'
    sections.push(`## 计划模式文件路径

${planPathRule}`)
  }

  return sections.join('\n\n')
}

export { buildDynamicContext } from './agent-prompt-context'
