import { describe, expect, test } from 'bun:test'
import type { Channel } from '@profer/shared'
import { isChannelEnabledForRuntime } from '@profer/shared'
import { inferAgentBaseUrl, normalizeChannelForCurrentSchema } from './channel-url-routing'

function channel(overrides: Partial<Channel>): Channel {
  return {
    id: 'ch_1',
    name: 'DeepSeek',
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKey: '',
    models: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('渠道 Chat/Agent URL 路由', () => {
  test('Given DeepSeek 旧 Anthropic Base URL When 迁移 Then Chat 与 Agent URL 被拆分', () => {
    const result = normalizeChannelForCurrentSchema(channel({}))

    expect(result.changed).toBe(true)
    expect(result.channel.baseUrl).toBe('https://api.deepseek.com')
    // 派生值不落库：迁移后 agentBaseUrl 交给运行时按官方根地址推导出 /anthropic。
    expect(result.channel.agentBaseUrl).toBeUndefined()
    expect(JSON.stringify(result.channel)).not.toContain('agentBaseUrl')
    expect(inferAgentBaseUrl(result.channel.provider, result.channel.baseUrl, result.channel.agentBaseUrl))
      .toBe('https://api.deepseek.com/anthropic')
  })

  test('Given DeepSeek 旧 Anthropic Base URL 带有显式第三方 Agent 入口 When 迁移 Then 保留显式值', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      agentBaseUrl: 'https://gateway.example.com/anthropic',
    }))

    expect(result.channel.baseUrl).toBe('https://api.deepseek.com')
    expect(result.channel.agentBaseUrl).toBe('https://gateway.example.com/anthropic')
  })

  test('Given DeepSeek Chat Base URL When 推导 Agent URL Then 使用 Anthropic 兼容入口', () => {
    const agentUrl = inferAgentBaseUrl('deepseek', 'https://api.deepseek.com')

    expect(agentUrl).toBe('https://api.deepseek.com/anthropic')
  })

  test('Given DeepSeek OpenAI v1 Base URL When 迁移 Then 改为官方根地址', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      baseUrl: 'https://api.deepseek.com/v1',
    }))

    expect(result.changed).toBe(true)
    expect(result.channel.baseUrl).toBe('https://api.deepseek.com')
    expect(result.channel.agentBaseUrl).toBeUndefined()
    expect(inferAgentBaseUrl(result.channel.provider, result.channel.baseUrl, result.channel.agentBaseUrl))
      .toBe('https://api.deepseek.com/anthropic')
  })

  test('Given DeepSeek 渠道指向第三方网关 When 迁移 Then 不得被官方默认值覆盖', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      baseUrl: 'https://gateway.example.com/anthropic',
    }))

    expect(result.channel.baseUrl).toBe('https://gateway.example.com/anthropic')
    // 第三方地址的 Agent 入口等于推导值，同样不落库；运行时按当前地址推导。
    expect(result.channel.agentBaseUrl).toBeUndefined()
    expect(inferAgentBaseUrl(result.channel.provider, result.channel.baseUrl, result.channel.agentBaseUrl))
      .toBe('https://gateway.example.com/anthropic')
  })

  test('Given 历史配置把推导值持久化进 agentBaseUrl When 归一化 Then 删除该字段且运行时结果不变', () => {
    // 典型形态：老版本 normalize 把 Anthropic 官方入口写回 agentBaseUrl。
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'anthropic',
      baseUrl: 'https://cn.clawnode.cn',
      agentBaseUrl: 'https://cn.clawnode.cn/',
    }))

    expect(result.changed).toBe(true)
    expect(result.channel.agentBaseUrl).toBeUndefined()
    expect(inferAgentBaseUrl(result.channel.provider, result.channel.baseUrl, result.channel.agentBaseUrl))
      .toBe('https://cn.clawnode.cn')

    // 幂等：清理过一次后不再反复改写配置。
    const again = normalizeChannelForCurrentSchema(result.channel)
    expect(again.changed).toBe(false)
    expect(again.channel.agentBaseUrl).toBeUndefined()
  })

  test('Given agentBaseUrl 是用户显式指定的另一入口 When 归一化 Then 保留', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'openai',
      baseUrl: 'https://gateway.example.com/v1',
      agentBaseUrl: 'https://relay.example.com/anthropic',
    }))

    expect(result.channel.agentBaseUrl).toBe('https://relay.example.com/anthropic')
    expect(inferAgentBaseUrl(result.channel.provider, result.channel.baseUrl, result.channel.agentBaseUrl))
      .toBe('https://relay.example.com/anthropic')
  })

  test('Given serverManaged 渠道的服务端 agentBaseUrl 等于推导值 When 归一化 Then 清理', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'openai',
      baseUrl: 'https://gateway.example.com/v1',
      agentBaseUrl: 'https://gateway.example.com/v1',
      serverManaged: true,
    }))

    expect(result.channel.agentBaseUrl).toBeUndefined()
  })

  test('Given serverManaged 渠道的服务端 agentBaseUrl 不同于推导值 When 归一化 Then 保留', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'openai',
      baseUrl: 'https://gateway.example.com/v1',
      agentBaseUrl: 'https://relay.example.com/anthropic',
      serverManaged: true,
    }))

    expect(result.channel.agentBaseUrl).toBe('https://relay.example.com/anthropic')
  })

  test('Given 只靠 Agent 端点的渠道（主地址为空）When 归一化 Then 保留显式 agentBaseUrl', () => {
    // Claude-only 渠道可以只填 Agent 端点；推导值为空时不能把它当成「派生值」清掉。
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'custom',
      baseUrl: '',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['claude'],
    }))

    expect(result.channel.agentBaseUrl).toBe('https://relay.example.com')
  })

  test('Given 空字符串 agentBaseUrl When 归一化 Then 视为未配置并删除字段', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      agentBaseUrl: '',
    }))

    expect(result.changed).toBe(true)
    expect(result.channel.agentBaseUrl).toBeUndefined()
  })

  test('Given DeepSeek 的 Base URL 已切到第三方网关 When 仍留有官方 Agent URL Then Agent 跟随新地址', () => {
    // 历史配置把官方默认值持久化进 agentBaseUrl；用户改 Base URL 后它不能继续生效，
    // 否则 Chat 打网关、Agent 打官方，表现为「换了 URL 依旧请求不到」。
    const agentUrl = inferAgentBaseUrl(
      'deepseek',
      'https://gateway.example.com/v1',
      'https://api.deepseek.com/anthropic',
    )

    expect(agentUrl).toBe('https://gateway.example.com/v1')
  })

  test('Given DeepSeek 渠道显式配置非官方 Agent 入口 When 推导 Then 尊重显式值', () => {
    const agentUrl = inferAgentBaseUrl(
      'deepseek',
      'https://gateway.example.com/v1',
      'https://gateway.example.com/anthropic',
    )

    expect(agentUrl).toBe('https://gateway.example.com/anthropic')
  })

  test('Given 官方 DeepSeek Base URL When 推导 Then 仍使用官方 Anthropic 入口', () => {
    expect(inferAgentBaseUrl('deepseek', 'https://api.deepseek.com')).toBe('https://api.deepseek.com/anthropic')
    expect(inferAgentBaseUrl('deepseek', 'https://api.deepseek.com/v1')).toBe('https://api.deepseek.com/anthropic')
    expect(inferAgentBaseUrl('deepseek', '')).toBe('https://api.deepseek.com/anthropic')
  })

  test('Given 自定义 Anthropic 兼容渠道 When 推导 Agent URL Then 复用用户填写的 Base URL', () => {
    const agentUrl = inferAgentBaseUrl('anthropic-compatible', 'https://gateway.example.com/anthropic/')

    expect(agentUrl).toBe('https://gateway.example.com/anthropic')
  })

  test('Given Anthropic 渠道指向自建网关 When 推导 Agent URL Then 优先用户 Base URL 而非官方默认', () => {
    // 回归：此前直接返回 PROVIDER_DEFAULT_AGENT_URLS.anthropic，Pi-only 的自建
    // Anthropic 网关渠道会被静默打到 api.anthropic.com。
    expect(inferAgentBaseUrl('anthropic', 'https://cn.clawnode.cn')).toBe('https://cn.clawnode.cn')
    // 用户填的就是官方地址时，仍返回官方默认（行为不变）。
    expect(inferAgentBaseUrl('anthropic', 'https://api.anthropic.com')).toBe('https://api.anthropic.com')
    expect(inferAgentBaseUrl('anthropic', '')).toBe('https://api.anthropic.com')
  })

  test('Given OpenAI 渠道没有单独 Agent URL When Pi runtime 请求 Then 复用用户配置的 OpenAI Base URL', () => {
    const agentUrl = inferAgentBaseUrl('openai', 'https://cn.clawnode.cn/v1')

    expect(agentUrl).toBe('https://cn.clawnode.cn/v1')
  })

  test('Given xAI 渠道没有单独 Agent URL When Pi runtime 请求 Then 复用 xAI Responses Base URL', () => {
    expect(inferAgentBaseUrl('xai', 'https://api.x.ai/v1')).toBe('https://api.x.ai/v1')
  })

  test('Given Ollama Chat Base URL When 推导 Agent URL Then 使用服务根地址', () => {
    expect(inferAgentBaseUrl('ollama', 'http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434')
    expect(inferAgentBaseUrl('ollama', 'http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434')
  })

  test.each([
    ['openai', 'https://gateway.example.com/v1'],
    ['openai-responses', 'https://gateway.example.com/v1/responses'],
    ['opencode-go-openai', 'https://gateway.example.com/v1'],
    ['zhipu', 'https://gateway.example.com/api/paas/v4'],
    ['doubao', 'https://gateway.example.com/api/v3'],
    ['qwen', 'https://gateway.example.com/compatible-mode/v1'],
    ['google', 'https://generativelanguage.googleapis.com'],
    ['custom', 'https://gateway.example.com/v1/chat/completions'],
  ] as const)('Given %s Pi 原生渠道 When 推导 Agent URL Then 复用用户填写的 Base URL', (provider, baseUrl) => {
    expect(inferAgentBaseUrl(provider, baseUrl)).toBe(baseUrl)
  })
})

describe('W1 r2 渠道归一化：不静默迁移缺省，原值不丢、不自动启用（T3）', () => {
  test('Given 旧配置缺字段 When 归一化 Then 不写回 agentRuntimes（缺省保持缺省）', () => {
    const legacy = channel({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' })
    const result = normalizeChannelForCurrentSchema(legacy)
    expect(result.channel.agentRuntimes).toBeUndefined()
    expect('agentRuntimes' in result.channel).toBe(false)
    // 身份判定的缺省推导仍在（只是不落盘）。
    expect(isChannelEnabledForRuntime(result.channel, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(result.channel, 'claude')).toBe(false)
    expect(normalizeChannelForCurrentSchema(result.channel).changed).toBe(false)
  })

  test('Given 旧配置缺字段的 xAI 渠道 When 归一化 Then 不写回 agentRuntimes，配置并启用即可用于 Pi', () => {
    const off = normalizeChannelForCurrentSchema(channel({ provider: 'xai', baseUrl: 'https://api.x.ai/v1', agentExperimentalEnabled: false }))
    expect(off.channel.agentRuntimes).toBeUndefined()
    expect(isChannelEnabledForRuntime(off.channel, 'pi')).toBe(true)
    const on = normalizeChannelForCurrentSchema(channel({ provider: 'xai', baseUrl: 'https://api.x.ai/v1', agentExperimentalEnabled: true }))
    expect(on.channel.agentRuntimes).toBeUndefined()
    expect(isChannelEnabledForRuntime(on.channel, 'pi')).toBe(true)
  })

  test('Given agentRuntimes=[] When 归一化 Then 保持空集，但启用渠道仍可用于 Pi', () => {
    for (const provider of ['anthropic', 'openai', 'deepseek', 'xai'] as const) {
      const result = normalizeChannelForCurrentSchema(channel({
        provider,
        baseUrl: provider === 'xai' ? 'https://api.x.ai/v1' : 'https://gateway.example.com/v1',
        agentRuntimes: [],
        agentExperimentalEnabled: true,
      }))
      expect(result.channel.agentRuntimes).toEqual([])
      expect(isChannelEnabledForRuntime(result.channel, 'pi')).toBe(true)
      expect(isChannelEnabledForRuntime({ ...result.channel, enabled: false }, 'pi')).toBe(false)
    }
  })

  test('Given agentRuntimes=[claude] When 归一化 Then 保留原值、不自动启用 Pi、独立 agentBaseUrl 不丢', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      provider: 'anthropic-compatible',
      baseUrl: '',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['claude'],
    }))
    expect(result.channel.agentRuntimes).toEqual(['claude'])
    expect(result.channel.agentBaseUrl).toBe('https://relay.example.com')
    // 独立 Agent 地址不是 Chat 地址：Chat Base URL 仍为空。
    expect(result.channel.baseUrl).toBe('')
    // 旧原值保留；渠道已启用，配置即用于 Pi，Claude 仍不可用。
    expect(isChannelEnabledForRuntime(result.channel, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(result.channel, 'claude')).toBe(false)
  })

  test('Given agentRuntimes=[pi,claude] When 归一化 Then 混合保留原值与已授权的 Pi', () => {
    const result = normalizeChannelForCurrentSchema(channel({ agentRuntimes: ['pi', 'claude'] }))
    expect(result.channel.agentRuntimes).toEqual(['pi', 'claude'])
    expect(isChannelEnabledForRuntime(result.channel, 'pi')).toBe(true)
    expect(isChannelEnabledForRuntime(result.channel, 'claude')).toBe(false)
  })

  test('Given 同一 provider 同名模型跨渠道 When 归一化 Then 两个渠道互不影响', () => {
    const deepseekA = normalizeChannelForCurrentSchema(channel({ id: 'a', provider: 'deepseek', baseUrl: 'https://api.deepseek.com' }))
    const deepseekB = normalizeChannelForCurrentSchema(channel({ id: 'b', provider: 'deepseek', baseUrl: 'https://gateway.example.com/v1' }))
    expect(deepseekA.channel.agentRuntimes).toBeUndefined()
    expect(deepseekB.channel.agentRuntimes).toBeUndefined()
    expect(inferAgentBaseUrl(deepseekA.channel.provider, deepseekA.channel.baseUrl)).toBe('https://api.deepseek.com/anthropic')
    expect(inferAgentBaseUrl(deepseekB.channel.provider, deepseekB.channel.baseUrl)).toBe('https://gateway.example.com/v1')
  })

  test('Given 模型带 context1m 三态与手动 source When 归一化 Then 三态与来源原样保留', () => {
    const result = normalizeChannelForCurrentSchema(channel({
      models: [
        { id: 'auto', name: 'Auto', enabled: true },
        { id: 'force-on', name: 'Force on', enabled: true, context1m: true, source: 'manual' },
        { id: 'force-off', name: 'Force off', enabled: true, context1m: false, source: 'fetched' },
      ],
    }))
    expect(result.channel.models).toEqual([
      { id: 'auto', name: 'Auto', enabled: true },
      { id: 'force-on', name: 'Force on', enabled: true, context1m: true, source: 'manual' },
      { id: 'force-off', name: 'Force off', enabled: true, context1m: false, source: 'fetched' },
    ])
    expect('context1m' in result.channel.models[0]!).toBe(false)
  })

  test('Given 渠道保留 agentRuntimes=[claude] When 二次归一化 Then 幂等且不改写原值', () => {
    const first = normalizeChannelForCurrentSchema(channel({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com', agentRuntimes: ['claude'] }))
    const second = normalizeChannelForCurrentSchema(first.channel)
    expect(second.changed).toBe(false)
    expect(second.channel.agentRuntimes).toEqual(['claude'])
  })
})
