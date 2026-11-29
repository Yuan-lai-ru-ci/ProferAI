import { expect, test } from 'bun:test'
import type { AgentPreset } from '@profer/shared'
import { firstAvailablePreset } from './preset-default-fallback'

const preset = (id: string, scope: AgentPreset['scope'], enabledInWorkspace?: boolean, isBuiltin = false): AgentPreset => ({
  id, name: id, description: '', isBuiltin, createdAt: 0, updatedAt: 0,
  ...(scope ? { scope } : {}),
  ...(enabledInWorkspace === undefined ? {} : { enabledInWorkspace }),
})

test('无默认时按内置 → 全局 → 工作区取首个可用，与 Core resolveCorePreset 顺序一致', () => {
  // UI 列表顺序是工作区在前，回退顺序必须仍然是内置优先，否则提示与真实解析不一致。
  const presets = [preset('111', 'workspace'), preset('g1', 'user-global'), preset('standard', 'builtin-meta')]
  expect(firstAvailablePreset(presets)?.id).toBe('standard')
})

test('被禁用的候选逐级跳过', () => {
  const presets = [
    preset('111', 'workspace'),
    preset('standard', 'builtin-meta', false),
    preset('code', 'builtin-meta', false),
    preset('g1', 'user-global'),
  ]
  expect(firstAvailablePreset(presets)?.id).toBe('g1')
})

test('工作区预设仅在没有任何内置/全局可用时兜底', () => {
  const presets = [preset('minimal', 'builtin-meta', false), preset('111', 'workspace', true)]
  expect(firstAvailablePreset(presets)?.id).toBe('111')
})

test('作用域缺失时按 isBuiltin 推断，全部不可用返回 undefined', () => {
  expect(firstAvailablePreset([preset('meta', undefined, true, true)])?.id).toBe('meta')
  expect(firstAvailablePreset([preset('111', 'workspace', false), preset('meta', 'builtin-meta', false)])).toBeUndefined()
  expect(firstAvailablePreset([])).toBeUndefined()
})
