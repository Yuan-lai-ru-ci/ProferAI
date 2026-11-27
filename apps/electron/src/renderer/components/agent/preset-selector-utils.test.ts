import { describe, expect, test } from 'bun:test'
import type { AgentPreset } from '@profer/shared'
import { presetOf } from '../../atoms/agent-preset-atoms'
import {
  referenceForSelectablePreset,
  resolveSelectableSessionPreset,
  selectableAgentPresets,
  selectablePresetMatchesReference,
} from './preset-selector-utils'

function preset(input: Partial<AgentPreset> & Pick<AgentPreset, 'id'>): AgentPreset {
  return {
    name: input.id,
    description: '',
    isBuiltin: false,
    createdAt: 1,
    updatedAt: 1,
    ...input,
  }
}

describe('预设选择器稳定引用', () => {
  test('工作区岗位切换时携带作用域、工作区和版本', () => {
    const candidate = preset({ id: 'renderer', scope: 'workspace', workspaceSlug: 'profer', version: '1.2.3' })
    expect(referenceForSelectablePreset(candidate, 'profer')).toEqual({
      presetId: 'renderer',
      presetScope: 'workspace',
      workspaceSlug: 'profer',
      presetVersion: '1.2.3',
    })
  })

  test('元预设和同 ID 工作区预设不会被误判成同一个选择', () => {
    const builtin = preset({ id: 'code', scope: 'builtin-meta', isBuiltin: true })
    const workspace = preset({ id: 'code', scope: 'workspace' })
    const reference = referenceForSelectablePreset(builtin, 'profer')

    expect(selectablePresetMatchesReference(builtin, reference)).toBe(true)
    expect(selectablePresetMatchesReference(workspace, reference)).toBe(false)
  })

  test('内置元预设的旧 presetVersion 不阻断解析，用户/工作区预设仍严格比对', () => {
    const builtin = preset({ id: 'standard', scope: 'builtin-meta', isBuiltin: true, version: '1.2.0' })
    const workspace = preset({ id: 'standard', scope: 'workspace', workspaceSlug: 'a', version: '2' })
    const oldBuiltin = { presetId: 'standard', presetScope: 'builtin-meta' as const, presetVersion: '1.0.0' }
    expect(selectablePresetMatchesReference(builtin, oldBuiltin)).toBe(true)
    expect(resolveSelectableSessionPreset([builtin], 'standard', oldBuiltin, 'a')).toBe(builtin)
    expect(referenceForSelectablePreset(builtin)).toEqual({ presetId: 'standard', presetScope: 'builtin-meta' })
    expect(selectablePresetMatchesReference(workspace, { presetId: 'standard', presetScope: 'workspace', workspaceSlug: 'a', presetVersion: '1' })).toBe(false)
  })
})

describe('可选预设列表', () => {
  test('明确停用的预设（含元预设）不进入可选列表，未声明的视为可用', () => {
    const list = [
      preset({ id: 'on', enabledInWorkspace: true }),
      preset({ id: 'off', enabledInWorkspace: false }),
      preset({ id: 'unknown' }),
    ]
    expect(selectableAgentPresets(list).map((item) => item.id)).toEqual(['on', 'unknown'])
  })

  test('返回新数组，不修改入参', () => {
    const list = [preset({ id: 'off', enabledInWorkspace: false })]
    expect(selectableAgentPresets(list)).toEqual([])
    expect(list).toHaveLength(1)
  })
})

describe('严格引用的反例', () => {
  const current = preset({ id: 'code', scope: 'workspace', workspaceSlug: 'a', version: '2' })
  test('Given 显式旧版本 When 匹配新版 Then 不选中并允许显式修复', () => {
    expect(selectablePresetMatchesReference(current, { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'a', presetVersion: '1' })).toBe(false)
    expect(selectablePresetMatchesReference(current, { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'a' })).toBe(true)
  })
  test('Given 另一工作区或缺工作区 When 匹配 Then 不猜目标', () => {
    expect(selectablePresetMatchesReference(current, { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'b' })).toBe(false)
    expect(selectablePresetMatchesReference(current, { presetId: 'code', presetScope: 'workspace' })).toBe(false)
  })
  test('Given 全局引用夹带工作区 When 匹配 Then 拒绝', () => {
    expect(selectablePresetMatchesReference(preset({ id: 'code', isBuiltin: true }), { presetId: 'code', presetScope: 'builtin-meta', workspaceSlug: 'a' })).toBe(false)
  })
  test('Given invalid-base When 列举 Then 不可选择', () => {
    expect(selectableAgentPresets([preset({ id: 'invalid', migrationStatus: 'invalid-base' })])).toEqual([])
  })
  test('Given 显式 unknown When 解析 Then 绝不显示 standard', () => {
    const standard = preset({ id: 'standard', isBuiltin: true })
    expect(presetOf([standard], 'unknown')).toBeUndefined()
    expect(presetOf([standard], undefined)).toBe(standard)
  })
  test('Given 同 ID 跨 scope When 裸 ID 解析 Then 拒绝歧义', () => {
    expect(presetOf([current, preset({ id: 'code', isBuiltin: true })], 'code')).toBeUndefined()
  })
})

test('Given 裸 ID 唯一但目录项目明确属于其他工作区 When 解析 Then 拒绝错工作区', () => {
  const foreign = preset({ id: 'code', scope: 'workspace', workspaceSlug: 'other' })
  expect(resolveSelectableSessionPreset([foreign], 'code', undefined, 'current')).toBeUndefined()
})
