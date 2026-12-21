import type { AgentRuntime, Channel, SDKMessage } from '@profer/shared'
import { isChannelEnabledForRuntime } from '@profer/shared'

/**
 * 本次发送未获得运行所有权；它不是 owner run 的流式错误或终态。
 *
 * 类型定义在 `@profer/shared`（与 `AgentSessionRuntimeMismatchError` 同处），因为新旧两条
 * 执行链都要抛它、宿主入口都要按 `instanceof` 识别它。这里只做转发，不再本地定义，
 * 避免出现两个同名类导致 runtime 抛出的错误无法被入口 `instanceof` 识别。
 */
export { AgentRunAlreadyActiveError } from '@profer/shared'

/** 在任意 await 前原子占用会话；false 表示已有同 session 运行。 */
export function tryAcquireActiveSession(activeSessions: Map<string, string>, sessionId: string, runToken: string): boolean {
  if (activeSessions.has(sessionId)) return false
  activeSessions.set(sessionId, runToken)
  return true
}

/** 仅持有当前 token 的运行可以释放会话，避免旧 finally 清掉新运行。 */
export function releaseActiveSession(activeSessions: Map<string, string>, sessionId: string, runToken: string): boolean {
  if (activeSessions.get(sessionId) !== runToken) return false
  activeSessions.delete(sessionId)
  return true
}

/**
 * 原子保留本次排队消息 UUID。false 表示相同 UUID 已被当前 run 接收，
 * 调用方不得再次注入 adapter 或持久化 JSONL。
 */
export function tryReserveQueuedMessage(uuids: Set<string>, uuid: string): boolean {
  if (uuids.has(uuid)) return false
  uuids.add(uuid)
  return true
}

/** Pi 的 sendQueuedMessage(interrupt) 自己先建立 reservation 再 abort；不能预先 interruptQuery。 */
export function shouldPreInterruptQueuedMessage(runtime: AgentRuntime, interrupt: boolean | undefined): boolean {
  return interrupt === true && runtime !== 'pi'
}

/**
 * xAI 渠道能否服务指定 Agent 内核 —— Agent 预检的唯一判据。
 *
 * Pi 是唯一执行内核：xAI 渠道配置并启用即可用于 Pi，不再需要额外的实验开关。
 * 非 xAI 渠道不受本规则约束，由各自的 provider 门禁负责。
 */
export function isXaiChannelAvailableForRuntime(
  channel: Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>,
  agentRuntime: AgentRuntime,
): boolean {
  if (channel.provider !== 'xai') return true
  return agentRuntime === 'pi' && isChannelEnabledForRuntime(channel, 'pi')
}

/**
 * Plan 模式只允许写入当前会话计划目录内的 Markdown 文件。
 *
 * `planDir` 是计划目录的真相源，由宿主显式传入（`resolveAgentSessionWriteLayout().plansDir`）：
 * - managed：等于 `<agentCwd>/.context/plan`，与改造前逐字一致；
 * - project：在中央 storageDir 内，**不在项目根**，所以不能再按 cwd 推导。
 *
 * 缺省时回落到 `<agentCwd>/.context/plan`，保留旧调用方语义。
 * 相对 `filePath` 仍按 `agentCwd` 解析（SDK/Pi 的相对路径基准是 cwd）；project 下提示词给的是
 * storageDir 内的绝对路径，两种形式都能正确命中。
 */
export { isPlanModeMarkdownPath } from '@profer/agent-runtime/plan-mode-guards'

/** Pi 流式预览仅用于实时 UI，绝不能进入会话历史。 */
export function isPartialSDKMessage(message: SDKMessage): boolean {
  return (message as Record<string, unknown>)._partial === true
}

export { isPlanModeMcpTool, isBrowserToolName, PLAN_MODE_READ_ONLY_BROWSER_TOOLS, resolvePlanModeBrowserPermission } from '@profer/agent-runtime/plan-mode-guards'
export type { BrowserToolPermissionDecision } from '@profer/agent-runtime/plan-mode-guards'

/**
 * 把已按预设 policy 过滤过的 skill mentions 转成 Pi query / queue 选项片段。
 *
 * Pi adapter 已支持 `skillMentions` 正文内联展开；编排层此前没有透传，
 * 导致显式 `/skill:xxx` 只能依赖 catalog 描述。空数组不产生字段，
 * 未显式引用 Skill 时保持既有 query 形态不变。
 */
export function buildPiSkillMentionOptions(allowedSkillSlugs: readonly string[]): { skillMentions?: string[] } {
  return allowedSkillSlugs.length > 0 ? { skillMentions: [...allowedSkillSlugs] } : {}
}
