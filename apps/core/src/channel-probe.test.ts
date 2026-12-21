import { afterEach, describe, expect, test } from 'bun:test'
import { discoverCoreModels, testCoreChannel } from './channel-probe'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Core channel probes', () => {
  test('discovers OpenAI-compatible models using the remote credential without returning it', async () => {
    const secret = 'remote-model-secret'
    let requestedUrl = ''
    let authorization = ''
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input)
      authorization = new Headers(init?.headers).get('authorization') ?? ''
      return Response.json({ data: [{ id: 'model-a' }] })
    }) as unknown as typeof fetch

    const result = await discoverCoreModels({ provider: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: secret })
    expect(result).toMatchObject({ success: true, models: [{ id: 'model-a', source: 'fetched' }] })
    expect(requestedUrl).toBe('https://api.example.test/v1/models')
    expect(authorization).toBe(`Bearer ${secret}`)
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  test('sanitizes provider errors and labels connectivity as model catalog access', async () => {
    const secret = 'do-not-leak'
    globalThis.fetch = (async () => { throw new Error(`request failed ${secret}`) }) as unknown as typeof fetch
    const result = await testCoreChannel({ provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com', apiKey: secret })
    expect(result.success).toBe(false)
    expect(result.message).not.toContain(secret)

    globalThis.fetch = (async () => Response.json({ data: [] })) as unknown as typeof fetch
    const success = await testCoreChannel({ provider: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: secret })
    expect(success).toEqual({ success: true, message: '模型目录连接成功' })
  })

  test('rejects OAuth-only Codex model discovery without a vendor request', async () => {
    let requested = false
    globalThis.fetch = (async () => { requested = true; return Response.json({ data: [] }) }) as unknown as typeof fetch
    const result = await discoverCoreModels({ provider: 'openai-codex', baseUrl: '', apiKey: '' })
    expect(result).toMatchObject({ success: false, models: [] })
    expect(requested).toBe(false)
  })
})

describe('W1 Core 探测：A/B 分离渠道目的地址与桌面一致（T3）', () => {
  function captureFetch() {
    const calls: Array<{ url: string; headers: Headers }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) })
      const url = String(input)
      if (url.includes('/messages')) return Response.json({ content: [{ type: 'text', text: 'ok' }] })
      if (url.includes('/models')) return Response.json({ data: [{ id: 'fixture-model' }], models: [{ name: 'models/fixture-model', supportedGenerationMethods: ['generateContent'] }] })
      return Response.json({ choices: [{ message: { content: 'ok' } }] })
    }) as unknown as typeof fetch
    return calls
  }

  test('未确认或错址的独立 Agent 探测不发送任何凭据', async () => {
    const calls = captureFetch()
    const input = { provider: 'anthropic', runtime: 'pi', baseUrl: 'https://a.invalid', agentBaseUrl: 'https://b.invalid', apiKey: 'fixture' } as const
    expect((await discoverCoreModels(input)).success).toBe(false)
    expect((await testCoreChannel({ ...input, confirmedPiAgentBaseUrl: 'https://c.invalid' })).success).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('Given Anthropic 渠道 A/B 分离且 runtime=pi When 发现 Then 只打 Agent 地址，不打主地址或厂商默认', async () => {
    const calls = captureFetch()
    const result = await discoverCoreModels({
      provider: 'anthropic', baseUrl: 'https://native.example.test', agentBaseUrl: 'https://agent.example.test', confirmedPiAgentBaseUrl: 'https://agent.example.test', apiKey: 'fixture-key', runtime: 'pi',
    })
    expect(result.success).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://agent.example.test/v1/models')
    expect(calls[0]!.url).not.toContain('api.anthropic.com')
  })

  test('Given Anthropic 渠道只给 baseUrl When 发现 Then 不回落厂商默认地址', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'anthropic', baseUrl: 'https://native.example.test', apiKey: 'fixture-key', runtime: 'pi' })
    expect(calls[0]!.url).toBe('https://native.example.test/v1/models')
  })

  test('Given 非 Anthropic 协议 DeepSeek 网关 When 发现 Then 不切 Anthropic，不打 agentBaseUrl', async () => {
    const calls = captureFetch()
    await discoverCoreModels({
      provider: 'deepseek', baseUrl: 'https://gateway.example.test/v1', agentBaseUrl: 'https://agent.example.test', apiKey: 'fixture-key', runtime: 'pi',
    })
    expect(calls[0]!.url).toBe('https://gateway.example.test/v1/models')
  })

  test('Given 远程 Ollama When 发现 Then 仍走本机习惯的 /api/tags', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'ollama', baseUrl: 'https://ollama.example.test/v1', apiKey: '', runtime: 'pi' })
    expect(calls[0]!.url).toBe('https://ollama.example.test/api/tags')
  })

  test('Given DeepSeek 网关走 OpenAI 兼容 When 发现 Then 用 Bearer，不按静态表误加 anthropic-version', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'deepseek', baseUrl: 'https://gateway.example.test/v1', apiKey: 'fixture-key', runtime: 'pi' })
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer fixture-key')
    expect(calls[0]!.headers.get('x-api-key')).toBeNull()
    expect(calls[0]!.headers.get('anthropic-version')).toBeNull()
  })

  test('Given DeepSeek 官方 /anthropic 入口 When 发现 Then 仍用 x-api-key 与 anthropic-version', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'fixture-key', runtime: 'pi' })
    expect(calls[0]!.url).toBe('https://api.deepseek.com/anthropic/v1/models')
    expect(calls[0]!.headers.get('x-api-key')).toBe('fixture-key')
    expect(calls[0]!.headers.get('anthropic-version')).toBe('2023-06-01')
  })

  test('Given 本机 Ollama When 发现 Then 仍用 /api/tags，不误入 Anthropic 协议分支', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', apiKey: '', runtime: 'pi' })
    expect(calls[0]!.url).toBe('http://127.0.0.1:11434/api/tags')
  })

  test('Given 旧引擎 runtime=claude When 探测 Then 不走 Agent 目的、不发请求', async () => {
    const calls = captureFetch()
    const result = await discoverCoreModels({
      provider: 'anthropic', baseUrl: 'https://native.example.test', agentBaseUrl: 'https://agent.example.test', apiKey: 'fixture-key', runtime: 'claude',
    })
    expect(result).toMatchObject({ success: false, models: [] })
    expect(calls).toHaveLength(0)
  })

  test('Given 未指定 runtime When 探测 Then 按 Chat 主地址计，不拿 agentBaseUrl 当目的', async () => {
    const calls = captureFetch()
    await discoverCoreModels({ provider: 'anthropic', baseUrl: 'https://native.example.test', agentBaseUrl: 'https://agent.example.test', apiKey: 'fixture-key' })
    expect(calls[0]!.url).toBe('https://native.example.test/v1/models')
    expect(calls[0]!.url).not.toContain('agent.example.test')
  })
})
