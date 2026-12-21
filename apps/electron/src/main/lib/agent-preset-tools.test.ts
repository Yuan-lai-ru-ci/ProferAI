import { describe, expect, test } from 'bun:test'
import { buildPiAgentPresetTools } from './adapters/pi-builtin-tools'

async function registeredTools(context: Parameters<typeof buildPiAgentPresetTools>[1]) {
  return buildPiAgentPresetTools(await import('@earendil-works/pi-coding-agent'), context)
    .map(tool => ({ ...tool, name: tool.name.replace('mcp__agent-presets__', '') }))
}

describe('Agent preset MCP intent gate', () => {
  test('Given no explicit preset mutation intent Then only preset_list is registered', async () => {
    const tools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: [],
    })
    expect(tools.map((tool) => tool.name)).toEqual(['preset_list'])
  })

  test('Given explicit create or copy intent Then only that low-risk operation is registered', async () => {
    const createTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['create'],
    })
    expect(createTools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_create'])

    const copyTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['copy'],
    })
    expect(copyTools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_copy'])
  })

  test('Given explicit switch intent and a frozen reference Then only the switch tool is registered', async () => {
    const tools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['switch'],
      currentPresetReference: { presetId: 'minimal', presetScope: 'builtin-meta' },
      presetOperationUserMessage: '切换到标准预设',
    })
    expect(tools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_switch_session'])

    const missingSnapshot = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['switch'],
    })
    expect(missingSnapshot.map((tool) => tool.name)).toEqual(['preset_list'])
  })

  test('Given explicit update or default intent Then only the matching proposal tool is registered', async () => {
    const updateTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['propose_update'],
      presetOperationUserMessage: '请修改研究预设',
    })
    expect(updateTools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_propose_update'])

    const defaultTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['propose_default'],
      presetOperationUserMessage: '把研究预设设为默认',
    })
    expect(defaultTools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_request_default_change'])
  })

  test('Given a pending proposal and explicit confirmation Then only the no-argument commit tool is registered', async () => {
    const tools = await registeredTools({
      sessionId: 'pending-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['commit_change'],
      presetOperationUserMessage: '确认',
      pendingPresetChange: {
        proposalId: 'proposal-1',
        kind: 'default',
        sessionId: 'pending-session',
        workspaceSlug: 'demo',
        target: { presetId: 'standard', presetScope: 'builtin-meta' },
        currentDefault: { presetId: 'minimal', presetScope: 'builtin-meta' },
        proposalAuditEventId: 'audit-1',
        createdAt: Date.now(),
      },
    })
    expect(tools.map((tool) => tool.name)).toEqual(['preset_list', 'preset_commit_change'])
    const commit = tools.find((tool) => tool.name === 'preset_commit_change')!
    expect(commit.execute).toBeFunction()
    expect(commit).not.toHaveProperty('parameters.properties.targetId')
  })

  test('Given automation, delegation, or no workspace Then mutation tools stay unavailable', async () => {
    const automationTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'automation',
      allowedPresetOperations: ['create', 'copy'],
    })
    expect(automationTools.map((tool) => tool.name)).toEqual(['preset_list'])

    const delegationTools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'delegation',
      allowedPresetOperations: ['create', 'copy'],
    })
    expect(delegationTools.map((tool) => tool.name)).toEqual(['preset_list'])

    const noWorkspaceTools = await registeredTools({
      sessionId: 'missing-session',
      triggeredBy: 'user',
      allowedPresetOperations: ['create', 'copy'],
    })
    expect(noWorkspaceTools.map((tool) => tool.name)).toEqual(['preset_list'])
  })

  test('Given any allowed intent Then high-risk mutation tools are never registered', async () => {
    const tools = await registeredTools({
      sessionId: 'missing-session',
      workspaceSlug: 'demo',
      triggeredBy: 'user',
      allowedPresetOperations: ['create', 'copy', 'switch'],
      currentPresetReference: { presetId: 'minimal', presetScope: 'builtin-meta' },
      presetOperationUserMessage: '切换到标准预设',
    })
    const names = tools.map((tool) => tool.name)
    expect(names).not.toContain('preset_update')
    expect(names).not.toContain('preset_delete')
    expect(names).not.toContain('preset_set_default')
    expect(names).toContain('preset_switch_session')
    expect(names).not.toContain('preset_update')
    expect(names).not.toContain('preset_delete')
    expect(names).not.toContain('preset_set_default')
  })
})
