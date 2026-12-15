import { expect, test } from 'bun:test'
import { modelChoices } from './model-choices'

const original = { channelId: 'one', modelId: 'old' }
const preferred = { channelId: 'two', modelId: 'old' }
const channel = { id: 'one', name: 'A', provider: 'custom' as const, enabled: true, agentRuntimes: ['pi' as const],
  models: ['old', 'disabled', 'a', 'b', 'c'].map(id => ({ id, name: id, enabled: id !== 'disabled' })) }
const other = { ...channel, id: 'two', name: 'B' }

test('只推荐明确的备选与原渠道可用型号，跨渠道同名型号必须区分', () => {
  expect(modelChoices([channel, other], 'pi', original, preferred)).toEqual([
    { route: preferred, label: 'B / old' }, { route: { channelId: 'one', modelId: 'a' }, label: 'A / a' },
  ])
  expect(modelChoices([other], 'pi', original)).toEqual([])
  expect(modelChoices([channel], 'pi', original)?.map(item => item.route.modelId)).toEqual(['a', 'b'])
})

test('加载中不误报失效，禁用渠道、停用型号及不兼容内核不推荐', () => {
  expect(modelChoices(undefined, 'pi', original)).toBeUndefined()
  expect(modelChoices([channel, other], 'claude', original, preferred)).toEqual([])
  expect(modelChoices([{ ...other, enabled: false }], 'pi', original, preferred)).toEqual([])
  expect(modelChoices([other], 'pi', original, { channelId: 'two', modelId: 'disabled' })).toEqual([])
})
