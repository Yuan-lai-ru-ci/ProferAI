import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgentAdapter, type PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { SDKMessage } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { createCoreContextUsageStore } from './context-usage'

function assistant(input: PiAgentQueryOptions): SDKMessage {
  return {
    type: 'assistant', session_id: input.sessionId, uuid: crypto.randomUUID(),
    message: { role: 'assistant', model: input.model, content: [], usage: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  } as unknown as SDKMessage
}

// 真实故障：Core 运行时不看渠道模型上的 1M 偏好，`global:` 这类网关模型一律按 200K 注册与显示。
test('Core Pi 查询下发渠道模型的 1M 偏好，读数分母跟随运行时注册窗口', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-context-window-'))
  const calls: PiAgentQueryOptions[] = []
  const query = spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(async function* (input) {
    calls.push(input)
    input.onContextWindow?.(1_000_000)
    yield assistant(input)
    yield { type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(), usage: { input_tokens: 1000, output_tokens: 10 }, total_cost_usd: 0 } as SDKMessage
  })
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'gateway', name: 'gateway', provider: 'openai-codex', apiKey: 'unused',
      models: [{ id: 'global:deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true, context1m: true }] }],
  })
  try {
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id,
      title: 'context window', runtime: 'pi', channelId: 'gateway', modelId: 'global:deepseek-v4.1-flash' })
    const outcome = await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'context window fixture')).promise
    expect(outcome).toEqual({ status: 'completed' })
    expect(calls.at(-1)).toMatchObject({ model: 'global:deepseek-v4.1-flash', context1m: true })
    const persisted = JSON.parse(await readFile(join(root, 'session-workspaces', session.id, '.context', 'context-usage.json'), 'utf8'))
    expect(persisted.snapshot).toMatchObject({ inputTokens: 1000, contextWindow: 1_000_000 })
  } finally {
    await runtime.shutdown()
    query.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('渠道没有 1M 偏好时不下发 true，读数沿用模型推断', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-context-window-off-'))
  const calls: PiAgentQueryOptions[] = []
  const query = spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(async function* (input) {
    calls.push(input)
    yield { type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(), usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 } as SDKMessage
  })
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'gateway', name: 'gateway', provider: 'openai-codex', apiKey: 'unused',
      models: [{ id: 'global:deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true }] }],
  })
  try {
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id,
      title: 'context window off', runtime: 'pi', channelId: 'gateway', modelId: 'global:deepseek-v4.1-flash' })
    await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'context window fixture')).promise
    expect(calls.at(-1)?.context1m ?? null).toBeNull()
  } finally {
    await runtime.shutdown()
    query.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('Core 读数保存运行时注册窗口，而不是模型名推断的兜底窗口', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-context-window-store-'))
  const store = createCoreContextUsageStore(root, 'core-a', () => 500)
  try {
    const identity = { coreId: 'core-a', sessionId: 'session-a', runId: 'run-a', startedAt: 100 }
    store.begin(identity)
    const reading = store.observe(identity, {
      type: 'assistant', session_id: 'session-a', uuid: 'u',
      message: { role: 'assistant', model: 'global:deepseek-v4.1-flash', content: [], usage: { input_tokens: 1000, output_tokens: 10 } },
    } as unknown as SDKMessage, 1_000_000)
    expect(reading).toMatchObject({ inputTokens: 1000, contextWindow: 1_000_000 })
    expect(store.get('session-a')).toMatchObject({ inputTokens: 1000, contextWindow: 1_000_000 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// 单引擎后：同一组合仍由 Pi 真实装配下发到 provider；显式 Claude 历史不再获得执行机会。
test('Core Pi 查询下发 Claude 模型与 1M 偏好；显式 Claude 会话在 provider 前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-context-window-pi-1m-'))
  const { capturePiQueries, importClaudeHistory } = await import('./pi-query-fixture')
  const capture = capturePiQueries()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'unused',
      models: [{ id: 'claude-sonnet-4-5', name: 'Sonnet 4.5', enabled: true, context1m: true }] }],
  })
  try {
    const workspaceId = (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id
    const session = runtime.sessions.create({ workspaceId,
      title: 'pi context window', runtime: 'pi', channelId: 'offline', modelId: 'claude-sonnet-4-5' })
    expect(await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'pi context window fixture')).promise).toEqual({ status: 'completed' })
    expect(capture.calls).toHaveLength(1)
    expect(capture.calls[0]).toMatchObject({ model: 'claude-sonnet-4-5', context1m: true, agentRuntime: 'pi', provider: 'anthropic' })
    // 反例：存量 Claude 会话既不能查询模型，也不得触发任何 Pi provider 调用。
    const claude = await importClaudeHistory(runtime, workspaceId, { title: 'claude history' })
    expect(claude.agentRuntime).toBe('claude')
    expect(() => runtime.createQuery(runtime.sessions.getMeta(claude.id)!, 'claude context window fixture')).toThrow('请新建 Pi 会话')
    expect(capture.calls).toHaveLength(1)
  } finally {
    await runtime.shutdown()
    capture.restore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

// 自动压缩协同：窗口必须是运行时注册值，压缩边界后的读数要继续带同一个分母。
test('压缩边界前后的读数都带运行时窗口，边界采用 post_tokens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-context-window-compact-'))
  const query = spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(async function* (input) {
    input.onContextWindow?.(1_000_000)
    yield {
      type: 'assistant', session_id: input.sessionId, uuid: crypto.randomUUID(),
      message: { role: 'assistant', model: input.model, content: [], usage: { input_tokens: 700_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    } as unknown as SDKMessage
    yield { type: 'system', subtype: 'compacting', session_id: input.sessionId, uuid: crypto.randomUUID() } as unknown as SDKMessage
    yield { type: 'system', subtype: 'compact_boundary', session_id: input.sessionId, uuid: crypto.randomUUID(),
      compact_metadata: { post_tokens: 12_000 } } as unknown as SDKMessage
    yield { type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(), usage: { input_tokens: 700_000, output_tokens: 100 }, total_cost_usd: 0 } as SDKMessage
  })
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'gateway', name: 'gateway', provider: 'openai-codex', apiKey: 'unused',
      models: [{ id: 'global:deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true, context1m: true }] }],
  })
  const published: Array<{ message: { type?: string; subtype?: string }; contextUsage?: { inputTokens: number; contextWindow?: number } }> = []
  runtime.subscribe(event => {
    const payload = event.payload as { kind?: string; message?: { type?: string; subtype?: string }; contextUsage?: { inputTokens: number; contextWindow?: number } } | undefined
    if (payload?.kind === 'sdk_message' && payload.message) published.push({ message: payload.message, ...(payload.contextUsage ? { contextUsage: payload.contextUsage } : {}) })
  })
  try {
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id,
      title: 'compact fixture', runtime: 'pi', channelId: 'gateway', modelId: 'global:deepseek-v4.1-flash' })
    expect(await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'compact fixture')).promise)
      .toEqual({ status: 'completed' })
    const assistant = published.find(item => item.message.type === 'assistant')
    const boundary = published.find(item => item.message.subtype === 'compact_boundary')
    // 70% 占用仍在 1M 窗口内：读数与分母都必须按运行时窗口，不能回落到模型名推断的 200K。
    expect(assistant?.contextUsage).toMatchObject({ inputTokens: 700_000, contextWindow: 1_000_000 })
    expect(boundary?.contextUsage).toMatchObject({ inputTokens: 12_000, contextWindow: 1_000_000 })
    const persisted = JSON.parse(await readFile(join(root, 'session-workspaces', session.id, '.context', 'context-usage.json'), 'utf8'))
    expect(persisted.snapshot).toMatchObject({ inputTokens: 12_000, contextWindow: 1_000_000 })
  } finally {
    await runtime.shutdown()
    query.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
