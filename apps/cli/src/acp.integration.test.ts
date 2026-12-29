import { expect, test } from 'bun:test'
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionUpdate, type RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { version } from '../package.json'

const { session, initialize } = methods.agent
const model = 'deepseek-flash'
const cli = process.env.PROFER_ACP_TEST_BINARY ? [resolve(process.env.PROFER_ACP_TEST_BINARY)] : [process.execPath, '--no-env-file', join(import.meta.dir, 'index.ts')]

// 只有模型响应为本机 SSE 夹具。协议、子进程、工具、目录和会话均走实际实现。
test('官方 ACP v1 客户端 → Profer stdio：目录、审批、续聊、跨会话记忆、等待授权时取消和 EOF', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profer-acp-'))
  const config = join(home, 'config'), cwd = join(home, 'project'), file = join(cwd, 'marker.txt')
  mkdirSync(cwd)
  const marker = crypto.randomUUID(), preference = `acp-theme-${crypto.randomUUID()}`
  writeFileSync(file, marker)
  interface ModelRequest { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }
  const calls: ModelRequest[] = []
  const steps = [
    ['read', { path: 'marker.txt' }], ['write', { path: 'marker.txt', content: 'wrong' }], 'first answer', 'second answer',
    ['mcp__global-memory__append_global_memory', { category: 'preferences', entry: preference }], 'saved',
    ['mcp__global-memory__search_global_memory', { query: 'acp-theme' }], 'found',
    ['write', { path: 'approved.txt', content: 'approved' }], 'created',
    ['write', { path: 'marker.txt', content: 'cancelled' }],
    ['write', { path: 'marker.txt', content: 'disconnected' }],
  ] as const
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (!req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 })
    const i = calls.length
    calls.push(await req.json() as ModelRequest)
    const step = steps[i]
    if (!step) return new Response(null, { status: 400 })
    const text = typeof step === 'string'
    const frames = text ? [{ role: 'assistant', content: step.slice(0, 2) }, { content: step.slice(2) }]
      : [{ role: 'assistant', tool_calls: [{ index: 0, id: `call${i}`, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }]
    const data = [...frames, {}].map((delta, n) => 'data: ' + JSON.stringify({ id: `m${i}`, object: 'chat.completion.chunk', model, created: 1,
      choices: [{ index: 0, delta, finish_reason: n === frames.length ? text ? 'stop' : 'tool_calls' : null }] }) + '\n\n').join('')
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  const fixture = { provider: 'deepseek', baseUrl: server.url.origin, apiKey: 'fixture-only' }
  const channels = [
    { ...fixture, id: 'old', models: [{ id: 'deepseek-chat', name: 'Chat', enabled: true }] },
    { ...fixture, id: 'fixture', models: [{ id: model, name: model, enabled: true }] },
  ]
  mkdirSync(config)
  const prefs = join(config, 'tui-prefs.json')
  const selection = { channelId: 'fixture', modelId: model }
  writeFileSync(prefs, JSON.stringify({ selection }))
  const stored = (id: string) => JSON.parse(readFileSync(join(config, 'agent-sessions.json'), 'utf8')).sessions.find((s: { id: string }) => s.id === id)
  const proc = Bun.spawn([...cli, 'acp', '--config-dir', config], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', PROFER_CORE_CHANNELS_JSON: JSON.stringify(channels) }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  const err = proc.stderr.text(), timer = setTimeout(() => proc.kill('SIGKILL'), 18000)
  const updates: SessionUpdate[] = [], requests: RequestPermissionRequest[] = []
  const waiting = Promise.withResolvers<void>()
  const disconnect = Promise.withResolvers<void>()
  const editor = client({ name: 'editor' })
    .onNotification(methods.client.session.update, ({ params }) => { updates.push(params.update) })
    .onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
      requests.push(params)
      if (requests.length >= 5) {
        if (requests.length === 5) waiting.resolve()
        else disconnect.resolve()
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
        return { outcome: { outcome: 'cancelled' } }
      }
      const optionId = params.options.find(o => o.kind === (requests.length === 2 ? 'reject_once' : 'allow_once'))!.optionId
      return { outcome: { outcome: 'selected', optionId } }
    })
  const connection = editor.connect(ndJsonStream(new WritableStream<Uint8Array>({ async write(bytes) { proc.stdin.write(bytes); await proc.stdin.flush() } }), proc.stdout))
  const agent = connection.agent
  const ask = (sessionId: string, text: string) => agent.request(session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
  try {
    const hello = await agent.request(initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(hello.agentInfo).toMatchObject({ name: 'profer', title: 'Profer', version })
    expect(hello.agentCapabilities?.sessionCapabilities?.close).toEqual({})
    expect(hello.agentCapabilities?.loadSession).toBe(true)
    expect(hello.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
    await expect(agent.request(session.new, { cwd: '.', mcpServers: [] })).rejects.toMatchObject({ code: -32602 })
    await expect(ask('foreign', 'no')).rejects.toMatchObject({ code: -32002 })
    await expect(agent.request(session.new, { cwd, mcpServers: [{ name: 'untrusted', command: 'not-run', args: [], env: [] }] })).rejects.toMatchObject({ code: -32602 })
    const { sessionId } = await agent.request(session.new, { cwd, mcpServers: [] })
    expect(stored(sessionId)).toMatchObject(selection)
    // 同一连接下偏好变更只影响新会话；失效模型不能强绑其渠道。
    writeFileSync(prefs, JSON.stringify({ selection: { ...selection, modelId: 'removed' } }))
    const fallback = await agent.request(session.new, { cwd, mcpServers: [] })
    expect(stored(fallback.sessionId)).toMatchObject({ channelId: 'old', modelId: 'deepseek-chat' })
    await agent.request(session.close, fallback)
    writeFileSync(prefs, JSON.stringify({ selection }))
    expect((await agent.request(session.prompt, { sessionId, prompt: [{ type: 'text', text: 'read this' }, { type: 'resource_link', uri: 'file:///marker.txt', name: 'marker' }] })).stopReason).toBe('end_turn')
    expect(calls[0]!.tools.some(t => /AskUserQuestion|browser|computer/i.test(t.function.name))).toBe(false)
    expect(JSON.stringify(calls[0]?.messages)).toContain('file:///marker.txt')
    expect(JSON.stringify(calls[1]?.messages.at(-1))).toContain(marker)
    expect(requests.map(r => r.toolCall.toolCallId)).toEqual(['call0', 'call1'])
    expect(updates.filter(u => u.sessionUpdate === 'tool_call').map(u => u.toolCallId)).toEqual(['call0', 'call1'])
    expect(updates.filter(u => u.sessionUpdate === 'tool_call_update').map(u => u.status)).toEqual(['completed', 'failed'])
    expect(updates.flatMap(u => u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' ? [u.content.text] : []).join('')).toBe('first answer')
    expect((await ask(sessionId, 'again')).stopReason).toBe('end_turn')
    expect(JSON.stringify(calls[3]?.messages)).toContain('first answer')
    await ask(sessionId, 'save preference')
    expect(requests).toHaveLength(3)
    const other = await agent.request(session.new, { cwd, mcpServers: [] })
    expect(other.sessionId).not.toBe(sessionId)
    await ask(other.sessionId, 'find preference')
    expect(JSON.stringify(calls[6]?.messages)).not.toContain(preference)
    const result = calls[7]?.messages.at(-1)
    expect(result?.role).toBe('tool')
    expect(JSON.stringify(result)).toContain('preferences.md')
    expect(JSON.stringify(result)).toContain(preference)
    expect((await ask(other.sessionId, 'create file')).stopReason).toBe('end_turn')
    expect(readFileSync(join(cwd, 'approved.txt'), 'utf8')).toBe('approved')
    const pending = ask(other.sessionId, 'cancel this')
    await Promise.race([waiting.promise, pending.then(() => { throw Error('未收到审批') })])
    await expect(ask(other.sessionId, 'busy')).rejects.toThrow()
    await agent.notify(session.cancel, { sessionId: other.sessionId })
    expect((await pending).stopReason).toBe('cancelled')
    await agent.request(session.close, { sessionId })
    await expect(ask(sessionId, 'closed')).rejects.toMatchObject({ code: -32002 })
    const catalog = JSON.parse(readFileSync(join(config, 'agent-workspaces.json'), 'utf8'))
    expect(catalog.workspaces).toHaveLength(1)
    const interrupted = ask(other.sessionId, 'disconnect').catch(() => null)
    await Promise.race([disconnect.promise, interrupted.then(() => { throw Error('断开前未收到审批') })])
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
    await interrupted
    expect(calls).toHaveLength(12)
    expect(readFileSync(file, 'utf8')).toBe(marker)
    expect(existsSync(join(cwd, '.profer'))).toBe(false)
    expect(existsSync(join(config, '.core-execution-lock'))).toBe(false)
  } catch (error) {
    if (proc.exitCode === null) proc.kill()
    console.error((await err).slice(-900), '模型请求', calls.length)
    throw error
  } finally {
    clearTimeout(timer)
    connection.close()
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}, 22000)
