import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCoreMessageOptions } from './message-input'
import { createCoreAgentRuntime, createRuntimeQuery } from './runtime'

const session = { id: 'session', title: 'test', createdAt: 1, updatedAt: 1, agentRuntime: 'pi' as const }
test('compact boolean survives the strict message parser and Core query (false stays false)', () => {
  for (const compactRequest of [true, false]) {
    const options = parseCoreMessageOptions({ compactRequest }, true)
    expect(options).toEqual({ compactRequest })
    expect(createRuntimeQuery(session, '/compact', undefined, options).providerInput).toMatchObject({ compactRequest })
  }
  for (const compactRequest of ['true', 1, null, {}, []]) {
    expect(() => parseCoreMessageOptions({ compactRequest }, true)).toThrow('invalid compact request')
  }
})
test('Claude explicit manual compact is rejected rather than silently becoming a normal prompt', () => {
  expect(() => createRuntimeQuery({ ...session, agentRuntime: 'claude' }, '/compact', undefined,
    parseCoreMessageOptions({ compactRequest: true }, true))).toThrow('仅可查看或导出')
})

test('Core usage survives restart, rejects stale/wrong identity, and invalidates at real compact boundary only', async () => {
  const { createCoreContextUsageStore } = await import('./context-usage')
  const root = await mkdtemp(join(tmpdir(), 'core-context-'))
  const identity = { coreId: 'owner', sessionId: 'session', runId: 'run-1', startedAt: 10 }
  const message = { type: 'assistant', message: { model: 'offline', usage: { input_tokens: 10, cache_read_input_tokens: 20 } } } as any
  try {
    const store = createCoreContextUsageStore(root, 'owner', () => 100)
    store.begin(identity)
    expect(store.observe(identity, message)).toMatchObject({ inputTokens: 30, usageUpdatedAt: 100 })
    expect(createCoreContextUsageStore(root, 'owner').get('session')).toMatchObject({ ...identity, inputTokens: 30 })
    expect(createCoreContextUsageStore(root, 'another').get('session')).toBeNull()
    const next = { ...identity, runId: 'run-2', startedAt: 20 }
    store.begin(next)
    store.observe(identity, { type: 'system', subtype: 'compact_boundary' } as any)
    expect(store.get('session')).toMatchObject({ inputTokens: 30 })
    store.observe(next, { type: 'system', subtype: 'compact_noop' } as any)
    expect(store.get('session')).toMatchObject({ inputTokens: 30 })
    store.observe(next, { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 5 } } as any)
    expect(store.get('session')).toMatchObject({ inputTokens: 5, runId: 'run-2', startedAt: 20 })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Core runtime native context usage read never requires a desktop store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-context-runtime-'))
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, coreId: 'owner' }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('offline')
    const meta = runtime.sessions.create({ workspaceId: workspace.id, title: 'offline', runtime: 'pi' })
    expect(await runtime.nativeOperations.operation(meta.id, 'context_usage')).toBeNull()
    expect(() => runtime.nativeOperations.operation('missing', 'context_usage')).toThrow()
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('legacy Pi /compact command is recognized by Core without requiring a renderer-only extra field', () => {
  expect(createRuntimeQuery(session, ' /compact ').providerInput).toMatchObject({ compactRequest: true })
  // 旧记录的斜线命令同样不可降级为普通消息。
  expect(() => createRuntimeQuery({ ...session, agentRuntime: 'claude' }, '/compact')).toThrow('仅可查看或导出')
  expect(createRuntimeQuery(session, 'explain /compact').providerInput).toBeUndefined()
  expect(createRuntimeQuery(session, '/compact', undefined, { compactRequest: false }).providerInput).toMatchObject({ compactRequest: false })
})

test('/compact <自定义摘要指令>：指令原样传给 Pi，纯 /compact 不带空指令', () => {
  expect(createRuntimeQuery(session, '/compact 只保留部署相关决定').providerInput)
    .toMatchObject({ compactRequest: true, compactInstructions: '只保留部署相关决定' })
  expect(createRuntimeQuery(session, '  /compact   多行\n指令  ').providerInput)
    .toMatchObject({ compactRequest: true, compactInstructions: '多行\n指令' })
  expect(createRuntimeQuery(session, '/compact').providerInput).toEqual({ compactRequest: true })
  // 说明正文里出现斜线不代表是命令
  expect(createRuntimeQuery(session, '/compactx').providerInput).toBeUndefined()
})

test('HTTP and WebSocket reject malformed compact flags, and WS exposes Core-owned usage read', async () => {
  const { createCoreServer, listenCoreServer, closeCoreServer } = await import('./server')
  const { default: WebSocket } = await import('ws')
  const root = await mkdtemp(join(tmpdir(), 'core-context-wire-'))
  const runtime = createCoreAgentRuntime({ configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, coreId: 'owner', mockAgent: true })
  const workspace = runtime.workspaces.createManaged('wire')
  const meta = runtime.sessions.create({ workspaceId: workspace.id, title: 'wire', runtime: 'pi' })
  const server = createCoreServer({ version: 'context-test', runtime, apiKey: 'context-fixture-only' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const port = (server.address() as import('node:net').AddressInfo).port
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['profer.v1'], { headers: { authorization: 'Bearer context-fixture-only' } })
  let sequence = 0
  const command = (body: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
    const id = `context:${++sequence}`
    const receive = (raw: any) => { const frame = JSON.parse(String(raw)); if (frame.commandId === id) { clearTimeout(timer); socket.off('message', receive); resolve(frame) } }
    const timer = setTimeout(() => { socket.off('message', receive); reject(new Error('context WS fixture timeout')) }, 2000)
    socket.on('message', receive); socket.send(JSON.stringify({ ...body, _cmdId: id }))
  })
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    for (const compactRequest of ['true', null, 1, {}]) {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/${meta.id}/messages`, { method: 'POST', headers: { authorization: 'Bearer context-fixture-only', 'content-type': 'application/json' }, body: JSON.stringify({ prompt: '/compact', compactRequest }) })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'invalid compact request' })
      expect(await command({ type: 'send_message', sessionId: meta.id, prompt: '/compact', compactRequest })).toMatchObject({ ok: false, error: 'invalid compact request' })
    }
    expect(await command({ type: 'native_operation', sessionId: meta.id, operation: 'context_usage', input: {} })).toMatchObject({ ok: true, data: null })
    expect(runtime.listRuns()).toHaveLength(0)
  } finally { socket.terminate(); await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})


test('usage snapshot ignores replay/subagent usage, rejects path escapes/corrupt data, and suppresses late settled writes', async () => {
  const { createCoreContextUsageStore } = await import('./context-usage')
  const root = await mkdtemp(join(tmpdir(), 'core-usage-invalid-'))
  const store = createCoreContextUsageStore(root, 'owner', () => 123)
  const identity = { coreId: 'owner', sessionId: 's', runId: 'run', startedAt: 10 }
  try {
    store.begin(identity)
    const message = { type: 'assistant', message: { model: 'offline', usage: { input_tokens: 42 } } } as any
    store.observe(identity, message)
    store.observe(identity, { ...message, parent_tool_use_id: 'child', message: { ...message.message, usage: { input_tokens: 900 } } })
    store.observe(identity, { type: 'system', subtype: 'compact_boundary', isReplay: true } as any)
    expect(store.get('s')).toMatchObject({ inputTokens: 42 })
    store.observe(identity, { type: 'system', subtype: 'compact_boundary', parent_tool_use_id: 'child' } as any)
    expect(store.get('s')).toMatchObject({ inputTokens: 42 })
    store.observe(identity, { type: 'system', subtype: 'compact_boundary' } as any)
    expect(store.get('s')).toBeNull()
    expect(createCoreContextUsageStore(root, 'owner').get('s')).toBeNull()
    store.finish(identity)
    store.observe(identity, message)
    expect(store.get('s')).toBeNull()
    expect(() => store.get('../escape')).toThrow()
    await writeFile(join(root, 'session-workspaces', 's', '.context', 'context-usage.json'), '{"coreId":"owner","sessionId":"s","runId":"run","startedAt":10,"snapshot":{"inputTokens":-1}}')
    expect(store.get('s')).toBeNull()
    const other = await mkdtemp(join(tmpdir(), 'core-usage-outside-'))
    try {
      await symlink(other, join(root, 'session-workspaces', 'redirect'))
      expect(() => store.get('redirect')).toThrow()
    } finally { await rm(other, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('direct session create validates malformed references and leaves latest bindings unversioned across a run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-session-reference-'))
  const runtime = createCoreAgentRuntime({ configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  try {
    const workspace = runtime.workspaces.createManaged('reference')
    const ref = { presetId: 'standard', presetScope: 'builtin-meta' as const }
    for (const reference of [null, [], {}, { ...ref, presetScope: 'invalid' }, { ...ref, presetId: '../escape' }]) {
      expect(() => runtime.sessions.create({ workspaceId: workspace.id, title: 'bad', presetReference: reference as any })).toThrow()
    }
    expect(() => runtime.sessions.create({ workspaceId: workspace.id, title: 'bad', presetId: '../escape' })).toThrow()
    const meta = runtime.sessions.create({ workspaceId: workspace.id, title: 'latest', runtime: 'pi', presetReference: ref })
    expect(meta.presetId).toBe('standard')
    expect(meta.presetReference?.presetVersion).toBeUndefined()
    expect(await runtime.coordinator.run(runtime.createQuery(meta, 'offline fixture')).promise).toEqual({ status: 'completed' })
    expect(runtime.sessions.getMeta(meta.id)?.presetReference?.presetVersion).toBeUndefined()
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})
