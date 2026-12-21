import { describe, expect, test } from 'bun:test'
import {
  getChatUnavailableReason,
  hasChatEndpoint,
  inferAgentRuntimeModes,
  isChannelEnabledForAnyRuntime,
  isChannelEnabledForChat,
  isChannelEnabledForRuntime,
  type Channel,
} from './channel'

type PiChannel = Pick<Channel, 'provider' | 'enabled' | 'agentExperimentalEnabled' | 'agentRuntimes'>

/** 渠道资格只取这几个字段；baseUrl 用于 Chat 独立判定。 */
function channel(overrides: Partial<PiChannel & { baseUrl?: string }> = {}): PiChannel & { baseUrl?: string } {
  return { provider: 'anthropic', enabled: true, agentRuntimes: undefined, agentExperimentalEnabled: undefined, baseUrl: 'https://fixture.invalid', ...overrides }
}

describe('渠道资格：Pi 是唯一执行内核，配置并启用即同时用于 Chat 与 Agent', () => {
  test('Given 缺失/空/仅 Pi/混合/仅 Claude 的旧勾选 When 渠道启用 Then Pi 都可用，Claude 恒不可用', () => {
    const legacyValues: Array<Array<'pi' | 'claude'> | undefined> = [undefined, [], ['pi'], ['pi', 'claude'], ['claude']]
    for (const provider of ['anthropic', 'anthropic-compatible', 'deepseek', 'ollama', 'openai', 'xai', 'openai-codex'] as const) {
      for (const agentRuntimes of legacyValues) {
        const value = channel({ provider, agentRuntimes })
        expect(inferAgentRuntimeModes(value)).toEqual(['pi'])
        expect(isChannelEnabledForRuntime(value, 'pi')).toBe(true)
        expect(isChannelEnabledForRuntime(value, 'claude')).toBe(false)
        expect(isChannelEnabledForAnyRuntime(value)).toBe(true)
      }
    }
  })

  test('Given xAI 渠道 When 未开实验开关 Then 配置并启用即可用于 Pi，Claude 仍不可用', () => {
    expect(isChannelEnabledForRuntime(channel({ provider: 'xai' }), 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(channel({ provider: 'xai', agentExperimentalEnabled: true }), 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(channel({ provider: 'xai', agentExperimentalEnabled: true }), 'claude')).toBe(false)
  })

  test('Given 旧记录只写了 claude When 判定 Then 仍可用于 Pi，且原值不被改写', () => {
    const claudeOnly = channel({ provider: 'anthropic', agentRuntimes: ['claude'] })
    expect(isChannelEnabledForRuntime(claudeOnly, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(claudeOnly, 'claude')).toBe(false)
    expect(isChannelEnabledForAnyRuntime(claudeOnly)).toBe(true)
    // 旧原值不批改：判定不能写回或改写原数组。
    expect(claudeOnly.agentRuntimes).toEqual(['claude'])
  })

  test('Given 全局停用 When 任意旧勾选 Then 始终不可执行', () => {
    for (const agentRuntimes of [['pi'], ['pi', 'claude'], [], undefined] as Array<Array<'pi' | 'claude'> | undefined>) {
      expect(isChannelEnabledForRuntime(channel({ enabled: false, agentRuntimes }), 'pi')).toBe(false)
      expect(isChannelEnabledForAnyRuntime(channel({ enabled: false, agentRuntimes }))).toBe(false)
    }
  })
})

describe('W1 r2 Chat 独立：不因 Agent 资格或独立 Agent 地址改变 Chat 可用性', () => {
  test('Given 只勾 Claude 且 baseUrl 为空（有独立 agentBaseUrl）When 判定 Chat Then 拒绝且不偷用 Agent 地址', () => {
    const claudeOnly = { provider: 'anthropic' as const, enabled: true, agentRuntimes: ['claude'] as Array<'pi' | 'claude'>, baseUrl: '' }
    expect(hasChatEndpoint(claudeOnly)).toBe(false)
    expect(getChatUnavailableReason(claudeOnly)).toBe('no-endpoint')
    expect(isChannelEnabledForChat(claudeOnly)).toBe(false)
  })

  test('Given 有 Chat 端点 When 判定 Then Chat 与 Agent 同时可用（不再有单独的 Agent 开关）', () => {
    const chatOnly = { provider: 'openai' as const, enabled: true, agentRuntimes: [] as Array<'pi' | 'claude'>, baseUrl: 'https://fixture.invalid/v1' }
    expect(isChannelEnabledForChat(chatOnly)).toBe(true)
    expect(isChannelEnabledForAnyRuntime(chatOnly)).toBe(true)
  })

  test('Given 只有独立 Agent 地址（baseUrl 为空）When 判定 Then Agent 可用而 Chat 不可用', () => {
    const agentOnly = { provider: 'anthropic' as const, enabled: true, baseUrl: '', agentBaseUrl: 'https://agent.example.com' }
    expect(isChannelEnabledForAnyRuntime(agentOnly)).toBe(true)
    expect(getChatUnavailableReason(agentOnly)).toBe('no-endpoint')
    expect(isChannelEnabledForChat(agentOnly)).toBe(false)
  })

  test('Given xAI OAuth 订阅 When 判定 Chat Then 仍为 subscription-only（不受 Pi 资格影响）', () => {
    const oauth = { provider: 'xai' as const, enabled: true, credentialMode: 'oauth' as const, agentRuntimes: ['pi'] as Array<'pi' | 'claude'>, baseUrl: 'https://api.x.ai/v1' }
    expect(getChatUnavailableReason(oauth)).toBe('subscription-only')
    expect(isChannelEnabledForChat(oauth)).toBe(false)
  })

  test('Given 渠道停用 When 判定 Chat Then disabled（Agent 资格不能让它恢复）', () => {
    expect(getChatUnavailableReason({ provider: 'openai', enabled: false, baseUrl: 'https://fixture.invalid/v1' })).toBe('disabled')
  })
})
