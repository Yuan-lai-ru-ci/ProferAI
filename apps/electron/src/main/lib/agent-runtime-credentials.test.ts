import { beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Channel, CodexOAuthCredentials } from '@profer/shared'
import type { CredentialStore } from '@earendil-works/pi-ai'
import { inferAgentBaseUrl } from './channel-url-routing'

const codex: CodexOAuthCredentials = {
  access: 'fixture-resolved-access', refresh: 'fixture-resolved-refresh',
  expires: Date.now() + 3_600_000, accountId: 'fixture-account',
}
let secret = 'fixture-api-key'
let decryptCalls = 0
let decryptFails = false
let codexFails = false
let commercial = false
const resolveCodex = mock(async () => {
  if (codexFails) throw new Error('fixture refresh rejected')
  return { ...codex }
})
const persistCodex = mock((_channelId: string, _credentials: CodexOAuthCredentials) => {})
const teamAuth = mock(async () => ({ token: 'fixture-team-token', proxyToken: 'fixture-proxy-token', baseUrl: 'https://relay.fixture.invalid' }))
mock.module('./channel-manager', () => ({
  decryptApiKey: () => { decryptCalls++; if (decryptFails) throw new Error('fixture decrypt failed'); return secret },
  isCommercialMode: () => commercial,
  resolveChannelAgentBaseUrl: (channel: Channel) => inferAgentBaseUrl(channel.provider, channel.baseUrl, channel.agentBaseUrl),
  resolveCodexOAuthCredentials: resolveCodex,
  persistCodexOAuthCredentials: persistCodex,
  resolveXaiOAuthCredentials: async () => ({ ...codex }),
  persistXaiOAuthCredentials: () => {},
}))
// 账号与路由策略已收口到发行版契约：mock 接缝从 auth-service 移到 ./edition。
const isManaged = (channel: Pick<Channel, 'id' | 'serverManaged'>): boolean =>
  channel.serverManaged === true || channel.id.startsWith('newapi-')
mock.module('./edition', () => ({
  editionProviders: {
    id: 'commercial',
    account: {
      getSession: teamAuth,
      recoverSession: async () => null,
      getSessionSnapshot: () => null,
      getSessionGeneration: () => (commercial ? 1 : null),
      refreshSession: async () => true,
      restoreSession: async () => false,
      scheduleAutoRefresh: () => {},
      getMembership: () => ({ commercialMode: commercial, membershipTier: 'pro', canSelfConfig: true }),
    },
    credentials: {
      shouldUseManagedRoute: (channel: Pick<Channel, 'id' | 'serverManaged'>) => commercial && isManaged(channel),
      shouldUseBearerAuth: (channel: Pick<Channel, 'id' | 'serverManaged'>) => commercial && isManaged(channel),
      managedPath: (kind: string) =>
        ({ messages: '/v1/proxy/messages', chat: '/v1/proxy/chat', images: '/v1/proxy/images/generations', imageEdits: '/v1/proxy/images/edits', root: '/v1/proxy' } as Record<string, string>)[kind] ?? '',
      managedImageOperationPath: (operation: string, key: string) =>
        `/v1/proxy/images/operations/by-idempotency/${operation}/${key}`,
    },
    remote: { getRelayTicket: async () => null },
    registerIpc: () => {},
  },
}))
mock.module('./build-target', () => ({ isCommercialBuild: () => false }))
const { buildPiRuntimeCredentialOptions, resolveRuntimeCredentials } = await import('./agent-runtime-credentials')
const { buildModel } = await import('./adapters/pi-model-registry')

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 'fixture-channel', name: 'Fixture', provider: 'custom',
    baseUrl: 'https://openai.fixture.invalid/v1', agentBaseUrl: 'https://anthropic.fixture.invalid',
    apiKey: 'fixture-encrypted', enabled: true, models: [], createdAt: 1, updatedAt: 1,
    ...overrides,
  }
}

beforeEach(() => {
  secret = 'fixture-api-key'
  decryptCalls = 0
  decryptFails = false
  codexFails = false
  commercial = false
  resolveCodex.mockClear()
  persistCodex.mockClear()
  teamAuth.mockClear()
})

describe('Agent 请求凭据解析与协议端点', () => {
  test.each(['custom', 'openai', 'openai-responses', 'google', 'qwen', 'xai'] as const)(
    'Given %s 双端点 When Pi 解析 Then 使用原生地址，旧引擎被拒绝', async (provider) => {
      const value = channel({ provider })
      expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({
        ok: true, credentials: { apiKey: secret, baseUrl: value.baseUrl },
      })
      await expect(resolveRuntimeCredentials(value, 'claude')).rejects.toMatchObject({ code: 'AGENT_EXECUTION_REJECTED' })
    },
  )

  test.each([
    { name: '官方 DeepSeek', provider: 'deepseek' as const, baseUrl: 'https://api.deepseek.com', pi: 'https://api.deepseek.com' },
    { name: '第三方 DeepSeek', provider: 'deepseek' as const, baseUrl: 'https://gateway.fixture.invalid/v1', pi: 'https://gateway.fixture.invalid/v1' },
    { name: '本地 Ollama', provider: 'ollama' as const, baseUrl: 'http://127.0.0.1:11434/v1', pi: 'http://127.0.0.1:11434/v1' },
    { name: 'Anthropic 默认', provider: 'anthropic' as const, baseUrl: '', pi: 'https://api.anthropic.com' },
  ])('Given $name 未配独立端点 When 解析 Then 保留协议推导', async ({ provider, baseUrl, pi }) => {
    const value = channel({ provider, baseUrl, agentBaseUrl: undefined })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: pi } })
  })

  test('Given Anthropic 原生渠道 When 指定独立 Anthropic 端点 Then Pi 使用该地址', async () => {
    const value = channel({ provider: 'anthropic-compatible', confirmedPiAgentBaseUrl: 'https://anthropic.fixture.invalid' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: value.agentBaseUrl } })
  })

  test('Given 商业 Relay/直连 When 解析 Then Relay URL 与 Bearer 不受双端点回归影响', async () => {
    commercial = true
    const value = channel({ id: 'newapi-fixture' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({
      ok: true, credentials: { apiKey: 'fixture-proxy-token', baseUrl: 'https://relay.fixture.invalid/v1/proxy', forceBearerAuth: true },
    })
    expect(await resolveRuntimeCredentials({ ...value, directDataPlane: true }, 'pi')).toMatchObject({
      ok: true, credentials: { apiKey: secret, baseUrl: value.baseUrl, forceBearerAuth: false },
    })
  })

  test('Given 解密/刷新失败 When 解析 Then 返回失败而不回退发送 JSON', async () => {
    decryptFails = true
    expect(await resolveRuntimeCredentials(channel(), 'pi')).toEqual({ ok: false, code: 'api_key_decrypt_failed' })
    codexFails = true
    expect(await resolveRuntimeCredentials(channel({ provider: 'openai-codex' }), 'pi')).toEqual({ ok: false, code: 'api_key_decrypt_failed' })
  })

  test.each([
    { provider: 'custom' as const, api: 'openai-completions', baseUrl: 'https://openai.fixture.invalid/v1' },
    { provider: 'openai-responses' as const, api: 'openai-responses', baseUrl: 'https://openai.fixture.invalid/v1' },
    { provider: 'deepseek' as const, api: 'openai-completions', baseUrl: 'https://deepseek.fixture.invalid/v1' },
    { provider: 'ollama' as const, api: 'openai-completions', baseUrl: 'https://ollama.fixture.invalid/v1' },
  ])('Given $provider 双端点 When 构造隔离 Pi 模型 Then 协议地址各自正确', async ({ provider, api, baseUrl }) => {
    const value = channel({ provider, baseUrl })
    const pi = await resolveRuntimeCredentials(value, 'pi')
    if (!pi.ok) throw new Error('fixture resolve failed')
    const sdk = await import('@earendil-works/pi-coding-agent')
    const built = await buildModel(sdk, {
      ...buildPiRuntimeCredentialOptions(value.id, pi.credentials),
      sessionId: 'fixture-endpoint-session', prompt: 'Fixture', model: 'fixture-selected-model',
      permissionMode: 'plan', systemPrompt: 'Fixture', piAgentDir: '/tmp/fixture-pi', piSessionDir: '/tmp/fixture-pi-sessions',
    })
    expect(built.model.id).toBe('fixture-selected-model')
    expect(built.model.api).toBe(api)
    expect(built.model.baseUrl).toBe(baseUrl)
    expect(pi.credentials.codexOAuthCredentials).toBeUndefined()
  })
})

describe('普通 Codex Agent OAuth store 接线', () => {
  test('Given 已保存 JSON When 普通轮次构造 Pi 模型 Then 使用解析后的 OAuth store 并回写刷新', async () => {
    secret = JSON.stringify({ ...codex, access: 'fixture-old-access' })
    const result = await resolveRuntimeCredentials(channel({ provider: 'openai-codex' }), 'pi')
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('fixture resolve failed')
    expect(result.credentials.apiKey).toBe(codex.access)
    expect(result.credentials.apiKey).not.toContain('{')
    expect(resolveCodex).toHaveBeenCalledWith('fixture-channel')
    const options = buildPiRuntimeCredentialOptions('fixture-channel', result.credentials)
    let store: CredentialStore | undefined
    const model = {
      id: 'gpt-5.5', name: 'Fixture Codex', api: 'openai-codex-responses' as const,
      provider: 'openai-codex', baseUrl: 'https://chatgpt.fixture.invalid/backend-api',
      reasoning: true, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 272_000, maxTokens: 32_000,
    }
    const setKey = mock(async () => {})
    const sdk = {
      ModelRuntime: {
        create: async (createOptions: { credentials: CredentialStore; modelsPath: string | null; allowModelNetwork: boolean }) => {
          store = createOptions.credentials
          expect(createOptions.modelsPath).toBeNull()
          expect(createOptions.allowModelNetwork).toBe(false)
          return { getModel: () => model, getModels: () => [model], setRuntimeApiKey: setKey }
        },
      },
    } as unknown as Parameters<typeof buildModel>[0]
    const built = await buildModel(sdk, {
      ...options, sessionId: 'fixture-session', prompt: 'Fixture', permissionMode: 'plan',
      systemPrompt: 'Fixture', piAgentDir: '/tmp/fixture-pi', piSessionDir: '/tmp/fixture-pi-sessions', model: model.id,
    })
    expect(built.model.id).toBe(model.id)
    expect(setKey).not.toHaveBeenCalled()
    expect(await store?.read('openai-codex')).toEqual({ type: 'oauth', ...codex })
    const refreshed = { ...codex, access: 'fixture-new-access', refresh: 'fixture-new-refresh', expires: codex.expires + 3600 }
    await store?.modify('openai-codex', async () => ({ type: 'oauth', ...refreshed }))
    expect(persistCodex).toHaveBeenCalledTimes(1)
    expect(persistCodex).toHaveBeenCalledWith('fixture-channel', { type: 'oauth', ...refreshed })
    expect(await store?.read('openai-codex')).toMatchObject({ access: refreshed.access, accountId: codex.accountId })
  })

  test('Given Relay 恢复为普通 API key When 重建选项 Then 清除旧 OAuth store/callback', () => {
    const options = buildPiRuntimeCredentialOptions('fixture-channel', {
      apiKey: 'fixture-relay-token', provider: 'custom', baseUrl: 'https://relay.fixture.invalid/v1/proxy', forceBearerAuth: true,
    })
    expect(options.codexOAuthCredentials).toBeUndefined()
    expect(options.onCodexOAuthCredentialsRefreshed).toBeUndefined()
    expect(options.xaiOAuthCredentials).toBeUndefined()
    expect(options.onXaiOAuthCredentialsRefreshed).toBeUndefined()
  })
})

describe('W1 目的地址不漂移：A/B 分离渠道不向错误主机或厂商默认地址发密钥（T3）', () => {
  test('Given 双端点 custom 渠道 When Pi 解析 Then 使用原生地址且不泄露到 Agent 地址', async () => {
    const value = channel({ provider: 'custom', baseUrl: 'https://native.fixture.invalid/v1', agentBaseUrl: 'https://agent.fixture.invalid' })
    const pi = await resolveRuntimeCredentials(value, 'pi')
    expect(pi).toMatchObject({ ok: true, credentials: { baseUrl: 'https://native.fixture.invalid/v1' } })
    if (pi.ok) expect(pi.credentials.baseUrl).not.toBe(value.agentBaseUrl)
  })

  test('Given 双端点 deepseek 渠道 When Pi 解析 Then 跟随当前 Base URL，不回落官方主机', async () => {
    const gateway = channel({ provider: 'deepseek', baseUrl: 'https://gateway.fixture.invalid/v1', agentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(gateway, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://gateway.fixture.invalid/v1' } })
    const official = channel({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com', agentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(official, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://api.deepseek.com' } })
  })

  test('Given 远程 Ollama 渠道 When Pi 解析 Then 使用其原生地址，不回落本机或官方主机', async () => {
    const value = channel({ provider: 'ollama', baseUrl: 'https://ollama.fixture.invalid/v1', agentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://ollama.fixture.invalid/v1' } })
  })

  test.each([undefined, 'https://stale.fixture.invalid'])('未确认或过期确认 %s 在解密前阻止改投 B', async confirmedPiAgentBaseUrl => {
    const { resolveCredentialPreflightTypedError } = await import('./agent-preflight-typed-errors')
    const value = channel({ provider: 'anthropic', baseUrl: 'https://chat.fixture.invalid', agentBaseUrl: 'https://agent.fixture.invalid', confirmedPiAgentBaseUrl })
    const result = await resolveRuntimeCredentials(value, 'pi')
    expect(result).toEqual({ ok: false, code: 'agent_endpoint_unconfirmed' })
    expect(decryptCalls).toBe(0)
    expect(teamAuth).not.toHaveBeenCalled()
    if (result.ok) throw new Error('unexpected credential release')
    const detail = resolveCredentialPreflightTypedError(result.code)
    expect(detail?.canRetry).toBe(false)
    expect(detail?.actions?.[0]?.action).toBe('open_channel_settings')
  })

  test('同一地址尾斜杠不要求再次确认；托管渠道不套用手工确认', async () => {
    const baseUrl = 'https://native.fixture.invalid'
    const value = channel({ provider: 'anthropic', baseUrl, agentBaseUrl: baseUrl + '/' })
    expect((await resolveRuntimeCredentials(value)).ok).toBe(true)
    commercial = true
    const managed = { ...value, serverManaged: true, agentBaseUrl: 'https://service.fixture.invalid' }
    expect(await resolveRuntimeCredentials(managed)).toMatchObject({ ok: true, credentials: { forceBearerAuth: true } })
  })

  test('Given Anthropic 协议 A/B 分离渠道 When Pi 解析 Then 使用 Agent 地址并在凭据中返回', async () => {
    const value = channel({ provider: 'anthropic', baseUrl: 'https://native.fixture.invalid', agentBaseUrl: 'https://agent.fixture.invalid', confirmedPiAgentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://agent.fixture.invalid' } })
  })

  test('Given xAI 两种协议 When Pi 解析 Then 保留用户选择的 apiProtocol 且地址不漂移', async () => {
    const value = channel({ provider: 'xai', baseUrl: 'https://api.x.ai/v1', agentBaseUrl: 'https://agent.fixture.invalid', apiProtocol: 'chat-completions' })
    const result = await resolveRuntimeCredentials(value, 'pi')
    expect(result).toMatchObject({ ok: true, credentials: { baseUrl: 'https://api.x.ai/v1', xaiApiProtocol: 'chat-completions' } })
    if (result.ok) expect(result.credentials.baseUrl).not.toBe(value.agentBaseUrl)
  })

  test('Given xAI 缺失 apiProtocol When Pi 解析 Then 不伪造协议（保留 undefined，由调用方按 Responses 处理）', async () => {
    const value = channel({ provider: 'xai', baseUrl: 'https://api.x.ai/v1', apiProtocol: undefined })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { xaiApiProtocol: undefined } })
  })

  test('Given DeepSeek 显式 /anthropic 入口带独立 Agent 地址 When Pi 解析 Then 与探测一致地消费 agentBaseUrl', async () => {
    const value = channel({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', agentBaseUrl: 'https://agent.fixture.invalid', confirmedPiAgentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://agent.fixture.invalid' } })
  })

  test('Given 本机 Ollama 带独立 Agent 地址 When Pi 解析 Then 与探测一致地消费 agentBaseUrl', async () => {
    const value = channel({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', agentBaseUrl: 'https://agent.fixture.invalid', confirmedPiAgentBaseUrl: 'https://agent.fixture.invalid' })
    expect(await resolveRuntimeCredentials(value, 'pi')).toMatchObject({ ok: true, credentials: { baseUrl: 'https://agent.fixture.invalid' } })
  })
})
