import { describe, expect, test } from 'bun:test'
import type { Channel } from '@profer/shared'
import { inferAgentRuntimeModes, isChannelEnabledForRuntime } from '@profer/shared'
import {
  getChannelProtocol,
  getOfficialChannelDisplayName,
  isModelFamilyChannel,
  supportsChannelProtocol,
} from './channel-model-groups'

function ch(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 'ch-1',
    name: '自配渠道',
    provider: 'custom',
    baseUrl: 'https://gateway.example.com/v1',
    apiKey: '',
    models: [],
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function pool(overrides: Partial<Channel> = {}): Pick<Channel, 'id' | 'name' | 'managedType'> {
  return { id: 'newapi-family-gpt', name: 'GPT', managedType: 'model-family', ...overrides }
}

describe('渠道的 Agent 内核勾选', () => {
  // Pi 是唯一执行内核：渠道配置并启用即同时用于 Chat 与 Agent，旧勾选字段不再收窄资格。
  test('Given 老配置没有勾选字段 When 推导内核 Then 一律只推导 Pi（含 xAI）', () => {
    for (const provider of ['deepseek', 'anthropic', 'anthropic-compatible', 'ollama', 'local', 'custom', 'zhipu', 'xai'] as const) {
      expect(inferAgentRuntimeModes({ provider })).toEqual(['pi'])
    }
    expect(inferAgentRuntimeModes({ provider: 'xai', agentExperimentalEnabled: true })).toEqual(['pi'])
  })

  test('Given 任意旧勾选 When 判定可用性 Then 启用即可用于 Pi，Claude 恒不可用', () => {
    const both = ch({ provider: 'custom', agentRuntimes: ['pi', 'claude'] })
    expect(isChannelEnabledForRuntime(both, 'pi')).toBe(true)
    // 旧记录里仍写着 claude 的渠道不再获得任何执行资格
    expect(isChannelEnabledForRuntime(both, 'claude')).toBe(false)

    const onlyPi = ch({ provider: 'custom', agentRuntimes: ['pi'] })
    expect(isChannelEnabledForRuntime(onlyPi, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(onlyPi, 'claude')).toBe(false)

    // 反向：Anthropic 类型只勾 Pi 仍然可用
    const anthropicOnlyPi = ch({ provider: 'anthropic', agentRuntimes: ['pi'] })
    expect(isChannelEnabledForRuntime(anthropicOnlyPi, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(anthropicOnlyPi, 'claude')).toBe(false)

    // 旧记录显式空勾选或只写 claude 也不再关闭 Agent；xAI 不再需要实验开关
    for (const agentRuntimes of [[], ['claude'], undefined] as Array<Array<'pi' | 'claude'> | undefined>) {
      expect(isChannelEnabledForRuntime(ch({ provider: 'custom', agentRuntimes }), 'pi')).toBe(true)
      expect(isChannelEnabledForRuntime(ch({ provider: 'xai', agentRuntimes }), 'pi')).toBe(true)
    }
  })

  test('Given 渠道未启用 When 判定 Then 任何内核都不可用', () => {
    const disabled = ch({ provider: 'deepseek', enabled: false, agentRuntimes: ['pi', 'claude'] })
    expect(isChannelEnabledForRuntime(disabled, 'pi')).toBe(false)
    expect(isChannelEnabledForRuntime(disabled, 'claude')).toBe(false)
  })

  test('Given 老配置无勾选字段 When 判定 Then 按 provider 推导 Pi，claude 一律拒绝', () => {
    // 非白名单类型历史上只能用 Pi，缺字段现在也默认给 Pi
    expect(isChannelEnabledForRuntime(ch({ provider: 'custom' }), 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(ch({ provider: 'custom' }), 'claude')).toBe(false)
    // 旧白名单 provider 同样不再给 claude
    expect(isChannelEnabledForRuntime(ch({ provider: 'deepseek' }), 'claude')).toBe(false)
    expect(isChannelEnabledForRuntime(ch({ provider: 'deepseek' }), 'pi')).toBe(true)
  })
})

describe('运行时的渠道协议过滤', () => {
  test('Given 勾选了 Pi 的 custom 渠道 When 按协议过滤 Then 只放行 openai 协议', () => {
    expect(supportsChannelProtocol(ch({ provider: 'custom', agentRuntimes: ['pi', 'claude'] }), 'anthropic')).toBe(false)
    expect(supportsChannelProtocol(ch({ provider: 'custom', agentRuntimes: ['pi', 'claude'] }), 'openai')).toBe(true)
  })

  test('Given 只勾了 Pi When 按 anthropic 过滤 Then 拦截', () => {
    expect(supportsChannelProtocol(ch({ provider: 'custom', agentRuntimes: ['pi'] }), 'anthropic')).toBe(false)
  })

  test('Given 老配置 When 过滤 Then 只按 Pi 资格判定，不再沿用 Claude 白名单', () => {
    expect(supportsChannelProtocol(ch({ provider: 'deepseek' }), 'openai')).toBe(true)
    expect(supportsChannelProtocol(ch({ provider: 'deepseek' }), 'anthropic')).toBe(false)
    expect(supportsChannelProtocol(ch({ provider: 'ollama' }), 'openai')).toBe(true)
    expect(supportsChannelProtocol(ch({ provider: 'ollama' }), 'anthropic')).toBe(false)
    expect(supportsChannelProtocol(ch({ provider: 'custom' }), 'openai')).toBe(true)
    expect(supportsChannelProtocol(ch({ provider: 'custom' }), 'anthropic')).toBe(false)
    expect(supportsChannelProtocol(ch({ provider: 'zhipu' }), 'openai')).toBe(true)
    expect(supportsChannelProtocol(ch({ provider: 'zhipu' }), 'anthropic')).toBe(false)
  })

  test('Given 未启用渠道 When 过滤 Then 一律拦截', () => {
    expect(supportsChannelProtocol(ch({ provider: 'deepseek', enabled: false }), 'openai')).toBe(false)
    expect(supportsChannelProtocol(ch({ provider: 'deepseek', enabled: false }), 'anthropic')).toBe(false)
  })
})

describe('getChannelProtocol 展示值', () => {
  test('保持单一展示值，不随勾选变化', () => {
    expect(getChannelProtocol('deepseek')).toBe('openai')
    expect(getChannelProtocol('anthropic-compatible')).toBe('anthropic')
    expect(getChannelProtocol('ollama')).toBe('openai')
  })
})

describe('官方模型池展示元数据', () => {
  test('Given 服务端标记 model-family When 渲染名称 Then 显示模型池而不是物理渠道', () => {
    const value = pool({})
    expect(isModelFamilyChannel(value)).toBe(true)
    expect(getOfficialChannelDisplayName(value)).toBe('GPT 模型池')
  })

  test('Given 旧版官方渠道 When 渲染名称 Then 保持兼容的官方渠道名称', () => {
    const value = pool({ id: 'newapi-8', name: 'GPT', managedType: 'legacy' })
    expect(isModelFamilyChannel(value)).toBe(false)
    expect(getOfficialChannelDisplayName(value)).toBe('GPT')
  })

  test('Given 服务端未返回 managedType 但使用稳定模型池 ID When 判断 Then 仍识别为模型池', () => {
    const value = pool({ id: 'newapi-family-claude', name: 'Claude', managedType: undefined })
    expect(isModelFamilyChannel(value)).toBe(true)
    expect(getOfficialChannelDisplayName(value)).toBe('Claude 模型池')
  })
})
