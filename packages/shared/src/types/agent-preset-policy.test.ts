import { describe, expect, test } from 'bun:test'
import {
  applyTurnResourcePolicy,
  createEffectiveAgentPresetPolicy,
  projectWorkPolicy,
  previewTurnPolicy,
  turnResourceOptions,
  getEffectiveDisabledToolNames,
  isEffectiveAgentPresetMcpServerAllowed,
  isEffectiveAgentPresetSkillAllowed,
  isEffectiveAgentPresetToolDisabled,
  isEffectiveAgentPresetToolGroupDisabled,
  withLoadedMcpServerNames,
  resolveEffectivePermissionMode,
} from './agent-preset-policy'
import type { AgentPreset } from './agent-preset'

const reference = { presetId: 'research', presetScope: 'workspace' as const, workspaceSlug: 'demo' }

function preset(overrides: Partial<AgentPreset> = {}): AgentPreset {
  return {
    id: 'research',
    name: 'Research',
    description: 'test',
    isBuiltin: false,
    scope: 'workspace',
    workspaceSlug: 'demo',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('EffectiveAgentPresetPolicy', () => {
  test('任务收紧：读写独立，定时任务不连带关闭本地规划，不能提升岗位权限', () => {
    const base = createEffectiveAgentPresetPolicy(preset({ disabledTools: ['search_memory'], permissionMode: 'plan' }), reference, { runtimeSupportsSubagents: true })
    const choice = { skipMemoryReadOnce: true, skipAutomationOnce: true, skipDelegationOnce: true, skipGoalOnce: true } as const
    const task = applyTurnResourcePolicy(base, choice)
    expect(task.permissionMode).toBe('plan')
    expect(task.sessionCanUseSubagents).toBe(false)
    expect(base.sessionCanUseSubagents).toBe(true)
    for (const name of ['search_memory', 'mcp__global-memory__read_global_memory', 'create_automation', 'list_automations', 'run_automation_now', 'delegate_agents', 'propose_goal']) {
      expect(isEffectiveAgentPresetToolDisabled(task, name)).toBe(true)
    }
    for (const name of ['append_global_memory', 'create_todo', 'create_calendar_event']) expect(isEffectiveAgentPresetToolDisabled(task, name)).toBe(false)
    const write = applyTurnResourcePolicy(base, { skipMemoryWriteOnce: true })
    expect(isEffectiveAgentPresetToolDisabled(write, 'append_global_memory')).toBe(true)
    expect(isEffectiveAgentPresetToolDisabled(write, 'read_global_memory')).toBe(false)
    expect(applyTurnResourcePolicy(task, write).disabledToolGroups).toContain('memory')
    expect(turnResourceOptions(task)).toEqual(choice)
    const run = projectWorkPolicy(task, 'running')
    expect(previewTurnPolicy(run, { skipSkillsOnce: true })).toBe(run)
    const preview = previewTurnPolicy(projectWorkPolicy(base, 'preview'), choice)
    expect(preview.groups).toEqual(run.groups)
    expect(preview.canDelegate).toBe(false)
    expect(preview.delegationReason).toBe('task')
    const memory = run.groups?.find(g => g.id === 'memory')?.tools
    expect(memory?.find(t => t.name === 'search_memory')?.reason).toBe('preset-tool')
    expect(memory?.find(t => t.name === 'read_global_memory')?.reason).toBe('task')
    expect(Object.isFrozen(task.disabledTools)).toBe(true)
    expect(Object.isFrozen(task.disabledToolGroups)).toBe(true)
    expect(projectWorkPolicy(base, 'preview').supportsWorkContract).toBe(true)
  })

  test('外部 override 只能保持或收紧预设权限，不能静默升级', () => {
    expect(resolveEffectivePermissionMode('plan', 'bypassPermissions')).toBe('plan')
    expect(resolveEffectivePermissionMode('auto', 'bypassPermissions')).toBe('auto')
    expect(resolveEffectivePermissionMode('bypassPermissions', 'plan')).toBe('plan')
    expect(resolveEffectivePermissionMode('bypassPermissions', 'auto')).toBe('auto')
    expect(resolveEffectivePermissionMode('plan', 'auto')).toBe('plan')
  })

  test('可信用户模式可以突破预设默认，但不解除工具禁用', () => {
    const policy = createEffectiveAgentPresetPolicy(preset({ permissionMode: 'plan', disabledTools: ['Write'], disabledToolGroups: ['browser'] }), reference, {
      userPermissionMode: 'bypassPermissions',
    })
    expect(policy.permissionMode).toBe('bypassPermissions')
    expect(isEffectiveAgentPresetToolDisabled(policy, 'Write')).toBe(true)
    expect(isEffectiveAgentPresetToolGroupDisabled(policy, 'browser')).toBe(true)
    expect(createEffectiveAgentPresetPolicy(preset({ permissionMode: 'plan' }), reference, {
      userPermissionMode: 'bypassPermissions', permissionMode: 'auto',
    }).permissionMode).toBe('auto')
  })

  test('Goal 沿用预设/会话权限交集，不因持续执行提升 Plan/auto', () => {
    for (const permissionMode of ['plan', 'auto', 'bypassPermissions'] as const) {
      expect(createEffectiveAgentPresetPolicy(preset({ permissionMode }), reference, {
        permissionMode: 'bypassPermissions',
        triggeredBy: 'goal',
      }).permissionMode).toBe(permissionMode)
    }
    expect(createEffectiveAgentPresetPolicy(preset({ permissionMode: 'bypassPermissions' }), reference, {
      permissionMode: 'plan', triggeredBy: 'goal',
    }).permissionMode).toBe('plan')
  })

  test('Goal 与普通入口在禁用组/单工具/Skill/MCP 白名单组合上完全一致', () => {
    for (const permissionMode of ['plan', 'auto', 'bypassPermissions'] as const) {
      for (const runtimeSupportsSubagents of [true, false]) {
        const source = preset({
          permissionMode,
          disabledToolGroups: ['browser', 'automation'],
          disabledTools: ['WebFetch'],
          skillSlugs: ['code-honor'],
          mcpServerNames: ['memory-archive'],
        })
        const options = { permissionMode: 'bypassPermissions' as const, runtimeSupportsSubagents }
        const normal = createEffectiveAgentPresetPolicy(source, reference, options)
        const goal = createEffectiveAgentPresetPolicy(source, reference, { ...options, triggeredBy: 'goal' })
        expect(goal).toEqual(normal)
        for (const name of ['BrowserObserve', 'mcp__browser__BrowserObserve', 'WebFetch']) {
          expect(isEffectiveAgentPresetToolDisabled(goal, name)).toBe(true)
        }
        expect(isEffectiveAgentPresetToolGroupDisabled(goal, 'automation')).toBe(true)
        expect(isEffectiveAgentPresetSkillAllowed(goal, 'code-honor')).toBe(true)
        expect(isEffectiveAgentPresetSkillAllowed(goal, 'other')).toBe(false)
        expect(isEffectiveAgentPresetMcpServerAllowed(goal, 'memory-archive')).toBe(true)
        expect(isEffectiveAgentPresetMcpServerAllowed(goal, 'other')).toBe(false)
      }
    }
  })

  test('normalizes group policy and maps allowSubagents=false to collaboration', () => {
    const policy = createEffectiveAgentPresetPolicy(
      preset({ disabledToolGroups: ['browser'], allowSubagents: false }),
      reference,
      { permissionMode: 'plan', pptCapabilityActive: true },
    )

    expect(policy.disabledToolGroups).toEqual(['browser', 'collaboration'])
    expect(policy.allowSubagents).toBe(false)
    expect(policy.runtimeSupportsSubagents).toBe(false)
    expect(policy.sessionCanUseSubagents).toBe(false)
    expect(policy.permissionMode).toBe('plan')
    expect(policy.pptCapabilityActive).toBe(true)
    expect(policy.source).toBe('workspace')
    expect(isEffectiveAgentPresetToolGroupDisabled(policy, 'browser')).toBe(true)
    expect(isEffectiveAgentPresetToolGroupDisabled(policy, 'memory')).toBe(false)
  })

  test('runtime 不支持子 Agent 时会同步禁用协作组，而静态能力字段保持可区分', () => {
    const policy = createEffectiveAgentPresetPolicy(preset(), reference, { runtimeSupportsSubagents: false })
    expect(policy.runtimeSupportsSubagents).toBe(false)
    expect(policy.sessionCanUseSubagents).toBe(false)
    expect(policy.disabledToolGroups).toContain('collaboration')
    expect(policy.allowSubagents).toBe(false)
  })

  test('preserves undefined and empty whitelist semantics while de-duplicating values', () => {
    const unrestricted = createEffectiveAgentPresetPolicy(preset(), reference, { runtimeSupportsSubagents: true })
    expect(unrestricted.runtimeSupportsSubagents).toBe(true)
    expect(unrestricted.sessionCanUseSubagents).toBe(true)
    expect(unrestricted.allowedSkillSlugs).toBeUndefined()
    expect(unrestricted.allowedMcpServerNames).toBeUndefined()
    expect(isEffectiveAgentPresetSkillAllowed(unrestricted, 'any')).toBe(true)
    expect(isEffectiveAgentPresetMcpServerAllowed(unrestricted, 'any')).toBe(true)

    const restricted = createEffectiveAgentPresetPolicy(
      preset({ skillSlugs: [], mcpServerNames: ['filesystem', 'filesystem'] }),
      reference,
    )
    expect(restricted.allowedSkillSlugs).toEqual([])
    expect(restricted.allowedMcpServerNames).toEqual(['filesystem'])
    expect(isEffectiveAgentPresetSkillAllowed(restricted, 'any')).toBe(false)
    expect(isEffectiveAgentPresetMcpServerAllowed(restricted, 'filesystem')).toBe(true)
    expect(isEffectiveAgentPresetMcpServerAllowed(restricted, 'other')).toBe(false)
  })

  test('combines group and single-tool deny rules for Claude and Pi names', () => {
    const policy = createEffectiveAgentPresetPolicy(
      preset({ disabledToolGroups: ['browser'], disabledTools: ['WebFetch', 'delegate_agent'] }),
      reference,
    )

    expect(isEffectiveAgentPresetToolDisabled(policy, 'WebFetch')).toBe(true)
    expect(isEffectiveAgentPresetToolDisabled(policy, 'mcp__collaboration__delegate_agent')).toBe(true)
    expect(isEffectiveAgentPresetToolDisabled(policy, 'BrowserObserve')).toBe(true)
    expect(getEffectiveDisabledToolNames(policy)).toEqual(expect.arrayContaining([
      'WebFetch',
      'delegate_agent',
      'BrowserObserve',
      'BrowserNavigate',
    ]))
  })

  test('freezes nested policy arrays and loaded MCP updates create a new snapshot', () => {
    const source = preset({ promptSections: ['a'], skillSlugs: ['s1'] })
    const policy = createEffectiveAgentPresetPolicy(source, reference)
    source.promptSections?.push('mutated')
    source.skillSlugs?.push('mutated')

    expect(policy.preset.promptSections).toEqual(['a'])
    expect(policy.allowedSkillSlugs).toEqual(['s1'])
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.preset)).toBe(true)
    expect(Object.isFrozen(policy.preset.promptSections)).toBe(true)

    const loaded = withLoadedMcpServerNames(policy, ['a', 'a', 'b'])
    expect(policy.loadedMcpServerNames).toBeUndefined()
    expect(loaded.loadedMcpServerNames).toEqual(['a', 'b'])
    expect(Object.isFrozen(loaded)).toBe(true)
  })

  test('maps explicit suppress sections and disabled groups without duplicates', () => {
    const policy = createEffectiveAgentPresetPolicy(
      preset({ suppressPromptSections: ['memory'], disabledToolGroups: ['task-graph', 'memory'] }),
      reference,
    )
    expect(policy.suppressPromptSections).toEqual(['memory', 'task-graph'])
  })
})

describe('工作策略摘要', () => {
  test('仅跳过用户 MCP 保留岗位和 Skill，组合限制可追溯至本轮', () => {
    const base = createEffectiveAgentPresetPolicy(preset({ skillSlugs: ['review'], mcpServerNames: ['github'] }), reference)
    const one = applyTurnResourcePolicy(base, { skipUserMcpOnce: true })
    expect(one.allowedSkillSlugs).toEqual(['review'])
    expect(isEffectiveAgentPresetMcpServerAllowed(one, 'github')).toBe(false)
    expect(Object.isFrozen(one.allowedMcpServerNames)).toBe(true)
    expect(projectWorkPolicy(applyTurnResourcePolicy(base, { skipUserMcpOnce: true, skipSkillsOnce: true }), 'running')).toMatchObject({
      skills: [], mcpServers: [], skipSkillsOnce: true, skipUserMcpOnce: true, supportsTurnUserMcp: true,
    })
    expect(applyTurnResourcePolicy(base, {})).toBe(base)
    expect(projectWorkPolicy(base, 'preview').mcpServers).toEqual(['github'])
    expect(projectWorkPolicy(base, 'preview')).not.toHaveProperty('skipUserMcpOnce')
  })

  test('预览区分未限制、全禁和仅允许，不复制提示、路径和已装载服务', () => {
    const policy = createEffectiveAgentPresetPolicy(preset({ skillSlugs: [], promptSections: ['private'] }), reference, { loadedMcpServerNames: ['private'] })
    const view = projectWorkPolicy(policy, 'preview')
    expect(view.skills).toEqual([])
    expect(view.mcpServers).toBeNull()
    expect(view.phase).toBe('preview')
    expect(view.source).toBe('workspace')
    expect(JSON.stringify(view)).not.toContain('private')
    expect(JSON.stringify(view)).not.toContain('demo')
    const live = projectWorkPolicy({ ...policy, allowedSkillSlugs: ['review'], allowedMcpServerNames: [] }, 'running', 'plan')
    expect(live.skills).toEqual(['review'])
    expect(live.mcpServers).toEqual([])
    expect(live.permissionMode).toBe('plan')
  })

  test('禁用组和单工具不重复；委派能力取运行时策略而非预设默认', () => {
    const policy = createEffectiveAgentPresetPolicy(preset({ disabledToolGroups: ['memory'], disabledTools: ['append_global_memory', 'WebSearch'] }), reference, { runtimeSupportsSubagents: true })
    const view = projectWorkPolicy({ ...policy, sessionCanUseSubagents: false }, 'running')
    expect(view.disabledGroups).toEqual(['长期记忆'])
    expect(view.disabledTools).toContain('搜索网页')
    expect(view.disabledTools).not.toContain('追加全局记忆')
    expect(view.canDelegate).toBe(false)
  })
})

test('会话摘要区分部分限制、整组限制和 Skill 依赖，保留预设审批基线', () => {
  const policy = createEffectiveAgentPresetPolicy(preset({ permissionMode: 'auto', disabledToolGroups: ['browser'], disabledTools: ['generate_image'], skillSlugs: [] }), reference, { runtimeSupportsSubagents: false })
  const view = projectWorkPolicy(policy, 'running', 'plan')
  expect(view.defaultMode).toBe('auto')
  expect(view.delegationReason).toBe('runtime')
  const image = view.groups?.find(group => group.id === 'image')
  expect(image?.tools.map(tool => [tool.label, tool.reason])).toEqual([['生成图片', 'preset-tool'], ['查看本地图片', null]])
  expect(view.groups?.find(group => group.id === 'browser')?.tools.every(tool => tool.reason === 'preset-group')).toBe(true)
  expect(view.groups?.flatMap(g => g.tools).find(tool => tool.name === 'create_skin')?.reason).toBe('dependency')
})

test('已关闭两种委派入口时不把协作组开放误报为可委派', () => {
  const policy = createEffectiveAgentPresetPolicy(preset({ disabledTools: ['delegate_agent', 'delegate_agents'] }), reference, { runtimeSupportsSubagents: true })
  expect(projectWorkPolicy(policy, 'preview').canDelegate).toBe(false)
  expect(projectWorkPolicy(policy, 'preview').delegationReason).toBe('tools')
})

test('关闭 MCP 连接管理组不等于禁止所有用户服务', () => {
  const policy = createEffectiveAgentPresetPolicy(preset({ disabledToolGroups: ['mcp'], mcpServerNames: ['github'] }), reference)
  const view = projectWorkPolicy(policy, 'preview')
  expect(view.disabledGroups).toEqual(['MCP 连接管理'])
  expect(view.mcpServers).toEqual(['github'])
})
