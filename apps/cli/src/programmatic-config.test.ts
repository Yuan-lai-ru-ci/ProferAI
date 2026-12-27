import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 记录 openLocalApp 交给 SDK 的入参；不启动真实宿主。 */
const openCalls: unknown[] = []
mock.module('@profer/sdk', () => ({
  Profer: {
    open: async (options: unknown) => {
      openCalls.push(options)
      return { close: async () => undefined }
    },
  },
}))

const { openLocalApp, readProferChannels } = await import('./programmatic-config')

const originalRaw = process.env.PROFER_CORE_CHANNELS_JSON

afterEach(() => {
  openCalls.length = 0
  if (originalRaw === undefined) delete process.env.PROFER_CORE_CHANNELS_JSON
  else process.env.PROFER_CORE_CHANNELS_JSON = originalRaw
})

describe('CLI 共享渠道环境解析（PROFER_CORE_CHANNELS_JSON）', () => {
  test('未提供环境变量时返回 undefined（SDK 自行读取配置根已保存渠道）', () => {
    expect(readProferChannels()).toBeUndefined()
    expect(readProferChannels('')).toBeUndefined()
  })

  test('兼容旧有效输入：补齐默认 id/name，过滤无效模型并保留确认关系', () => {
    const channel = {
      provider: 'anthropic', baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid',
      confirmedPiAgentBaseUrl: 'https://agent.invalid',
    }
    const parsed = readProferChannels(JSON.stringify([
      {
        ...channel,
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude', enabled: true },
          { id: 'broken', name: 'Broken', enabled: 'yes' },
        ],
        enabled: true,
        agentRuntimes: ['pi', 'retired'],
        credentialMode: 'api-key',
        apiProtocol: 'responses',
        unknownField: 'dropped',
      },
      { ...channel, agentBaseUrl: 'https://agent.invalid', confirmedPiAgentBaseUrl: 'https://obsolete.invalid' },
    ]))
    expect(parsed).toEqual([
      {
        id: 'core-channel-1',
        name: 'core-channel-1',
        provider: 'anthropic',
        apiKey: '',
        models: [{ id: 'claude-sonnet-4-5', name: 'Claude', enabled: true }],
        enabled: true,
        agentRuntimes: ['pi'],
        baseUrl: 'https://chat.invalid',
        agentBaseUrl: 'https://agent.invalid',
        confirmedPiAgentBaseUrl: 'https://agent.invalid',
        credentialMode: 'api-key',
        apiProtocol: 'responses',
      },
      {
        id: 'core-channel-2',
        name: 'core-channel-2',
        provider: 'anthropic',
        apiKey: '',
        baseUrl: 'https://chat.invalid',
        agentBaseUrl: 'https://agent.invalid',
      },
    ])
  })

  test('非法输入一律拒绝，且错误信息不回显凭据原文', () => {
    const secret = 'fixture-secret-never-echo'
    for (const raw of [
      `{broken "${secret}`,
      JSON.stringify({ provider: 'anthropic', apiKey: secret }),
      JSON.stringify([null]),
      JSON.stringify([{ provider: 'unknown-provider', apiKey: secret }]),
    ]) {
      let message = ''
      try { readProferChannels(raw) } catch (error) { message = error instanceof Error ? error.message : String(error) }
      expect(message).toBe('PROFER_CORE_CHANNELS_JSON 配置无效')
      expect(message).not.toContain(secret)
    }
  })
})

describe('openLocalApp 转发到 Profer.open', () => {
  test('按 hello/一次性路径传入 interactive 与超时上限，并传递解析后的渠道', async () => {
    process.env.PROFER_CORE_CHANNELS_JSON = JSON.stringify([{ provider: 'anthropic', apiKey: 'fixture-key' }])
    await openLocalApp('/tmp/local-config', true, { interactionTimeoutMs: 60_000 })
    expect(openCalls).toEqual([{
      mode: 'local',
      configDir: '/tmp/local-config',
      channels: [{ id: 'core-channel-1', name: 'core-channel-1', provider: 'anthropic', apiKey: 'fixture-key' }],
      interactive: true,
      preferredModel: expect.any(Function),
      interactionTimeoutMs: 60_000,
    }])

    delete process.env.PROFER_CORE_CHANNELS_JSON
    await openLocalApp('/tmp/local-config', false)
    expect(openCalls[1]).toEqual({
      mode: 'local', configDir: '/tmp/local-config', channels: undefined, interactive: false, preferredModel: expect.any(Function),
    })
  })

  test('环境配置无效时在打开宿主前拒绝', async () => {
    process.env.PROFER_CORE_CHANNELS_JSON = JSON.stringify([{ provider: 'invalid', apiKey: 'fixture-key' }])
    await expect(openLocalApp('/tmp/local-config', false)).rejects.toThrow('PROFER_CORE_CHANNELS_JSON 配置无效')
    expect(openCalls).toEqual([])
  })
})

describe('openLocalApp 把渠道/偏好根与会话根分开', () => {
  test('channelDir 省略时偏好读会话根，且不向 SDK 传 channelDir', async () => {
    await openLocalApp('/tmp/session-root', false)
    const call = openCalls[0] as Record<string, unknown>
    expect(call).not.toHaveProperty('channelDir')
    expect(call.configDir).toBe('/tmp/session-root')
  })

  test('channelDir 与会话根不同时：透传 channelDir，并优先从渠道根读偏好', async () => {
    const channelRoot = mkdtempSync(join(tmpdir(), 'profer-channel-root-'))
    try {
      writeFileSync(join(channelRoot, 'tui-prefs.json'), JSON.stringify({ selection: { channelId: 'ch-1', modelId: 'deepseek-flash' } }))
      await openLocalApp('/tmp/session-root', true, { askUser: false }, channelRoot)
      const call = openCalls[0] as { channelDir?: string; preferredModel: () => unknown }
      expect(call.channelDir).toBe(channelRoot)
      // 偏好只在渠道根写过；会话根没有该文件，仍要读得到
      expect(call.preferredModel()).toEqual({ channelId: 'ch-1', modelId: 'deepseek-flash' })
    } finally { rmSync(channelRoot, { recursive: true, force: true }) }
  })
})
