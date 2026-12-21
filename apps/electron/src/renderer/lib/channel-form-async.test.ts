import { describe, expect, test } from 'bun:test'
import { buildChannelDraftPatch, buildPiAgentConfirmationPatch, createSerialDraftQueue, isCurrentAsyncRequest, isPiAgentConfirmationStale, isPiAgentEndpointConfirmed, piAgentEndpointConfirmation, usesOAuthCredentials, validateChannelCreation } from './channel-form-async'
import type { ChannelCreateInput } from '@profer/shared'

describe('渠道表单异步控制', () => {
  test('连续输入只串行保存最新草稿，flush 会等待所有写入', async () => {
    const saved: string[] = []
    let release: (() => void) | undefined
    const first = new Promise<void>((resolve) => { release = resolve })
    const queue = createSerialDraftQueue(async (draft: string) => {
      if (draft === 'a') await first
      saved.push(draft)
    })
    queue.replace('a')
    const flushing = queue.flush()
    queue.replace('b')
    expect(saved).toEqual([])
    release?.()
    await flushing
    expect(saved).toEqual(['a', 'b'])
    expect(queue.hasPending()).toBe(false)
  })

  test('写入失败保留草稿，下一次 flush 可以重试', async () => {
    let attempts = 0
    const queue = createSerialDraftQueue(async (draft: string) => {
      attempts += 1
      if (attempts === 1) throw new Error(`failed:${draft}`)
    })
    queue.replace('retry-me')
    await expect(queue.flush()).rejects.toThrow('failed:retry-me')
    expect(queue.hasPending()).toBe(true)
    await queue.flush()
    expect(attempts).toBe(2)
    expect(queue.hasPending()).toBe(false)
  })

  test('明确丢弃只取消排队草稿，不会在 flush 中重新保存', async () => {
    const saved: string[] = []
    const queue = createSerialDraftQueue(async (draft: string) => { saved.push(draft) })
    queue.replace('discarded')
    queue.cancel()
    await queue.flush()
    expect(saved).toEqual([])
  })


  test('两个 flush 共享同一 drain，等待第二份草稿而非提前结束', async () => {
    const releases: Array<() => void> = []
    const saved: string[] = []
    const queue = createSerialDraftQueue(async (draft: string) => {
      saved.push(draft)
      await new Promise<void>((resolve) => releases.push(resolve))
    })
    queue.replace('first')
    const first = queue.flush()
    queue.replace('second')
    const second = queue.flush()
    expect(first).toBe(second)
    releases.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(saved).toEqual(['first', 'second'])
    expect(queue.hasPending()).toBe(true)
    releases.shift()?.()
    await Promise.all([first, second])
    expect(queue.hasPending()).toBe(false)
  })

  test('在途失败后不会复活已丢弃草稿；settle 只等待，不写队列', async () => {
    let reject!: (reason: Error) => void
    const calls: string[] = []
    const queue = createSerialDraftQueue(async (draft: string) => {
      calls.push(draft)
      await new Promise<void>((_resolve, no) => { reject = no })
    })
    queue.replace('sent')
    const sent = queue.flush().catch(() => {})
    queue.replace('discarded')
    queue.cancel()
    const settled = queue.settle()
    reject(new Error('fixture-failure'))
    await Promise.all([sent, settled])
    await queue.flush()
    expect(calls).toEqual(['sent'])
    expect(queue.hasPending()).toBe(false)
  })

  test('失败期间新草稿优先于旧草稿，成功后 flush 不重复写', async () => {
    let reject!: (reason: Error) => void
    let first = true
    const calls: string[] = []
    const queue = createSerialDraftQueue(async (draft: string) => {
      calls.push(draft)
      if (first) {
        first = false
        await new Promise<void>((_resolve, no) => { reject = no })
      }
    })
    queue.replace('old')
    const sent = queue.flush().catch(() => {})
    queue.replace('latest')
    reject(new Error('fixture-failure'))
    await sent
    await queue.flush()
    await queue.flush()
    expect(calls).toEqual(['old', 'latest'])
  })

  test('普通字段增量不会重传已保存 key，包括 OAuth 与其它窗口替换', () => {
    expect(buildChannelDraftPatch({ name: 'old', apiKey: 'fixture-key' }, { name: 'new', apiKey: 'fixture-key' })).toEqual({ name: 'new' })
    expect(buildChannelDraftPatch({ name: 'old' }, { name: 'new', apiKey: undefined })).toEqual({ name: 'new' })
    expect(buildChannelDraftPatch({ apiKey: 'old' }, { apiKey: 'new' })).toEqual({ apiKey: 'new' })
    expect(usesOAuthCredentials('openai-codex', undefined)).toBe(true)
    expect(usesOAuthCredentials('xai', 'oauth')).toBe(true)
    expect(usesOAuthCredentials('xai', 'api-key')).toBe(false)
  })

  test('创建统一校验拒绝无模型、全禁用、空名称/地址/凭据，允许 Ollama 与 OAuth 无普通 Key', () => {
    const input: ChannelCreateInput = { name: 'Fixture', provider: 'openai', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-key', models: [{ id: 'model', name: 'Model', enabled: true }], enabled: true }
    expect(validateChannelCreation(input)).toBeNull()
    expect(validateChannelCreation({ ...input, models: [] })).not.toBeNull()
    expect(validateChannelCreation({ ...input, models: [{ ...input.models[0]!, enabled: false }] })).not.toBeNull()
    expect(validateChannelCreation({ ...input, name: ' ' })).not.toBeNull()
    expect(validateChannelCreation({ ...input, baseUrl: ' ' })).not.toBeNull()
    expect(validateChannelCreation({ ...input, apiKey: ' ' })).not.toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'ollama', apiKey: '' })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'local', apiKey: '' })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'xai', credentialMode: 'oauth', apiKey: '' })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'openai-codex', baseUrl: '', apiKey: '' })).toBeNull()
    // 非 Anthropic 协议必须有主地址，独立 Agent 端点不能替代。
    expect(validateChannelCreation({ ...input, provider: 'custom', baseUrl: '', agentBaseUrl: 'https://relay.example.com' })).not.toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'openai', baseUrl: '', agentBaseUrl: 'https://relay.example.com' })).not.toBeNull()
    // Anthropic 协议可由独立 Agent 端点满足「有服务端点」；两者都空仍拒绝。旧 agentRuntimes 不再影响校验。
    expect(validateChannelCreation({ ...input, provider: 'anthropic-compatible', baseUrl: '', agentBaseUrl: 'https://relay.example.com' })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'anthropic-compatible', baseUrl: '', agentBaseUrl: 'https://relay.example.com', agentRuntimes: ['claude'] })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'anthropic-compatible', baseUrl: '', agentBaseUrl: 'https://relay.example.com', agentRuntimes: [] })).toBeNull()
    expect(validateChannelCreation({ ...input, provider: 'anthropic-compatible', baseUrl: '', agentBaseUrl: '' })).not.toBeNull()
  })
  test('旧请求返回时必须同时满足 request id 和配置 key', () => {
    expect(isCurrentAsyncRequest(2, 2, 'provider=b', 'provider=b')).toBe(true)
    expect(isCurrentAsyncRequest(1, 2, 'provider=a', 'provider=b')).toBe(false)
    expect(isCurrentAsyncRequest(2, 2, 'provider=a', 'provider=b')).toBe(false)
  })
})

describe('Core 旧 A≠B 的 Anthropic Agent 地址确认', () => {
  const base = { provider: 'anthropic' as const, baseUrl: 'https://chat.example.com' }
  const target = 'https://agent.example.com'

  test('Anthropic 协议 A≠B 时需要确认；确认串必须与确切 B 一致才生效', () => {
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: target })).toEqual({ required: true, target, confirmed: false })
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: target, confirmedPiAgentBaseUrl: target })).toEqual({ required: true, target, confirmed: true })
    // 旧确认、换 B、空白不同都算未确认。
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: target, confirmedPiAgentBaseUrl: 'https://old.example.com' }).confirmed).toBe(false)
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: 'https://other.example.com', confirmedPiAgentBaseUrl: target }).confirmed).toBe(false)
    // 确认值必须与 B 一致（去首尾空白后）。
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: ` ${target} `, confirmedPiAgentBaseUrl: target }).confirmed).toBe(true)
  })

  test('同址（A=B）、非 Anthropic 协议、官方托管渠道都不需要确认', () => {
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: 'https://chat.example.com' }).required).toBe(false)
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: 'https://chat.example.com/' }).required).toBe(false)
    expect(piAgentEndpointConfirmation({ provider: 'openai', baseUrl: 'https://chat.example.com', agentBaseUrl: target }).required).toBe(false)
    expect(piAgentEndpointConfirmation({ ...base, agentBaseUrl: target, serverManaged: true }).required).toBe(false)
    // 没有 Independent B 时不需要确认。
    expect(piAgentEndpointConfirmation({ ...base }).required).toBe(false)
  })

  test('确认前不得写确认字段，也不自动把旧确认带出；确认只对确切 B 有效', () => {
    expect(buildPiAgentConfirmationPatch({ confirmed: false, needsConfirmation: true, target })).toBeUndefined()
    expect(buildPiAgentConfirmationPatch({ confirmed: true, needsConfirmation: false, target })).toBeUndefined()
    expect(buildPiAgentConfirmationPatch({ confirmed: true, needsConfirmation: true, target })).toBe(target)
    expect(isPiAgentConfirmationStale({ confirmedTarget: target, agentBaseUrl: 'https://other.example.com' })).toBe(true)
    expect(isPiAgentConfirmationStale({ confirmedTarget: target, agentBaseUrl: target })).toBe(false)
    expect(isPiAgentEndpointConfirmed(target, ` ${target} `)).toBe(true)
    expect(isPiAgentEndpointConfirmed(target, 'https://other.example.com')).toBe(false)
  })

  test('通用增量补丁不携带确认字段；只带用户实际改动的普通字段', () => {
    const patch = buildChannelDraftPatch(
      { name: 'old', confirmedPiAgentBaseUrl: target, agentBaseUrl: target },
      { name: 'new', confirmedPiAgentBaseUrl: target, agentBaseUrl: target },
    )
    expect(patch).toEqual({ name: 'new' })
    expect('confirmedPiAgentBaseUrl' in patch).toBe(false)
    // 即使 draft 里塞了确认字段，增量也不会带出。
    expect(buildChannelDraftPatch({ name: 'old' }, { name: 'old', confirmedPiAgentBaseUrl: target })).toEqual({})
  })
})
