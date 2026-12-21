import { describe, expect, test } from 'bun:test'
import type { AgentSendInput, AgentSessionMeta, Channel } from '@profer/shared'
import { coordinateAgentSend } from './agent-send-coordinator'

const input = { sessionId: 's1', workspaceId: 'ws1', channelId: 'ch1' } as AgentSendInput
const session = { id: 's1', workspaceId: 'ws1', agentRuntime: 'pi' } as AgentSessionMeta
const channel = { id: 'ch1', provider: 'anthropic', enabled: true } as Channel

function deps(overrides: Partial<Parameters<typeof coordinateAgentSend>[1]> = {}) {
  const calls: string[] = []
  return {
    calls,
    value: {
      getSession: () => session,
      workspaceExists: () => true,
      getChannel: () => channel,
      startMirror: async () => { calls.push('mirror') },
      startAgent: async () => { calls.push('run') },
      onMirrorError: () => { calls.push('mirror-error') },
      ...overrides,
    },
  }
}

describe('SEND_MESSAGE 协调器', () => {
  test('Given 绑定校验失败 When 协调发送 Then 不启动镜像或 Agent', async () => {
    const d = deps({ getSession: () => undefined })
    await expect(coordinateAgentSend(input, d.value)).rejects.toThrow('AGENT_SESSION_NOT_FOUND')
    expect(d.calls).toEqual([])
  })

  test('Given 渠道已停用 When 协调发送 Then 不启动 Agent 或镜像', async () => {
    const d = deps({ getChannel: () => ({ ...channel, enabled: false }) })
    await expect(coordinateAgentSend(input, d.value)).rejects.toThrow('AGENT_CHANNEL_DISABLED')
    expect(d.calls).toEqual([])
  })

  test('Given 渠道启用但只留旧 claude 勾选 When Pi 会话发送 Then 正常放行', async () => {
    const d = deps({ getChannel: () => ({ ...channel, agentRuntimes: ['claude'] }) })
    await coordinateAgentSend(input, d.value)
    expect(d.calls).toEqual(['run', 'mirror'])
  })

  test('Given 历史缺来源或为 Claude When 协调发送 Then 拒绝且不启动镜像或 Agent', async () => {
    for (const legacy of [{ id: 's1', workspaceId: 'ws1' }, { id: 's1', workspaceId: 'ws1', agentRuntime: 'claude' }] as AgentSessionMeta[]) {
      for (const request of [input, { ...input, agentRuntime: 'claude' as const }, { ...input, agentRuntime: 'pi' as const }]) {
        const d = deps({ getSession: () => legacy, getChannel: () => ({ ...channel, agentRuntimes: ['pi'] }) })
        await expect(coordinateAgentSend(request, d.value)).rejects.toThrow('AGENT_SESSION_RUNTIME_MISMATCH')
        expect(d.calls).toEqual([])
      }
    }
  })

  test('Given 合法绑定 When 协调发送 Then 先原子启动 Agent 再初始化镜像', async () => {
    const d = deps()
    await coordinateAgentSend(input, d.value)
    expect(d.calls).toEqual(['run', 'mirror'])
  })

  test('Given 镜像失败 When 协调发送 Then 记录后仍运行 Agent', async () => {
    const d = deps({ startMirror: async () => { throw new Error('mirror failed') } })
    await coordinateAgentSend(input, d.value)
    expect(d.calls).toEqual(['run', 'mirror-error'])
  })

  test('Given 隐藏草稿会话 When 协调发送 Then 不在用户消息持久化前启动镜像', async () => {
    const d = deps({ getSession: () => ({ ...session, draft: true }) })
    await coordinateAgentSend(input, d.value)
    expect(d.calls).toEqual(['run'])
  })
})


test('仅通过校验的首次发送固定空会话的渠道和模型，不改已有或部分绑定', async () => {
  const bound: string[][] = []
  for (const patch of [{}, { channelId: 'other' }, { modelId: 'other' }, { agentRuntimeLocked: true }]) {
    const d = deps({
      getSession: () => ({ ...session, agentRuntimeLocked: false, ...patch }),
      getChannel: () => ({ ...channel, models: [{ id: 'm', name: 'M', enabled: true }] }),
      bindFirstModel: (id, channelId, modelId) => { bound.push([id, channelId, modelId]) },
    })
    await expect(coordinateAgentSend({ ...input, modelId: 'missing' }, d.value)).rejects.toThrow('AGENT_MODEL_NOT_IN_CHANNEL')
    await coordinateAgentSend({ ...input, modelId: 'm' }, d.value)
  }
  expect(bound).toEqual([['s1', 'ch1', 'm']])
})
