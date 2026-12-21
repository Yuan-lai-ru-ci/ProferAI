import { describe, expect, test } from 'bun:test'
import { createEffectiveAgentPresetPolicy } from '@profer/shared'
import { SKILL_ROUTING_NATIVE_TOOL_NAMES, buildPiSkillToolNames, filterSkillToolNames } from './skill-tool-inventory'

const policy = createEffectiveAgentPresetPolicy(
  { id: 'test', name: 'test', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, disabledTools: ['mcp__reports__fetch_report'] },
  { presetId: 'test', presetScope: 'workspace', workspaceSlug: 'test' },
  { runtimeSupportsSubagents: true },
)

describe('Skill 实际工具清单（Pi 最终工具集口径）', () => {
  test('Given Pi 最终 customTools When 生成 Skill 工具名 Then 原生工具 + 装配工具名合并，禁用全名不进入清单', () => {
    const names = buildPiSkillToolNames(
      [{ name: 'mcp__automation__list_automations' }, { name: 'mcp__reports__fetch_report' }, { name: 'plugin__one' }],
      policy,
    )
    expect(names).toContain('mcp__automation__list_automations')
    expect(names).toContain('plugin__one')
    expect(names).not.toContain('mcp__reports__fetch_report')
    // 原生内置工具仍然保留（Skill 路由的 requiredTools 会按短名匹配）
    for (const native of SKILL_ROUTING_NATIVE_TOOL_NAMES) expect(names).toContain(native)
  })

  test('Given 策略禁用整个工具组 When 过滤最终工具名 Then 该组工具被移除而组外保留', () => {
    const groupPolicy = createEffectiveAgentPresetPolicy(
      { id: 'test', name: 'test', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, disabledToolGroups: ['automation'] },
      { presetId: 'test', presetScope: 'workspace', workspaceSlug: 'test' },
      { runtimeSupportsSubagents: true },
    )
    const names = filterSkillToolNames(['list_automations', 'create_todo', 'Read', 'mcp__reports__read_report'], groupPolicy)
    expect(names).not.toContain('list_automations')
    expect(names).toContain('Read')
    expect(names).toContain('mcp__reports__read_report')
  })

  test('Given 重复最终工具名 When 过滤 Then 去重保序', () => {
    expect(filterSkillToolNames(['Read', 'Read', 'mcp__a__x'], policy)).toEqual(['Read', 'mcp__a__x'])
  })
})
