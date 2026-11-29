import { expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@profer/shared'
import { projectSessionForTransport, mergePiEntryBindings } from './session-transport'

const base: AgentSessionMeta = { id: 'session', title: '标题', agentRuntime: 'pi', createdAt: 1, updatedAt: 2 }

test('传输投影剔除 Pi 绑定与检查点，保留其余元数据', () => {
  const meta: AgentSessionMeta = { ...base, archived: true, revision: 3, piEntryBindings: { message: 'entry' }, piFileCheckpoints: { message: 'checkpoint' } }
  const light = projectSessionForTransport(meta)
  expect(light).toEqual({ ...base, archived: true, revision: 3 })
  expect('piEntryBindings' in light).toBe(false)
  expect('piFileCheckpoints' in light).toBe(false)
})

test('没有 Pi 状态时原样返回，不复制对象', () => {
  expect(projectSessionForTransport(base)).toBe(base)
})

test('回归：provider 增量上报必须合并，不能覆盖已有锚点', () => {
  const current = { 'message-a': 'entry-1', 'message-b': 'entry-2' }
  const incoming = { 'message-c': 'entry-3' }
  expect(mergePiEntryBindings(current, incoming)).toEqual({
    'message-a': 'entry-1',
    'message-b': 'entry-2',
    'message-c': 'entry-3',
  })
})

test('同一消息重新生成时以新 entry 为准', () => {
  expect(mergePiEntryBindings({ 'message-a': 'old' }, { 'message-a': 'new' })).toEqual({ 'message-a': 'new' })
})

test('首次上报与空上报的边界行为', () => {
  expect(mergePiEntryBindings(undefined, { 'message-a': 'entry-1' })).toEqual({ 'message-a': 'entry-1' })
  const current = { 'message-a': 'entry-1' }
  expect(mergePiEntryBindings(current, undefined)).toBe(current)
  expect(mergePiEntryBindings(current, {})).toEqual(current)
})
