import { expect, test } from 'bun:test'
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type McpServer } from '@agentclientprotocol/sdk'
import { writeChannelStore } from '@profer/session-store/channel-store'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const { session, initialize } = methods.agent
const model = 'deepseek-flash'
const binary = process.env.PROFER_ACP_TEST_BINARY
const cli = binary ? [resolve(binary)] : [process.execPath, '--no-env-file', join(import.meta.dir, 'index.ts')]

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'profer-acp-new-')))
  const config = join(home, 'config'), cwd = join(home, 'project'), extra = join(home, 'extra')
  mkdirSync(cwd)
  mkdirSync(extra)
  const index = join(config, 'agent-sessions.json')
  const stored = () => existsSync(index) ? JSON.parse(readFileSync(index, 'utf8')).sessions : []
  const proc = Bun.spawn([...cli, 'acp', '--config-dir', config], { cwd: home,
    env: { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  const stderr = proc.stderr.text()
  const timer = setTimeout(() => proc.kill('SIGKILL'), 15000)
  async function send(bytes: Uint8Array | string) { proc.stdin.write(bytes); await proc.stdin.flush() }
  async function finish() {
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
    return await stderr
  }
  async function dispose() {
    clearTimeout(timer)
    if (proc.exitCode === null) proc.kill()
    await proc.exited
    rmSync(home, { recursive: true, force: true })
  }
  return { home, config, cwd, extra, stored, proc, send, finish, dispose }
}

function channel(baseUrl: string) {
  return { id: 'fixture', name: 'Fixture', provider: 'deepseek', baseUrl, apiKey: 'fixture-only',
    models: [{ id: model, name: model, enabled: true }] }
}

// 与原 12 次模型请求的顺序夹具隔离。同一连接先跑空资源，后续各组都和它对照。
test('ACP session/new：可选资源不阻断首轮，也不扩大工具和目录范围', async () => {
  const { home, config, cwd, extra, stored, proc, send, finish, dispose } = fixture()
  const marker = join(home, 'mcp-started')
  const args = ['--no-env-file', '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`]
  let http = 0, sse = 0
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (req.url.endsWith('/sse')) sse++
    else http++
    return new Response(null, { status: 204 })
  } })
  const calls: string[][] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (!req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 })
    const body = await req.json() as { tools: { function: { name: string } }[] }
    calls.push(body.tools.map(t => t.function.name).sort())
    const frames = [{ role: 'assistant', content: 'rea' }, { content: 'dy' }, {}]
    const data = frames.map((delta, i) => 'data: ' + JSON.stringify({ id: 'answer', object: 'chat.completion.chunk', model, created: 1,
      choices: [{ index: 0, delta, finish_reason: i === 2 ? 'stop' : null }] }) + '\n\n').join('')
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  const updates: string[] = []
  const connection = client({ name: 'editor' })
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') updates.push(update.content.text)
    })
    .connect(ndJsonStream(new WritableStream<Uint8Array>({ write: send }), proc.stdout))
  const agent = connection.agent
  const secret = crypto.randomUUID()
  const headers = [{ name: 'X-Fixture', value: secret }]
  const stdio: McpServer = { name: 'local-probe', command: process.execPath, args, env: [{ name: 'FIXTURE', value: secret }] }
  const web: McpServer = { type: 'http', name: 'http-probe', url: probe.url.origin + '/http', headers }
  const stream: McpServer = { type: 'sse', name: 'sse-probe', url: probe.url.origin + '/sse', headers }
  const cases = [
    { mcpServers: [] }, { mcpServers: [stdio] }, { mcpServers: [web] }, { mcpServers: [stream] },
    { mcpServers: [], additionalDirectories: [extra] },
    { mcpServers: [stdio, web, stream], additionalDirectories: [extra] },
  ]
  function checkResources(sessionId: string) {
    expect([existsSync(marker), http, sse]).toEqual([false, 0, 0])
    const meta = stored().find((row: { id: string }) => row.id === sessionId)
    expect(meta.attachedDirectories ?? []).toEqual([])
    const catalog = JSON.parse(readFileSync(join(config, 'agent-workspaces.json'), 'utf8'))
    expect(catalog.workspaces).toMatchObject([{ id: meta.workspaceId, rootPath: cwd }])
    for (const value of [secret, extra, marker, probe.url.origin]) expect(JSON.stringify([meta, catalog])).not.toContain(value)
    for (const dir of [cwd, extra]) expect(existsSync(join(dir, '.profer'))).toBe(false)
  }
  try {
    writeChannelStore(config, [channel(server.url.origin)])
    const original = readFileSync(join(config, 'channels.enc.json'))
    expect(await Bun.spawn([process.execPath, ...args], { cwd: home }).exited).toBe(0)
    expect(readFileSync(marker, 'utf8')).toBe('started')
    unlinkSync(marker)
    await Promise.all([fetch(web.url), fetch(stream.url)])
    expect([http, sse]).toEqual([1, 1])
    http = sse = 0
    const hello = await agent.request(initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(hello.agentCapabilities?.sessionCapabilities?.close).toEqual({})
    expect(hello.agentCapabilities?.sessionCapabilities?.additionalDirectories).toEqual({})
    expect(hello.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: true })
    for (const [i, resources] of cases.entries()) {
      const { sessionId } = await agent.request(session.new, { cwd, ...resources })
      expect(sessionId).toBeTruthy()
      checkResources(sessionId)
      updates.length = 0
      const answer = await agent.request(session.prompt, { sessionId, prompt: [{ type: 'text', text: '只回复 ready' }] })
      expect(answer.stopReason).toBe('end_turn')
      expect(updates.join('')).toBe('ready')
      expect(calls).toHaveLength(i + 1)
      expect(calls[i]).toContain('read')
      expect(calls[i]).toEqual(calls[0])
      checkResources(sessionId)
      await agent.request(session.close, { sessionId })
      checkResources(sessionId)
    }
    const stderr = await finish()
    expect([existsSync(marker), http, sse]).toEqual([false, 0, 0])
    expect(readFileSync(join(config, 'channels.enc.json'))).toEqual(original)
    expect(stderr.split('\n').filter(line => line.includes('[ACP]'))).toEqual([
      ...Array(3).fill('[ACP] 客户端资源待本轮授权：MCP 服务。'), '[ACP] 客户端资源待本轮授权：额外目录。', '[ACP] 客户端资源待本轮授权：MCP 服务、额外目录。',
    ])
    for (const value of [secret, marker, extra, process.execPath, probe.url.origin]) expect(stderr).not.toContain(value)
  } finally {
    connection.close()
    probe.stop(true)
    server.stop(true)
    await dispose()
  }
}, 20000)

// 直接发送原始帧，避免客户端在发出请求之前拦截结构错误的资源。
test('ACP session/new：拒绝无效参数，修复存储和渠道后可在同一连接重试', async () => {
  const { config, cwd, stored, proc, send, finish, dispose } = fixture()
  const output = proc.stdout.pipeThrough(new TextDecoderStream()).getReader()
  let id = 0, buffer = ''
  async function request(method: string, params: unknown) {
    await send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    while (!buffer.includes('\n')) {
      const chunk = await output.read()
      if (chunk.done) throw new Error('ACP 在响应前退出')
      buffer += chunk.value
    }
    const end = buffer.indexOf('\n')
    const response = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    expect(response).toMatchObject({ jsonrpc: '2.0', id })
    return response
  }
  const create = (overrides: object = {}) => request(session.new, { cwd, mcpServers: [], ...overrides })
  try {
    await request(initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const file = join(cwd, 'not-a-folder')
    writeFileSync(file, 'fixture')
    for (const invalid of [
      { cwd: '.' }, { cwd: join(cwd, 'missing') }, { additionalDirectories: ['relative'] },
      { additionalDirectories: [file] }, { additionalDirectories: [join(cwd, 'missing')] },
      { mcpServers: [{ name: 'missing-command', args: [], env: [] }] },
      { mcpServers: [{ name: 'untrusted', command: 'not-run', args: [], env: [] }] },
      { mcpServers: [{ name: 'bad-address', type: 'sse', url: 'relative', headers: [] }] },
      { mcpServers: [{ name: 'missing-url', type: 'http', headers: [] }] },
      { systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'unsupported' }] } },
      { configOptions: [{ configId: 'model', value: 'unsupported' }] },
    ]) expect((await create(invalid)).error?.code).toBe(-32602)
    writeFileSync(config, '此处应为目录')
    expect((await create()).error?.code).toBe(-32603)
    unlinkSync(config)
    expect((await create()).error?.code).toBe(-32603)
    expect(stored()).toHaveLength(0)
    writeChannelStore(config, [channel('http://127.0.0.1:1')])
    const { sessionId } = (await create({ configOptions: [] })).result
    expect(stored()).toMatchObject([{ id: sessionId }])
    await request(session.close, { sessionId })
    expect((await request(session.close, { sessionId })).error.code).toBe(-32002)
    expect(await finish()).not.toContain('[ACP]')
  } finally { await dispose() }
}, 20000)
