import * as React from 'react'
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { BUILTIN_AGENT_PRESETS, createEffectiveAgentPresetPolicy, previewTurnPolicy, projectWorkPolicy } from '@profer/shared'
import { WorkPolicyDetails } from './WorkPolicyDetails'

const base = BUILTIN_AGENT_PRESETS[0]!
const policy = createEffectiveAgentPresetPolicy({ ...base, skillSlugs: [], mcpServerNames: ['github'], disabledToolGroups: ['memory'] }, { presetId: base.id, presetScope: 'builtin-meta' }, { runtimeSupportsSubagents: true })

test('区分预览和本轮；白名单不是连接状态，长期记忆禁用仅指工具组', () => {
  const html = renderToStaticMarkup(<WorkPolicyDetails policy={projectWorkPolicy(policy, 'preview')} />)
  for (const text of ['下轮预览', '全部关闭', '仅 1 项', '长期记忆', '工具组']) expect(html).toContain(text)
  expect(html).not.toContain('已连接')
  const live = renderToStaticMarkup(<WorkPolicyDetails policy={projectWorkPolicy({ ...policy, allowedSkillSlugs: undefined }, 'running', 'plan')} />)
  for (const text of ['本轮生效', '计划模式', '不额外限制']) expect(live).toContain(text)
  expect(live).not.toContain('下轮预览')
})

test('摘要给出审批差异和受限工具，旧摘要不推断具体工具状态', () => {
  const live = projectWorkPolicy(policy, 'running', 'plan')
  const html = renderToStaticMarkup(<WorkPolicyDetails policy={live} />)
  expect(html).toContain('预设默认')
  expect(html).toContain('长期记忆')
  expect(html).toContain('1 个工具组')
  const unrestricted = createEffectiveAgentPresetPolicy(base, { presetId: base.id, presetScope: 'builtin-meta' }, { runtimeSupportsSubagents: true })
  expect(renderToStaticMarkup(<WorkPolicyDetails policy={projectWorkPolicy(unrestricted, 'preview')} />)).toContain('未禁用工具组或单项')
  const legacy = renderToStaticMarkup(<WorkPolicyDetails policy={{ ...live, groups: undefined }} />)
  expect(legacy).toContain('当前版本仅提供禁用摘要')
})

test('记忆操作分开呈现，禁用全局追加不代表关闭工作区检索', () => {
  const limited = createEffectiveAgentPresetPolicy({ ...base, disabledTools: ['append_global_memory'] },
    { presetId: base.id, presetScope: 'builtin-meta' }, { runtimeSupportsSubagents: true })
  const html = renderToStaticMarkup(<WorkPolicyDetails policy={projectWorkPolicy(limited, 'preview')} />)
  expect(html).toContain('工作区检索：未限制')
  expect(html).toContain('全局查阅：未限制')
  expect(html).toContain('全局追加：已关闭')
  expect(html).not.toContain('记忆已清空')
})
test('单次 Skill 开关只出现在直发预览，可清楚表达作用范围', () => {
  const preview = projectWorkPolicy({ ...policy, allowedSkillSlugs: ['test'] }, 'preview')
  const html = renderToStaticMarkup(<WorkPolicyDetails policy={previewTurnPolicy(preview, { skipSkillsOnce: true })} />)
  expect(html).toContain('下次直发跳过')
  expect(html).toContain('仅 1 项')
})
