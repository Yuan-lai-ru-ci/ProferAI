/**
 * Skill 路由使用的「最终可用工具名」口径。
 *
 * 旧实现通过包装 Claude SDK 的 `createSdkMcpServer` 观察 in-process 注册清单；
 * Pi 没有 SDK 侧 MCP server，最终工具集在装配完成后就是一份 `ToolDefinition[]`。
 * 这里改为纯函数：调用方传入本轮真正交给 SDK 的最终工具名，再按冻结策略过滤。
 */
import { isEffectiveAgentPresetToolDisabled, type EffectiveAgentPresetPolicy } from '@profer/shared'

/** Pi 基础工具名（联网工具由实际装配结果提供）（Skill 依赖匹配用）。 */
export const SKILL_ROUTING_NATIVE_TOOL_NAMES: readonly string[] = Object.freeze([
  'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash',
])

/** 按冻结策略过滤最终工具名集合，并去重保序。 */
export function filterSkillToolNames(
  toolNames: readonly string[],
  policy: EffectiveAgentPresetPolicy,
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const tool of toolNames) {
    if (seen.has(tool)) continue
    if (isEffectiveAgentPresetToolDisabled(policy, tool) || policy.disabledTools?.includes(tool)) continue
    seen.add(tool)
    result.push(tool)
  }
  return result
}

/** Pi 的最终工具名：原生内置 + 实际装配出的 customTools 名字（含 MCP 与插件桥接）。 */
export function buildPiSkillToolNames(
  customTools: readonly { name: string }[] | undefined,
  policy: EffectiveAgentPresetPolicy,
): string[] {
  return filterSkillToolNames([...SKILL_ROUTING_NATIVE_TOOL_NAMES, ...(customTools?.map(tool => tool.name) ?? [])], policy)
}
