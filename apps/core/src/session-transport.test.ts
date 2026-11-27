import { expect, test } from 'bun:test'
import type { AgentSessionMeta } from '@profer/shared'
import { projectSessionForTransport } from './session-transport'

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
