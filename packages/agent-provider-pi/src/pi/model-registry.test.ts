import { describe, expect, test } from 'bun:test'
import type { CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent'
import { stream as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions'
import type { Model } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type { XaiOAuthCredentials } from '@profer/shared'
import { buildModel, buildXaiOAuthModel, buildCodexModel, getCodexCatalogModels, resolvePiReasoningCapability } from './model-registry'

function fakeSdk() {
  const configurations: CreateModelRuntimeOptions[] = []
  const models: Array<Record<string, unknown>> = []
  const sdk = { ModelRuntime: { create: async (options: CreateModelRuntimeOptions) => {
    configurations.push(options)
    return {
      setRuntimeApiKey: async () => {},
      registerProvider: (_id: string, config: { models: Array<Record<string, unknown>> }) => models.push(...config.models),
      getModel: () => models.at(-1) ?? { id: 'fixture', contextWindow: 200_000 },
      getModels: () => models,
    }
  } } } as unknown as Parameters<typeof buildModel>[0]
  return { sdk, configurations, models }
}

const credentials: XaiOAuthCredentials = { access: 'fixture-access', refresh: 'fixture-refresh', expires: 100 }

describe('Pi model registry host boundaries', () => {
  test('Given 全局 long When 注册 DeepSeek/未知 Chat 网关 Then 离线请求不携带 OpenAI 专属缓存参数', async () => {
    for (const [provider, baseUrl] of [
      ['deepseek', 'https://api.deepseek.com/v1'],
      ['custom', 'https://gateway.invalid/v1'],
      ['openai', 'https://gateway.invalid/v1'],
    ] as const) {
      const fixture = fakeSdk()
      await buildModel(fixture.sdk, { sessionId: 'isolated-worker', apiKey: 'fixture-key', provider, model: 'deepseek-chat', baseUrl })
      const registered = fixture.models[0]! as unknown as Model<'openai-completions'>
      expect(registered.compat).toMatchObject({ supportsLongCacheRetention: false })
      const requests: Record<string, unknown>[] = []
      const message = await streamCompletions({ ...registered, provider: `profer-${provider}-isolated-worker` }, normalizeContext({
        messages: [{ role: 'user', content: 'fixture', timestamp: 1 }],
      }), {
        apiKey: 'fixture-key', sessionId: 'isolated-worker', env: { PI_CACHE_RETENTION: 'long' },
        fetch: (async (_url: unknown, init?: RequestInit) => {
          requests.push(JSON.parse(String(init?.body)))
          return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
        }) as typeof fetch,
      }).result()
      expect(message.stopReason).toBe('stop')
      expect(requests).toHaveLength(1)
      expect(requests[0]).not.toHaveProperty('prompt_cache_key')
      expect(requests[0]).not.toHaveProperty('prompt_cache_retention')
    }
  })

  test('Given 已支持协议或精确官方端点 When 注册 Then 不禁用既有缓存能力', async () => {
    for (const [provider, baseUrl, model] of [
      ['openai', 'https://api.openai.com/v1', 'gpt-4o'],
      ['custom', 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4'],
      ['anthropic', 'https://api.anthropic.com', 'claude-sonnet-4'],
      ['openai-responses', 'https://gateway.invalid/v1', 'gpt-5.1'],
    ] as const) {
      const fixture = fakeSdk()
      await buildModel(fixture.sdk, { sessionId: 'isolated-worker', apiKey: 'fixture-key', provider, model, baseUrl })
      const compat = fixture.models[0]?.compat as { supportsLongCacheRetention?: boolean } | undefined
      expect(compat?.supportsLongCacheRetention).not.toBe(false)
    }
  })

  test('Given an official policy injected by a host When registering a model Then policy controls the verified window', async () => {
    const official = fakeSdk()
    const input = { sessionId: 'fixture', apiKey: 'fixture-key', provider: 'openai' as const, channelId: 'channel', model: 'gpt-5.6-sol', baseUrl: 'https://fixture.invalid/v1' }
    const checks: string[] = []
    await buildModel(official.sdk, input, { isOfficialManagedChannel: (channel) => { checks.push(channel.id); return true } })
    expect(official.models[0]?.contextWindow).toBe(1_050_000)
    expect(checks).toContain('channel')
    const custom = fakeSdk()
    await buildModel(custom.sdk, input, { isOfficialManagedChannel: () => false })
    expect(custom.models[0]?.contextWindow).toBe(272_000)
    expect(official.configurations[0]).toMatchObject({ modelsPath: null, allowModelNetwork: false })
  })

  test('Given xAI credentials When runtime refreshes Then the host coordinator supplies latest tokens and the callback receives the refresh', async () => {
    const fixture = fakeSdk()
    const latest = { ...credentials, access: 'latest-access' }
    const refreshed = { access: 'new-access', refresh: 'new-refresh', expires: 200 }
    const remembered: string[] = []
    const persisted: XaiOAuthCredentials[] = []
    await buildXaiOAuthModel(fixture.sdk, { channelId: 'channel', model: 'fixture', xaiOAuthCredentials: credentials, onXaiOAuthCredentialsRefreshed: (value) => { persisted.push(value) } }, {
      rememberXaiOAuthCredentials: (channelId, value) => { remembered.push(channelId); expect(value).toBe(credentials); return latest },
      refreshXaiOAuthCredentialsSerial: async (channelId, fallback, refresh) => {
        expect(channelId).toBe('channel')
        expect(fallback.access).toBe(latest.access)
        return refresh(latest)
      },
    })
    const store = fixture.configurations[0]!.credentials!
    await expect(store.modify('xai', async (current) => {
      expect(current).toMatchObject({ type: 'oauth', access: 'latest-access' })
      return { type: 'oauth', ...refreshed }
    })).resolves.toMatchObject(refreshed)
    expect(remembered).toEqual(['channel'])
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject(refreshed)
    await expect(store.read('unrelated')).resolves.toBeUndefined()
  })

  test('Given no xAI credential coordinator When OAuth is requested Then runtime rejects before creating a model runtime', async () => {
    const fixture = fakeSdk()
    await expect(buildXaiOAuthModel(fixture.sdk, { channelId: 'channel', xaiOAuthCredentials: credentials })).rejects.toThrow('宿主凭据协调端口')
    expect(fixture.configurations).toHaveLength(0)
  })

  test('Codex：宿主串行刷新时交给 Pi 的是最新值，其他窗口已刷新则不重复交换', async () => {
    const fixture = fakeSdk()
    const newer = { ...credentials, access: 'already-refreshed', expires: Date.now() + 3_600_000 }
    const model = (await getCodexCatalogModels())[0]!.id
    await buildModel(fixture.sdk, { provider: 'openai-codex', channelId: 'account', sessionId: 'one', model,
      apiKey: '', codexOAuthCredentials: credentials }, { modifyCodex: async (id, modify) => {
      expect(id).toBe('account')
      return await modify(newer) ?? newer
    } })
    const store = fixture.configurations[0]!.credentials!
    const actual = await store.modify('openai-codex', async current => {
      expect(current).toMatchObject({ type: 'oauth', ...newer })
      return undefined
    })
    expect(actual).toMatchObject(newer)
  })

  test('Given Codex credentials When SDK replaces them Then refresh metadata reaches the callback and model selection is preserved', async () => {
    const fixture = fakeSdk()
    const model = (await getCodexCatalogModels())[0]!.id
    const updated: unknown[] = []
    await buildCodexModel(fixture.sdk, { model, codexOAuthCredentials: { ...credentials, accountId: 'account' }, onCodexOAuthCredentialsRefreshed: value => { updated.push(value) } })
    const store = fixture.configurations[0]!.credentials!
    await store.modify('openai-codex', async current => ({ ...current!, type: 'oauth', ...credentials, access: 'refreshed-access', accountId: 'account' }))
    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ access: 'refreshed-access', accountId: 'account' })
  })

  test('Given Google 渠道只填域名或误填 /v1 When 注册 Pi 模型 Then baseUrl 补齐原生 /v1beta', async () => {
    for (const [baseUrl, expected] of [
      ['https://fixture.invalid', 'https://fixture.invalid/v1beta'],
      ['https://fixture.invalid/v1', 'https://fixture.invalid/v1beta'],
      ['https://fixture.invalid/v1beta/', 'https://fixture.invalid/v1beta'],
      ['https://fixture.invalid/v1beta/models', 'https://fixture.invalid/v1beta'],
    ] as const) {
      const fixture = fakeSdk()
      await buildModel(fixture.sdk, { sessionId: 'fixture', apiKey: 'fixture-key', provider: 'google', channelId: 'channel', model: 'gemini-3.7-flash', baseUrl })
      expect(fixture.models[0]?.baseUrl).toBe(expected)
      expect(fixture.models[0]?.api).toBe('google-generative-ai')
    }
  })
})

describe('DeepSeek 档位与目录归一', () => {
  test('Given deepseek-v4.1-flash 走官方 DeepSeek 渠道 When 解析能力 Then 与 deepseek-flash 完全一致（含关闭思考）', async () => {
    const flash = await resolvePiReasoningCapability('deepseek', 'deepseek-flash')
    const versioned = await resolvePiReasoningCapability('deepseek', 'deepseek-v4.1-flash')

    expect(versioned).toEqual(flash)
    // DeepSeek 官方 effort 只有 low / high / max，加关闭思考共四档。
    expect(versioned?.levels).toEqual(['off', 'low', 'high', 'max'])
  })

  test('Given deepseek-v4-pro When 解析能力 Then 不暴露会映射到同一个请求值的档位', async () => {
    const pro = await resolvePiReasoningCapability('deepseek', 'deepseek-v4-pro')

    // Pro 官方只有 high / max：产品「低」和「更高」都会落到同一个值，因此不再单列。
    expect(pro?.levels).toEqual(['off', 'high', 'max'])
    expect(pro?.effortMap).toEqual({ high: 'high', max: 'max' })
  })

  test('Given 第三方网关有自己的 deepseek-v4.1-flash 条目 When 解析能力 Then 不被官方条目覆盖', async () => {
    const qwen = await resolvePiReasoningCapability('qwen', 'deepseek-v4.1-flash')

    // qwen-token-plan 的条目禁止关闭思考（off: null），原始 ID 必须优先于归一后的官方 ID。
    expect(qwen?.source).toBe('pi-catalog')
    expect(qwen?.levels).toEqual(['low', 'high', 'max'])
  })
})

describe('Mistral 原生协议按实测模型声明推理能力', () => {
  test('Given custom 渠道指向 api.mistral.ai 且启用托管的 deepseek When 解析能力 Then 暴露 off/high', async () => {
    const capability = await resolvePiReasoningCapability('custom', 'deepseek-v4-1-flash-1017', 'https://api.mistral.ai/v1')

    // 旧行为把非自家模型一律判为非推理；实测该模型接受 reasoning_effort=high。
    expect(capability).toEqual({
      source: 'profile',
      levels: ['off', 'high'],
      defaultLevel: 'high',
      effortMap: { high: 'high' },
    })
  })

  test('Given Mistral 托管 deepseek 模型 When 注册 Pi 模型 Then reasoning 打开且档位表可用', async () => {
    const fixture = fakeSdk()
    await buildModel(fixture.sdk, {
      sessionId: 'fixture',
      apiKey: 'fixture-key',
      provider: 'custom',
      channelId: 'channel',
      model: 'deepseek-v4-1-flash-1017',
      baseUrl: 'https://api.mistral.ai/v1',
    })
    const model = fixture.models[0] as Record<string, unknown>
    expect(model.api).toBe('mistral-conversations')
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toMatchObject({ high: 'high' })
    // off 必须保持 undefined：Pi 把 null 判为不支持，会把 off 向上 clamp 成 high。
    expect((model.thinkingLevelMap as Record<string, unknown>).off).toBeUndefined()
  })

  test('Given 同一渠道里启用不具备推理能力的 Mistral 模型 When 注册 Then 仍保持关闭', async () => {
    const fixture = fakeSdk()
    await buildModel(fixture.sdk, {
      sessionId: 'fixture',
      apiKey: 'fixture-key',
      provider: 'custom',
      channelId: 'channel',
      model: 'codestral-latest',
      baseUrl: 'https://api.mistral.ai/v1',
    })
    expect((fixture.models[0] as Record<string, unknown>).reasoning).toBe(false)
  })
})
