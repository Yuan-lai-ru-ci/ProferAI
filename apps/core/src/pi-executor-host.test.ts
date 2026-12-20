/**
 * Pi 执行器宿主生命周期测试：用协议夹具子进程验证流式消息、权限/工具 RPC、
 * 崩溃隔离、stop 与不支持时的进程内回退。真实 Pi SDK 端到端需模型环境，另行验收。
 */
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProviderAdapter, AgentErrorHelpers, SDKMessage } from '@profer/shared'
import type { PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { PiExecutorAdapter } from './pi-executor-host'

const FIXTURE = `// Pi 执行器协议夹具子进程（测试专用）。
let buffer = ''
const pending = new Map()
let seq = 0
process.stdin.on('data', chunk => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\\0')) >= 0) {
    const frame = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    handle(JSON.parse(frame))
  }
})
const send = message => process.stdout.write(JSON.stringify(message) + '\\0')
const request = (method, params) => new Promise(resolve => {
  const id = 'q' + (++seq)
  pending.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})
function text(value) { return { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) } }
function handle(message) {
  if (message.result) { const done = pending.get(message.id); if (done) { pending.delete(message.id); done(message.result) } return }
  if (message.method === 'executor.tool_update') return
  if (message.method === 'executor.permission_mode') {
    send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', mode: message.params.mode } } })
    send({ jsonrpc: '2.0', method: 'executor.done', params: {} })
    return
  }
  if (message.method === 'executor.stop') { send({ jsonrpc: '2.0', method: 'executor.done', params: { reason: 'stopped' } }); setTimeout(() => process.exit(0), 10); return }
  if (message.method !== 'executor.init') return
  send({ jsonrpc: '2.0', method: 'executor.hello', params: { protocolVersion: 1 } })
  const mode = message.params.query.fixtureMode
  const finish = () => send({ jsonrpc: '2.0', method: 'executor.done', params: {} })
  if (mode === 'messages') {
    send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', id: 'm1' } } })
    send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', id: 'm2' } } })
    finish()
    return
  }
  if (mode === 'permission') {
    request('executor.permission', { toolName: 'Bash', input: { command: 'ls' }, options: { toolUseID: 't1' } })
      .then(result => { send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', permission: result } } }); finish() })
    return
  }
  if (mode === 'tool') {
    request('executor.tool', { toolCallId: 'c1', name: 'echo', input: { hello: 'world' } })
      .then(result => { send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', tool: result } } }); finish() })
    return
  }
  if (mode === 'chips') {
    for (const name of message.params.bridges.events) {
      send({ jsonrpc: '2.0', method: 'executor.event', params: { name, args: ['tool', { path: '/report', source: name === 'onFileWrite' ? 'write' : 'bash' }] } })
    }
    send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'result', proferFileChanges: [{ path: '/background', source: 'bash' }] } } })
    finish()
    return
  }
  if (mode === 'event') {
    send({ jsonrpc: '2.0', method: 'executor.event', params: { name: 'onSessionId', args: ['sdk-1', '/tmp/session.jsonl'] } })
    send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', id: 'after-event' } } })
    finish()
    return
  }
  if (mode === 'wrapup') {
    // 宿主把 takeTodoWrapUp 归为 request hook（bridges.requests），子进程经 executor.hook 取回它的返回值。
    if (!(message.params.bridges.requests || []).includes('takeTodoWrapUp')) {
      send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', wrapUp: 'MISSING_REQUEST_HOOK' } } })
      finish()
      return
    }
    if ((message.params.bridges.events || []).includes('takeTodoWrapUp')) {
      send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', wrapUp: 'WRONGLY_EVENT' } } })
      finish()
      return
    }
    request('executor.hook', { hook: 'takeTodoWrapUp', payload: [] })
      .then(result => { send({ jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'fixture', wrapUp: result } } }); finish() })
    return
  }
  if (mode === 'crash') { setTimeout(() => process.exit(3), 20); return }
  if (mode === 'hang' || mode === 'mode-update') return
  finish()
}
`

const fixtureDir = mkdtempSync(join(tmpdir(), 'pi-executor-fixture-'))
const fixturePath = join(fixtureDir, 'executor-fixture.mjs')
writeFileSync(fixturePath, FIXTURE)
afterAll(() => { rmSync(fixtureDir, { recursive: true, force: true }) })

function stubFallback(marker: string): AgentProviderAdapter & { fallbackQueries: number } {
  const adapter = {
    fallbackQueries: 0,
    async *query(): AsyncIterable<SDKMessage> { adapter.fallbackQueries += 1; yield { type: 'fixture', fallback: marker } as unknown as SDKMessage },
    abort() {},
    dispose() {},
    errorHelpers: {} as unknown as AgentErrorHelpers,
  }
  return adapter
}

function createAdapter(fallback: AgentProviderAdapter, overrides: { permissionModePollMs?: number } = {}): PiExecutorAdapter {
  return new PiExecutorAdapter({ fallback, launch: { command: process.execPath, args: [fixturePath] }, initTimeoutMs: 15_000, ...overrides })
}

function input(mode: string, extra: Record<string, unknown> = {}): PiAgentQueryOptions {
  return { sessionId: `session-${mode}-${Math.random().toString(36).slice(2)}`, prompt: 'fixture', fixtureMode: mode, ...extra } as unknown as PiAgentQueryOptions
}

async function collect(stream: AsyncIterable<SDKMessage>): Promise<SDKMessage[]> {
  const messages: SDKMessage[] = []
  for await (const message of stream) messages.push(message)
  return messages
}

test('流式消息按序返回并在 done 后结束', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const messages = await collect(adapter.query(input('messages')))
  expect(messages.map(message => (message as { id?: string }).id)).toEqual(['m1', 'm2'])
  adapter.dispose()
})

test('权限请求回宿主 canUseTool 执行并返回结果', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const canUseTool = async (toolName: string, toolInput: Record<string, unknown>) =>
    ({ behavior: 'allow' as const, updatedInput: { ...toolInput, extra: toolName } })
  const messages = await collect(adapter.query(input('permission', { canUseTool, permissionMode: 'auto' })))
  const result = (messages[0] as { permission?: { ok?: boolean; value?: { behavior?: string; updatedInput?: Record<string, unknown> } } }).permission
  expect(result?.ok).toBe(true)
  expect(result?.value?.behavior).toBe('allow')
  expect(result?.value?.updatedInput?.extra).toBe('Bash')
  adapter.dispose()
})

test('自定义工具经 RPC 回宿主执行并透传结果', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const echo: ToolDefinition = {
    name: 'echo', label: 'Echo', description: 'fixture echo', parameters: { type: 'object' },
    execute: async (_toolCallId: string, params: unknown) => ({
      content: [{ type: 'text' as const, text: `echo:${JSON.stringify(params)}` }], details: {},
    }),
  } as unknown as ToolDefinition
  const messages = await collect(adapter.query(input('tool', { customTools: [echo] })))
  const result = (messages[0] as { tool?: { ok?: boolean; value?: { content?: Array<{ text?: string }> } } }).tool
  expect(result?.ok).toBe(true)
  expect(result?.value?.content?.[0]?.text).toBe('echo:{"hello":"world"}')
  adapter.dispose()
})

test('回调事件转发到宿主对应回调', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const seen: Array<[string, string | undefined]> = []
  const messages = await collect(adapter.query(input('event', {
    onSessionId: (sdkSessionId: string, sessionFile?: string) => { seen.push([sdkSessionId, sessionFile]) },
  })))
  expect(seen).toEqual([['sdk-1', '/tmp/session.jsonl']])
  expect((messages[0] as { id?: string }).id).toBe('after-event')
  adapter.dispose()
})

test('执行器崩溃只让本次查询失败，下一次查询正常', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  await expect(collect(adapter.query(input('crash')))).rejects.toThrow('Pi 执行器退出')
  const messages = await collect(adapter.query(input('messages')))
  expect(messages).toHaveLength(2)
  adapter.dispose()
})

test('stop 终止挂起的执行器并结束查询流', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const sessionInput = input('hang')
  const iterator = adapter.query(sessionInput)[Symbol.asyncIterator]()
  const first = iterator.next() // 等 hello 之后的第一个消息；hang 模式没有消息，靠 stop 结束
  await new Promise(resolve => setTimeout(resolve, 400))
  adapter.abort(sessionInput.sessionId)
  const settled = await Promise.race([
    first.then(() => 'ended', () => 'ended'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 3_000)),
  ])
  expect(settled).toBe('ended')
  adapter.dispose()
})

test('运行中权限模式变更推送给执行器', async () => {
  const adapter = createAdapter(stubFallback('unused'), { permissionModePollMs: 30 })
  let mode = 'bypassPermissions'
  const consuming = (async (): Promise<SDKMessage[]> => {
    const messages: SDKMessage[] = []
    for await (const message of adapter.query(input('mode-update', { permissionMode: 'bypassPermissions', getPermissionMode: () => mode }))) messages.push(message)
    return messages
  })()
  await new Promise(resolve => setTimeout(resolve, 300))
  mode = 'plan'
  const messages = await consuming
  expect(messages.some(message => (message as { mode?: string }).mode === 'plan')).toBe(true)
  adapter.dispose()
})

test('不可桥接的工具（prepareArguments）回退进程内 adapter', async () => {
  const fallback = stubFallback('used-fallback')
  const adapter = createAdapter(fallback)
  const tool = {
    name: 'legacy', label: 'Legacy', description: 'legacy', parameters: { type: 'object' },
    prepareArguments: (args: unknown) => args,
    execute: async () => ({ content: [], details: {} }),
  } as unknown as ToolDefinition
  const messages = await collect(adapter.query(input('messages', { customTools: [tool] })))
  expect((messages[0] as { fallback?: string }).fallback).toBe('used-fallback')
  expect(fallback.fallbackQueries).toBe(1)
  adapter.dispose()
})

test('执行器模式不继承进程内的后台唤醒能力', () => {
  const fallback = {
    ...stubFallback('unused'),
    getCapabilities: () => ({
      supportsTaskOutput: true, supportsTaskStop: true, supportsRewind: true, supportsInterrupt: true,
      supportsQueuedMessage: true, supportsBackgroundWakeup: true, supportsNativeMcp: false, runtimeSupportsSubagents: true,
    }),
  } as unknown as AgentProviderAdapter
  const adapter = createAdapter(fallback)
  expect(adapter.getCapabilities()).toMatchObject({
    supportsBackgroundWakeup: false, supportsQueuedMessage: false,
    supportsTaskOutput: false, supportsTaskStop: false,
  })
  adapter.dispose()
})

test('stop 会取消正在执行的宿主工具信号', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  let toolSignal: AbortSignal | undefined
  const echo: ToolDefinition = {
    name: 'echo', label: 'Echo', description: 'blocking echo', parameters: { type: 'object' },
    execute: async (_toolCallId: string, _params: unknown, signal?: AbortSignal) => {
      toolSignal = signal
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { resolve(); return }
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new Error('aborted-by-stop')
    },
  } as unknown as ToolDefinition
  const sessionInput = input('tool', { customTools: [echo] })
  const consuming = collect(adapter.query(sessionInput)).catch(() => [])
  await new Promise(resolve => setTimeout(resolve, 300))
  adapter.abort(sessionInput.sessionId)
  await consuming
  expect(toolSignal?.aborted).toBe(true)
  adapter.dispose()
})
test('执行器写入和观察回调先于消息，后台结果保留顶层改动', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  const seen: string[] = []
  const record = (id: string, fact: { source: string }) => { seen.push(`${id}:${fact.source}`) }
  try {
    for await (const message of adapter.query(input('chips', { onFileWrite: record, onFileChangeObserved: record }))) {
      seen.push(message.type)
      expect(message).toMatchObject({ proferFileChanges: [{ path: '/background', source: 'bash' }] })
    }
    expect(seen).toEqual(['tool:write', 'tool:bash', 'result'])
  } finally { adapter.dispose() }
})

test('takeTodoWrapUp 作为 request hook 回宿主取值（非 fire-and-forget 事件）', async () => {
  const adapter = createAdapter(stubFallback('unused'))
  let calls = 0
  const takeTodoWrapUp = async () => { calls += 1; return '建议收尾' }
  const messages = await collect(adapter.query(input('wrapup', { takeTodoWrapUp })))
  expect((messages[0] as { wrapUp?: unknown }).wrapUp).toEqual({ ok: true, value: '建议收尾' })
  expect(calls).toBe(1)
  adapter.dispose()
})
