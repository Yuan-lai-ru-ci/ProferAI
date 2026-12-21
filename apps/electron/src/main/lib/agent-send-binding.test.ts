import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeMode, AgentSendInput, AgentSessionMeta, Channel } from '@profer/shared'
import { validateAgentSendBinding } from './agent-send-binding'

const input = { sessionId: 's1', workspaceId: 'ws1', channelId: 'ch2' } as AgentSendInput
const session = { id: 's1', workspaceId: 'ws1', channelId: 'ch1' } as AgentSessionMeta
const channel = {
  id: 'ch2',
  provider: 'anthropic',
  enabled: true,
  models: [
    { id: 'model-enabled', name: 'Enabled model', enabled: true },
    { id: 'model-disabled', name: 'Disabled model', enabled: false },
  ],
} as Channel

describe('Agent 消息发送归属校验', () => {
  test('Given 不存在 session When 校验 Then 拒绝且返回稳定错误码', () => {
    expect(validateAgentSendBinding(input, undefined, true, channel)).toMatchObject({ ok: false, code: 'AGENT_SESSION_NOT_FOUND' })
  })

  test('Given workspace 不匹配或已删除 When Pi 会话校验 Then 拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding({ ...input, workspaceId: 'ws2' }, piSession, true, channel)).toMatchObject({ ok: false, code: 'AGENT_SESSION_WORKSPACE_MISMATCH' })
    expect(validateAgentSendBinding(input, piSession, false, channel)).toMatchObject({ ok: false, code: 'AGENT_WORKSPACE_NOT_FOUND' })
  })

  test('Given 渠道不存在或停用 When Pi 会话校验 Then 拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding(input, piSession, true, undefined)).toMatchObject({ ok: false, code: 'AGENT_CHANNEL_NOT_FOUND' })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, enabled: false })).toMatchObject({ ok: false, code: 'AGENT_CHANNEL_DISABLED' })
    // 来源未核实的历史先被拒，不会走到渠道校验
    expect(validateAgentSendBinding(input, session, true, undefined)).toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
  })

  test('Given Pi session 历史渠道不同但请求渠道已启用 When 校验 Then 保留合法切换', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding({ ...input, modelId: 'model-enabled' }, piSession, true, channel)).toEqual({ ok: true })
    // 来源未核实的历史不能借渠道切换放行
    expect(validateAgentSendBinding({ ...input, modelId: 'model-enabled' }, session, true, channel))
      .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
  })

  test('Given session 为 Pi When 延迟的 Claude 请求到达 Then 在启动 SDK 前拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding({ ...input, agentRuntime: 'claude' }, piSession, true, channel))
      .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    expect(validateAgentSendBinding({ ...input, agentRuntime: 'pi' }, piSession, true, channel)).toEqual({ ok: true })
  })

  test('Given session 明确为 Claude 历史 When 省略或显式 Pi 请求发送 Then 在 main 拒绝', () => {
    const claudeSession = { ...session, agentRuntime: 'claude' } as AgentSessionMeta
    for (const request of [input, { ...input, agentRuntime: 'claude' as const }, { ...input, agentRuntime: 'pi' as const }]) {
      expect(validateAgentSendBinding(request, claudeSession, true, channel))
        .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    }
  })

  test('Given session 缺 agentRuntime 来源历史 When 发送 Then 不按 Pi 或 Claude 放行', () => {
    const legacySession = { id: 's1', workspaceId: 'ws1', channelId: 'ch1' } as AgentSessionMeta
    for (const target of [{ ...channel, agentRuntimes: ['pi'] as AgentRuntimeMode[] }, { ...channel, agentRuntimes: ['claude'] as AgentRuntimeMode[] }]) {
      for (const request of [input, { ...input, agentRuntime: 'pi' as const }, { ...input, agentRuntime: 'claude' as const }]) {
        expect(validateAgentSendBinding(request, legacySession, true, target))
          .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
      }
    }
  })

  test('Given session 显式 Pi When 请求非 Pi 原值 Then 拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    for (const raw of [null, '', 'legacy']) {
      expect(validateAgentSendBinding({ ...input, agentRuntime: raw as unknown as AgentSendInput['agentRuntime'] }, piSession, true, { ...channel, agentRuntimes: ['pi'] }))
        .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    }
  })

  test('Given model 不属于渠道或已停用 When Pi 会话校验 Then 在启动 SDK 前拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding({ ...input, modelId: 'other-channel-model' }, piSession, true, channel))
      .toMatchObject({ ok: false, code: 'AGENT_MODEL_NOT_IN_CHANNEL' })
    expect(validateAgentSendBinding({ ...input, modelId: 'model-disabled' }, piSession, true, channel))
      .toMatchObject({ ok: false, code: 'AGENT_MODEL_DISABLED' })
  })

  test('Given Pi 会话 When 渠道已启用 Then 任意旧勾选都放行；渠道停用则拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, agentRuntimes: ['pi'] })).toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, agentRuntimes: ['pi', 'claude'] })).toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, agentRuntimes: ['claude'] })).toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, agentRuntimes: [] })).toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, enabled: false }))
      .toMatchObject({ ok: false, code: 'AGENT_CHANNEL_DISABLED' })
  })

  test('Given 渠道关闭 claude 或仅勾选 claude When 旧会话发送 Then 在 main 拒绝', () => {
    const claudeSession = { ...session, agentRuntime: 'claude' } as AgentSessionMeta
    // Claude 历史在任何渠道上都不获得执行资格，错误先于渠道资格报出并禁止发送。
    for (const target of [{ ...channel, agentRuntimes: ['pi'] as AgentRuntimeMode[] }, { ...channel, agentRuntimes: [] as AgentRuntimeMode[] }, { ...channel, agentRuntimes: ['claude'] as AgentRuntimeMode[] }]) {
      expect(validateAgentSendBinding(input, claudeSession, true, target))
        .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    }
  })

  test('Given 老 Codex 渠道 When Pi 或缺省来源会话发送 Then 按内核资格校验', () => {
    const codex = { ...channel, provider: 'openai-codex' as const }
    // 缺省来源没有证据，不按 Pi 放行；只有明确的 Pi 会话才能使用仅开放 Pi 的 Codex 渠道。
    expect(validateAgentSendBinding(input, session, true, codex))
      .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    expect(validateAgentSendBinding(input, { ...session, agentRuntime: 'claude' }, true, codex))
      .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
    expect(validateAgentSendBinding(input, { ...session, agentRuntime: 'pi' }, true, codex)).toEqual({ ok: true })
  })

  test('Given xAI 渠道已启用 When Pi 会话发送 Then 不再看旧勾选或实验开关；Claude 历史仍拒绝', () => {
    const piSession = { ...session, agentRuntime: 'pi' } as AgentSessionMeta
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, provider: 'xai', agentRuntimes: [] }))
      .toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, provider: 'xai', agentRuntimes: ['pi'], agentExperimentalEnabled: true }))
      .toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, provider: 'xai', agentRuntimes: ['claude'] }))
      .toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, provider: 'xai', agentRuntimes: ['pi', 'claude'], agentExperimentalEnabled: true }))
      .toEqual({ ok: true })
    expect(validateAgentSendBinding(input, piSession, true, { ...channel, provider: 'xai', enabled: false }))
      .toMatchObject({ ok: false, code: 'AGENT_CHANNEL_DISABLED' })
    expect(validateAgentSendBinding(input, { ...session, agentRuntime: 'claude' } as AgentSessionMeta, true, { ...channel, provider: 'xai', agentRuntimes: ['pi', 'claude'] }))
      .toMatchObject({ ok: false, code: 'AGENT_SESSION_RUNTIME_MISMATCH' })
  })
})
