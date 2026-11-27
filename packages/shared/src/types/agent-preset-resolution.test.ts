import { describe, expect, test } from 'bun:test'
import { BUILTIN_AGENT_PRESETS } from './agent-preset'
import type { AgentPreset, PresetReference } from './agent-preset'
import { resolveAgentPresetReference, selectNewDelegationPreset, type PresetResolutionStore } from './agent-preset-resolution'

function store(options: { only?: string; local?: AgentPreset[]; disabledLocal?: string[] } = {}): PresetResolutionStore {
  return {
    readGlobal: () => ({ version: 1, presets: [] }),
    readWorkspace: () => ({
      presets: options.local ?? [],
      disabledGlobalPresetIds: options.only ? BUILTIN_AGENT_PRESETS.filter(preset => preset.id !== options.only).map(preset => preset.id) : [],
      disabledWorkspacePresetIds: options.disabledLocal,
    }),
  }
}

const target: PresetReference = { presetId: 'standard', presetScope: 'builtin-meta' }
const local: AgentPreset = {
  id: 'reviewer', name: '审查岗位', description: 'fixture', isBuiltin: false, scope: 'workspace', workspaceSlug: 'demo',
  version: '2', createdAt: 0, updatedAt: 0,
}

describe('新建委派预设选择', () => {
  test('多个可用岗位时拒绝省略，显式选择父岗位仍然允许', () => {
    expect(() => selectNewDelegationPreset(undefined, 'demo', store())).toThrow('必须按职责显式选择')
    expect(selectNewDelegationPreset(target, 'demo', store())).toEqual(target)
  })

  test('只有一个可用岗位时选该岗位，不依赖父会话默认值', () => {
    expect(selectNewDelegationPreset(undefined, 'demo', store({ only: 'standard' }))).toMatchObject(target)
  })

  test('没有可用岗位明确拒绝，不回退standard', () => {
    expect(() => selectNewDelegationPreset(undefined, 'demo', store({ only: 'not-present' }))).toThrow('没有可用于派工的预设')
  })

  test('工作区目标必须显式指向父工作区且不能被禁用', () => {
    const reference: PresetReference = { presetId: local.id, presetScope: 'workspace', workspaceSlug: 'demo', presetVersion: '2' }
    const enabled = store({ local: [local] })
    expect(selectNewDelegationPreset(reference, 'demo', enabled)).toEqual(reference)
    for (const workspaceSlug of [undefined, 'other']) {
      expect(() => selectNewDelegationPreset({ ...reference, workspaceSlug }, 'demo', enabled)).toThrow('父工作区')
    }
    expect(() => selectNewDelegationPreset(reference, 'demo', store({ local: [local], disabledLocal: [local.id] }))).toThrow('禁用')
  })

  test('选择结果仍须严格解析版本和继承，不能凭schema创建', () => {
    const source = store({ local: [local] })
    const stale = selectNewDelegationPreset({ presetId: local.id, presetScope: 'workspace', workspaceSlug: 'demo', presetVersion: 'old' }, 'demo', source)
    expect(() => resolveAgentPresetReference(stale, 'demo', source)).toThrow('版本已变化')
    const invalid = store({ local: [{ ...local, basePresetId: 'missing-base' }] })
    const reference = selectNewDelegationPreset({ presetId: local.id, presetScope: 'workspace', workspaceSlug: 'demo' }, 'demo', invalid)
    expect(() => resolveAgentPresetReference(reference, 'demo', invalid)).toThrow('预设不存在')
  })

  test('配置读取失败保留根因，不当成无岗位或自动选默认', () => {
    const broken: PresetResolutionStore = { ...store(), readGlobal: () => { throw new Error('fixture config is corrupt') } }
    expect(() => selectNewDelegationPreset(undefined, 'demo', broken)).toThrow('fixture config is corrupt')
  })
})

test('内置元预设不受 user-global 生效范围账本影响，避免新工作区被隐式排除', () => {
  // 真实故障：历史账本把内置 ID 写进 workspaceScopes（如 standard → 几个旧工作区），
  // 新工作区不在名单里就被判「已解除当前工作区生效范围」，新建会话直接 400。
  // 生效范围账本只属于 user-global 预设；内置元预设的开关是每个工作区的禁用列表。
  const staleLedger: PresetResolutionStore = {
    readGlobal: () => ({ version: 1, presets: [], workspaceScopes: { standard: ['old-workspace'] } }),
    readWorkspace: () => ({ presets: [], disabledGlobalPresetIds: [] }),
  }
  expect(resolveAgentPresetReference({ presetId: 'standard', presetScope: 'builtin-meta' }, 'brand-new-workspace', staleLedger).id)
    .toBe('standard')
  // 即便存在同名 user-global 影子预设让账本 key 有主，builtin-meta 引用也不能被它拦下。
  const shadowed = {
    ...local, id: 'standard', name: '同名全局', scope: 'user-global' as const, workspaceSlug: undefined,
  } as unknown as AgentPreset
  const shadowStore: PresetResolutionStore = {
    readGlobal: () => ({ version: 1, presets: [shadowed], workspaceScopes: { standard: ['old-workspace'] } }),
    readWorkspace: () => ({ presets: [], disabledGlobalPresetIds: [] }),
  }
  expect(resolveAgentPresetReference({ presetId: 'standard', presetScope: 'builtin-meta' }, 'brand-new-workspace', shadowStore).id)
    .toBe('standard')
  expect(resolveAgentPresetReference({ presetId: 'standard', presetScope: 'user-global' }, 'old-workspace', shadowStore).id)
    .toBe('standard')
})

test('user-global 预设的生效范围仍然严格生效', () => {
  const globalPreset = { ...local, id: 'global-role', scope: 'user-global' as const, workspaceSlug: undefined } as unknown as AgentPreset
  const scoped: PresetResolutionStore = {
    readGlobal: () => ({ version: 1, presets: [globalPreset], workspaceScopes: { 'global-role': ['other-workspace'] } }),
    readWorkspace: () => ({ presets: [], disabledGlobalPresetIds: [] }),
  }
  expect(() => resolveAgentPresetReference({ presetId: 'global-role', presetScope: 'user-global' }, 'brand-new-workspace', scoped))
    .toThrow('已解除当前工作区生效范围')
  expect(resolveAgentPresetReference({ presetId: 'global-role', presetScope: 'user-global' }, 'other-workspace', scoped).id)
    .toBe('global-role')
})

test('明确版本必须匹配真实实体版本，包括内置与旧无版本实体', () => {
  const legacy = store({ local: [{ ...local, version: undefined }] })
  expect(() => resolveAgentPresetReference({ presetId: local.id, presetScope: 'workspace', workspaceSlug: 'demo', presetVersion: '2' }, 'demo', legacy)).toThrow('版本')
  // 内置元预设的版本随应用升级变化，旧引用只认身份（否则升级即锁死工作区建会话）。
  expect(resolveAgentPresetReference({ presetId: 'code', presetScope: 'builtin-meta', presetVersion: 'stale' }, 'demo', store()).id).toBe('code')
  expect(() => resolveAgentPresetReference({ presetId: local.id, presetScope: 'workspace', workspaceSlug: 'demo' }, 'demo', store({ local: [local], disabledLocal: [local.id] }))).toThrow('禁用')
})

test('引用里的旧 presetVersion 不阻断解析，读数跟随当前定义', () => {
  const store = { readGlobal: () => ({ version: 1 as const, presets: [], workspaceScopes: {} }), readWorkspace: () => ({ presets: [], disabledGlobalPresetIds: [], disabledWorkspacePresetIds: [] }) }
  const stale = { presetId: 'standard', presetScope: 'builtin-meta' as const, presetVersion: '0.0.1' }
  const preset = resolveAgentPresetReference(stale, 'workspace-a', store)
  const current = BUILTIN_AGENT_PRESETS.find(item => item.id === 'standard')!
  expect(preset.version).toBe(current.version)
  expect(preset.version).not.toBe('0.0.1')
})
