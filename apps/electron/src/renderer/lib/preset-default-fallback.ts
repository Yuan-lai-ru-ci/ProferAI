import type { AgentPreset, AgentPresetScope } from '@profer/shared'

/**
 * 工作区没有默认预设时，新建会话实际会用哪个预设。
 *
 * 顺序必须与 Core `resolveCorePreset` 的回退一致：内置 → 全局 → 工作区，
 * 各作用域内保持列表原有顺序（内置按元预设常量顺序，全局/工作区按配置文件顺序）。
 * 这里只做展示与一键设默认，不参与运行时解析，避免 UI 顺序（工作区在最前）被误当成回退顺序。
 */
const PRESET_SCOPE_ORDER: AgentPresetScope[] = ['builtin-meta', 'user-global', 'workspace']

function scopeOf(preset: AgentPreset): AgentPresetScope {
  return preset.scope ?? (preset.isBuiltin ? 'builtin-meta' : 'user-global')
}

export function firstAvailablePreset(presets: AgentPreset[]): AgentPreset | undefined {
  for (const scope of PRESET_SCOPE_ORDER) {
    const hit = presets.find((preset) => scopeOf(preset) === scope && preset.enabledInWorkspace !== false)
    if (hit) return hit
  }
  return undefined
}
