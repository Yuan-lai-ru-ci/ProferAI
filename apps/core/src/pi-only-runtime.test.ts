import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { discoverCoreModels } from './channel-probe'
import { createCoreAgentRuntime, createRuntimeQuery } from './runtime'

const session = { id: 'old', title: '历史', createdAt: 1, updatedAt: 1 }

test('Core 存量无来源或旧引擎：有 Pi 渠道也不能重新执行', () => {
  for (const agentRuntime of [undefined, 'claude'] as const) {
    expect(() => createRuntimeQuery({ ...session, agentRuntime }, 'test')).toThrow('新建 Pi')
  }
  expect(createRuntimeQuery({ ...session, agentRuntime: 'pi', modelId: 'claude-sonnet-4-5' }, 'test')).toMatchObject({
    runtime: 'pi', modelId: 'claude-sonnet-4-5',
  })
})

test('Core 未确认的 Anthropic 独立目的地址不能静默接收旧凭据；明确确认后才允许构造请求', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'core-pi-route-'))
  const channel = { id: 'dual', name: 'dual', provider: 'anthropic' as const, apiKey: 'synthetic',
    baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid' }
  const runtime = createCoreAgentRuntime({ configDir, host: '127.0.0.1', port: 0, workspaceRoot: join(configDir, 'ws'), channels: [channel] })
  try {
    const workspaceId = runtime.workspaces.createManaged('测试').id
    const input = { workspaceId, title: '测试', channelId: channel.id, modelId: 'claude-sonnet-4-5' }
    expect(() => runtime.sessions.create({ ...input, runtime: 'claude' })).toThrow('Pi')
    const meta = runtime.sessions.create(input)
    expect(meta.agentRuntime).toBe('pi')
    expect(() => runtime.createQuery(meta, 'test')).toThrow('确认')
    runtime.updateChannel(channel.id, { confirmedPiAgentBaseUrl: channel.agentBaseUrl })
    expect(runtime.createQuery(meta, 'test').modelId).toBe(input.modelId)
    runtime.updateChannel(channel.id, { agentBaseUrl: 'https://other.invalid' })
    expect(() => runtime.createQuery(meta, 'test')).toThrow('确认')
    runtime.updateChannel(channel.id, { agentBaseUrl: channel.agentBaseUrl })
    expect(() => runtime.createQuery(meta, 'test')).toThrow('确认')
    expect(() => runtime.updateChannel(channel.id, { confirmedPiAgentBaseUrl: 'https://other.invalid' })).toThrow('确认')
    expect(runtime.listChannelConfigs()[0]?.confirmedPiAgentBaseUrl).toBeUndefined()
    runtime.updateChannel(channel.id, { agentBaseUrl: 'https://other.invalid', confirmedPiAgentBaseUrl: 'https://other.invalid' })
    expect(runtime.createQuery(meta, 'test').modelId).toBe(input.modelId)
    expect(runtime.sessions.readMessages(meta.id)).toHaveLength(0)
  } finally {
    await runtime.shutdown()
    rmSync(configDir, { recursive: true, force: true })
  }
})


test('Core 的 Chat 与真实 Pi 各自只向确认的 A/B 发送 Anthropic 请求，重启后不串址', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'core-pi-dual-'))
  const calls: string[] = []
  const model = 'claude-sonnet-4-5'
  const listen = (name: string) => Bun.serve({ hostname: '127.0.0.1', port: 0,
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname
      const body = request.method === 'POST' ? await request.json() as { model?: string } : {}
      calls.push(`${name} ${request.method} ${path} ${body.model ?? '-'}`)
      if (path.endsWith('/models')) return Response.json({ data: [{ id: model }] })
      const events = [
        ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'synthetic success' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }],
        ['message_stop', { type: 'message_stop' }],
      ]
      return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const a = listen('A')
  const b = listen('B')
  const config = { configDir, host: '127.0.0.1', port: 0, workspaceRoot: join(configDir, 'ws') }
  const channel = { id: 'dual', name: 'dual', provider: 'anthropic' as const, apiKey: 'synthetic',
    baseUrl: `http://127.0.0.1:${a.port}`, agentBaseUrl: `http://127.0.0.1:${b.port}`,
    models: [{ id: model, name: 'Claude', enabled: true }] }
  let runtime = createCoreAgentRuntime(config, { independent: true })
  try {
    runtime.createChannel(channel)
    const workspaceId = runtime.workspaces.createManaged('隔离').id
    const meta = runtime.createConfiguredSession({ workspaceId, channelId: channel.id, modelId: model })
    expect(() => runtime.createQuery(meta, 'no')).toThrow('确认')
    expect(calls).toEqual([])
    runtime.updateChannel(channel.id, { confirmedPiAgentBaseUrl: channel.agentBaseUrl })
    await runtime.shutdown()
    runtime = createCoreAgentRuntime(config, { independent: true })
    expect((await discoverCoreModels(channel)).success).toBe(true)
    expect((await discoverCoreModels({ ...channel, runtime: 'pi', confirmedPiAgentBaseUrl: channel.agentBaseUrl })).success).toBe(true)
    const query = runtime.createQuery(runtime.sessions.getMeta(meta.id)!, 'synthetic')
    expect(await runtime.coordinator.run(query).promise).toEqual({ status: 'completed' })
    expect(JSON.stringify(runtime.sessions.readMessages(meta.id))).toContain('synthetic success')
    const conversation = await runtime.chat!.operation(C.CREATE_CONVERSATION, []) as { id: string }
    await runtime.chat!.operation(C.SEND_MESSAGE, [{ conversationId: conversation.id, runId: crypto.randomUUID(), userMessage: 'synthetic', channelId: channel.id, modelId: model }])
    for (let i = 0; i < 200 && (calls.length < 4 || runtime.chat!.snapshot().activeRuns.length); i++) await Bun.sleep(10)
    expect(calls).toEqual(['A GET /v1/models -', 'B GET /v1/models -', `B POST /v1/messages ${model}`, `A POST /v1/messages ${model}`])
  } finally {
    await runtime.shutdown()
    a.stop(true)
    b.stop(true)
    rmSync(configDir, { recursive: true, force: true })
  }
}, 20_000)
