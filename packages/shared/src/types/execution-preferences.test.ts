import { expect, test } from 'bun:test'
import { parseExecutionPreferences, resolveExecutionPreferences } from './execution-preferences'

const route = { channelId: 'a', modelId: 'model' }
const global = { automationModel: route, todoModel: route, childModel: route, automationSession: 'reuse', todoSession: 'fresh' } as const

test('无全局配置时延续旧行为，原有工作区值优先', () => {
  expect(resolveExecutionPreferences()).toEqual({ automationSession: 'daily', todoSession: 'last' })
  expect(resolveExecutionPreferences(undefined, global)).toEqual(global)
})

test('五字段逐项继承，整对覆盖模型，未覆盖字段随全局更新', () => {
  const overrides = { childModel: { ...route, channelId: 'b' }, todoSession: 'last' } as const
  const workspace = parseExecutionPreferences({ ...overrides, todoModel: undefined })
  expect(resolveExecutionPreferences(global, workspace)).toEqual({ ...global, ...overrides })
  const updated = { ...global, todoModel: { ...route, modelId: 'new' } }
  expect(resolveExecutionPreferences(updated, workspace)).toEqual({ ...updated, ...overrides })
  expect(workspace).toEqual(overrides)
  expect(resolveExecutionPreferences(updated, {})).toEqual(updated)
})

test('显式系统行为跨序列化后仍能绕开全局，不影响相邻字段', () => {
  const raw = { automationModel: null, todoModel: null, childModel: null, automationSession: null, todoSession: null }
  const workspace = parseExecutionPreferences(JSON.parse(JSON.stringify(raw)))
  expect(workspace).toEqual(raw)
  expect(resolveExecutionPreferences(global, workspace)).toEqual(resolveExecutionPreferences())
  expect(resolveExecutionPreferences(global, { childModel: null }).todoModel).toEqual(route)
})

test('拒绝残缺模型或非法会话值，路由只保留成对 ID', () => {
  expect(() => parseExecutionPreferences({ todoModel: { modelId: 'm' } })).toThrow('同时选择')
  expect(() => parseExecutionPreferences({ automationSession: 'last' })).toThrow('定时任务')
  expect(() => parseExecutionPreferences({ todoSession: 'reuse' })).toThrow('Todo')
  expect(parseExecutionPreferences({ childModel: { ...route, extra: 1, channelId: ' a ' } })).toEqual({ childModel: route })
})
