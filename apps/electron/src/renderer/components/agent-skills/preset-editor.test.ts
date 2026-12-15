import { expect, test } from 'bun:test'
import { BUILTIN_AGENT_PRESETS } from '@profer/shared'
import { fillPresetExample, validatePresetEditor } from './preset-editor'

const original = BUILTIN_AGENT_PRESETS[0]!
const draft = { name: '审查', channelId: '', modelId: '' }
test('空白、重名定位岗位；编辑可保留原名', () => {
  for (const name of [' ', ` ${original.name} `]) {
    expect(validatePresetEditor({ ...draft, name }, [original], null, false, false)?.section).toBe('info')
  }
  expect(validatePresetEditor({ ...draft, name: original.name }, [original], original, false, false)).toBeUndefined()
})
test('固定路由必须成对且可用，仅旧版可保留仅型号绑定', () => {
  const old = { ...draft, modelId: 'M' }
  const pair = { ...old, channelId: 'A' }
  for (const value of [draft, old, { ...draft, channelId: 'A' }, pair]) {
    expect(validatePresetEditor(value, [], null, true, false)?.section).toBe('model')
  }
  expect(validatePresetEditor(old, [], { ...original, modelId: 'M' }, true, false)).toBeUndefined()
  expect(validatePresetEditor(pair, [], null, true, true)).toBeUndefined()
})
test('示例只填空白，不替换已有指令或岗位信息', () => {
  const example = fillPresetExample({ ...draft, description: '', promptText: '' })
  expect(example.name).toBe(draft.name)
  expect(example.description).toBeTruthy()
  expect(example.promptText).toContain('不修改文件')
  expect(fillPresetExample(example)).toBe(example)
})
