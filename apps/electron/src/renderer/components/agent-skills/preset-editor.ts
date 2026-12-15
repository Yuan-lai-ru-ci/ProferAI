import type { AgentPreset } from '@profer/shared'
import { presetReferenceKey } from './preset-base-line'

export function validatePresetEditor(
  draft: { name: string; channelId: string; modelId: string },
  presets: readonly AgentPreset[], editing: AgentPreset | null,
  fixed: boolean, available: boolean,
) {
  const name = draft.name.trim()
  if (!name) return { section: 'info', field: 'name', message: '请填写预设名称。' } as const
  if (name !== editing?.name.trim() && presets.some(p => p.name.trim() === name &&
      (!editing || presetReferenceKey(p) !== presetReferenceKey(editing)))) {
    return { section: 'info', field: 'name', message: '该名称已被使用，请换一个。' } as const
  }
  // 仅旧预设可原样保留仅型号绑定，不允许新建半对路由。
  const legacy = !draft.channelId && !!draft.modelId && !editing?.channelId && draft.modelId === editing?.modelId
  if (fixed && !legacy && (!draft.channelId || !draft.modelId || !available)) {
    return { section: 'model', field: 'route', message: '请选择可用的渠道和模型，或取消指定模型。' } as const
  }
}

export function fillPresetExample<T extends { name: string; description: string; promptText: string }>(draft: T): T {
  if (draft.promptText.trim()) return draft
  return {
    ...draft,
    name: draft.name.trim() ? draft.name : '发布审查员',
    description: draft.description.trim() ? draft.description : '在发版前检查功能变更和测试覆盖。',
    promptText: '核对版本变更，找出影响发布的风险。\n\n先读变更记录和现有测试，只给出审查意见，不修改文件。\n\n按优先级列出问题、证据和修复建议。',
  }
}
