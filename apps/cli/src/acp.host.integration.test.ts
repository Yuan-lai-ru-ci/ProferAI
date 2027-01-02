import { expect, test } from 'bun:test'
import { client, methods, ndJsonStream, type ContentBlock, type McpServer, type SessionUpdate, type PromptResponse } from '@agentclientprotocol/sdk'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeChannelStore } from '@profer/session-store/channel-store'

const { session, initialize } = methods.agent
const executable = process.env.PROFER_ACP_TEST_BINARY
const cli = executable ? [resolve(executable)] : [process.execPath, '--no-env-file', join(import.meta.dir, 'index.ts')]
const model = 'gpt-4o'
const text = (value: string): ContentBlock => ({ type: 'text', text: value })
const ask = (sessionId: string, value: string) => ({ sessionId, prompt: [text(value)] })

function fixture(onRequest?: () => Promise<void>, reportContext = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acp-host-')))
  const cwd = join(home, 'project'), config = join(home, 'config')
  mkdirSync(cwd)
  const actions: { name: string; args: Record<string, string> }[] = []
  function endpoint() {
    const requests: { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }[] = []
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      if (!req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 })
      const body = await req.json() as typeof requests[number]
      requests.push(body)
      await onRequest?.()
      const last = body.messages.at(-1)
      const tool = body.tools.find(t => t.function.name === 'mcp__probe__echo')
      const queued = last?.role === 'user' || last?.role === 'tool' ? actions.shift() : undefined
      const call = queued ?? (last?.role === 'user' && tool && JSON.stringify(last.content).includes('CALL')
        ? { name: tool.function.name, args: {} } : undefined)
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-' + requests.length, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: 'ok' }
      const data = [delta, {}].map((d, i) => `data: ${JSON.stringify({ id: 'm' + requests.length, model, object: 'chat.completion.chunk', created: 1,
        ...(i && reportContext && { usage: { prompt_tokens: 4096 + requests.length, prompt_tokens_details: { cached_tokens: 256 }, completion_tokens: 7, total_tokens: 4103 + requests.length } }),
        choices: [{ index: 0, delta: d, finish_reason: i ? call ? 'tool_calls' : 'stop' : null }] })}\n\n`).join('')
      return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    } })
    return { server, requests }
  }
  const a = endpoint(), b = endpoint()
  const channels = [a, b].map(({ server }, i) => ({ id: 'channel-' + i, name: '渠道' + i, provider: 'custom', baseUrl: server.url.origin,
    apiKey: 'fake-test-only', models: [{ id: model, name: model, enabled: true }] }))
  writeChannelStore(config, channels)
  async function connect(allow: (title: string) => boolean | Promise<boolean> = () => false) {
    const proc = Bun.spawn([...cli, 'acp', '--config-dir', config], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const err = proc.stderr.text()
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20000)
    const updates: SessionUpdate[] = [], approvals: string[] = []
    const connection = client({ name: 'editor' }).onNotification(methods.client.session.update, ({ params }) => { updates.push(params.update) })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        const title = params.toolCall.title ?? ''
        approvals.push(title)
        const kind = await allow(title) ? 'allow_once' : 'reject_once'
        return { outcome: { outcome: 'selected', optionId: params.options.find(o => o.kind === kind)!.optionId } }
      }).connect(ndJsonStream(new WritableStream<Uint8Array>({ async write(bytes) { proc.stdin.write(bytes); await proc.stdin.flush() } }), proc.stdout))
    const agent = connection.agent
    const hello = await agent.request(initialize, { protocolVersion: 1, clientCapabilities: {} })
    expect(hello.agentCapabilities?.sessionCapabilities?.additionalDirectories).toEqual({})
    return { agent, meta: hello._meta, capabilities: hello.agentCapabilities, updates, approvals, async close() {
      proc.stdin.end()
      const code = await proc.exited
      clearTimeout(timer)
      connection.close()
      const diagnostics = await err
      if (code !== 0) console.error('ACP child stderr:', diagnostics)
      expect(code).toBe(0)
      return diagnostics
    } }
  }
  function dispose() { a.server.stop(true); b.server.stop(true); rmSync(home, { recursive: true, force: true }) }
  return { home, cwd, config, channels, connect, dispose, actions, a: a.requests, b: b.requests }
}

const service = `import { appendFileSync } from 'node:fs'
for await (const line of console) {
  const { id, method } = JSON.parse(line)
  if (id == null) continue
  if (method === 'tools/call') appendFileSync(process.env.LOG, '1')
  const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] }
    : { content: [{ type: 'text', text: process.env.VALUE }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}`

function local(log: string, value: string): McpServer {
  return { name: 'probe', command: process.execPath, args: ['--no-env-file', '-e', service], env: [{ name: 'LOG', value: log }, { name: 'VALUE', value }] }
}

test('ACP 多目录：逐项审批、主目录不变、工具仍审批；拒绝和恢复时不继承', async () => {
  const f = fixture(), a = join(f.home, 'allowed A'), b = join(f.home, 'denied-B')
  const mainValue = crypto.randomUUID(), aValue = crypto.randomUUID(), bValue = crypto.randomUUID()
  mkdirSync(a)
  mkdirSync(b)
  writeFileSync(join(f.cwd, 'same.txt'), mainValue)
  writeFileSync(join(a, 'same.txt'), aValue)
  writeFileSync(join(b, 'same.txt'), bValue)
  symlinkSync(b, join(a, 'outside'), 'dir')
  symlinkSync(a, join(f.home, 'alias'), 'dir')
  let approveA = true, allowWrite = true
  const prefix = '本轮访问额外目录 · '
  const host = await f.connect(title => {
    if (title.startsWith(prefix)) return approveA && title === prefix + a
    if (title.startsWith('Write:')) return allowWrite
    return !title.startsWith('Bash:')
  })
  const { agent, approvals, updates } = host
  const setup = { cwd: f.cwd, mcpServers: [] }
  const call = async (id: string, name: string, args: Record<string, string>, ok: boolean) => {
    f.actions.push({ name, args })
    const start = updates.length
    expect(await agent.request(session.prompt, ask(id, '请使用工具'))).toMatchObject({ stopReason: 'end_turn' })
    const result = updates.slice(start).filter(u => u.sessionUpdate === 'tool_call_update')
    expect(result.at(-1)?.status).toBe(ok ? 'completed' : 'failed')
    return JSON.stringify(f.a.at(-1)?.messages.at(-1))
  }
  try {
    const { sessionId } = await agent.request(session.new, { ...setup, additionalDirectories: [a, join(f.home, 'alias'), b, f.cwd] })
    expect(approvals).toHaveLength(0)
    const read = (path: string, ok: boolean) => call(sessionId, 'read', { path }, ok)
    expect(await read('same.txt', true)).toContain(mainValue)
    expect(approvals).toEqual([prefix + a, prefix + b, `Read: ${join(f.cwd, 'same.txt')}`])
    expect(JSON.stringify(f.a[0]?.messages.at(-1))).toContain(a)
    expect(JSON.stringify(f.a[0]?.messages)).not.toContain(b)
    expect(await read(join(a, 'same.txt'), true)).toContain(aValue)
    expect(await read(join(b, 'same.txt'), false)).not.toContain(bValue)
    expect(await read(join(a, 'outside', 'same.txt'), false)).not.toContain(bValue)
    const out = join(a, 'new.txt')
    await call(sessionId, 'write', { path: out, content: 'approved' }, true)
    expect(readFileSync(out, 'utf8')).toBe('approved')
    expect(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.locations?.some(l => l.path === out))).toBe(true)
    allowWrite = false
    await call(sessionId, 'write', { path: join(a, 'blocked'), content: 'no' }, false)
    expect(existsSync(join(a, 'blocked'))).toBe(false)
    await call(sessionId, 'write', { path: join(a, 'outside', 'blocked'), content: 'no' }, false)
    expect(existsSync(join(b, 'blocked'))).toBe(false)
    expect(approvals.filter(t => t.startsWith('Write:'))).toHaveLength(2)
    await call(sessionId, 'bash', { command: 'echo ACP' }, false)
    expect(approvals).toContain('Bash: echo ACP')
    const other = await agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
    const previous = approvals.length
    await call(other.sessionId, 'read', { path: join(a, 'same.txt') }, false)
    expect(approvals).toHaveLength(previous)
    approveA = false
    expect(await read(join(a, 'same.txt'), false)).not.toContain(aValue)
    expect(await read('same.txt', true)).toContain(mainValue)
    const index = readFileSync(join(f.config, 'agent-sessions.json'), 'utf8')
    expect(index).not.toContain(a)
    expect(index).not.toContain(b)
    await agent.request(session.close, { sessionId })
    await agent.request(session.load, { ...setup, sessionId, additionalDirectories: [a] })
    const before = approvals.length
    await read(join(a, 'same.txt'), false)
    expect(approvals.slice(before)).toEqual([prefix + a])
    await agent.request(session.close, { sessionId })
    await agent.request(session.resume, { sessionId, cwd: f.cwd })
    await read(join(a, 'same.txt'), false)
    expect(approvals).toHaveLength(before + 1)
  } finally { await host.close(); f.dispose() }
}, 30000)

test('ACP 多目录：取消后迟到批准不生效；重新请求只认本轮批准', async () => {
  const f = fixture(), dir = join(f.home, 'extra')
  mkdirSync(dir)
  const gate = Promise.withResolvers<boolean>(), pending = Promise.withResolvers<void>()
  let count = 0
  const host = await f.connect(() => {
    if (++count === 1) { pending.resolve(); return gate.promise }
    return count === 2
  })
  try {
    const { sessionId } = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [], additionalDirectories: [dir] })
    const start = () => host.agent.request(session.prompt, ask(sessionId, 'hello'))
    const cancelled = start()
    await pending.promise
    await host.agent.notify(session.cancel, { sessionId })
    expect(await cancelled).toMatchObject({ stopReason: 'cancelled' })
    gate.resolve(true)
    expect(f.a).toHaveLength(0)
    await start()
    expect(JSON.stringify(f.a[0]?.messages)).toContain(dir)
    await start()
    expect(JSON.stringify(f.a[1]?.messages)).not.toContain(dir)
    expect(count).toBe(3)
  } finally { gate.resolve(false); await host.close(); f.dispose() }
}, 25000)

test('ACP：同项目同名 MCP 会话隔离，拒绝执行、关闭及三进程恢复不重跑工具', async () => {
  const f = fixture(), log = join(f.home, 'calls'), marker = crypto.randomUUID(), other = crypto.randomUUID()
  let allowCall = true
  const one = await f.connect(title => title.includes('本轮启用') || allowCall)
  let sessionId = ''
  try {
    try {
      const start = (value: string) => one.agent.request(session.new, { cwd: f.cwd, mcpServers: [local(log, value)] })
      const s1 = await start(marker), s2 = await start(other)
      sessionId = s1.sessionId
      expect(one.approvals).toHaveLength(0)
      expect(existsSync(log)).toBe(false)
      expect(await one.agent.request(session.prompt, ask(sessionId, 'CALL'))).toMatchObject({ stopReason: 'end_turn' })
      expect(one.approvals).toHaveLength(2)
      expect(one.approvals[1]).toBe('mcp__probe__echo')
      expect(JSON.stringify(f.a.at(-1)?.messages.at(-1))).toContain(marker)
      await one.agent.request(session.close, { sessionId })
      await one.agent.request(session.prompt, ask(s2.sessionId, 'CALL'))
      expect(JSON.stringify(f.a.at(-1)?.messages)).not.toContain(marker)
      expect(JSON.stringify(f.a.at(-1)?.messages.at(-1))).toContain(other)
      allowCall = false
      await one.agent.request(session.prompt, ask(s2.sessionId, 'CALL'))
      expect(readFileSync(log, 'utf8')).toBe('11')
      expect(JSON.stringify(one.approvals)).not.toContain(marker)
    } finally { await one.close() }
    const two = await f.connect()
    try {
      const request = { sessionId, cwd: f.cwd, mcpServers: [] }
      await expect(two.agent.request(session.load, { ...request, cwd: f.home })).rejects.toMatchObject({ code: -32002 })
      expect(two.updates).toHaveLength(0)
      await two.agent.request(session.load, request)
      expect(two.updates.map(u => u.sessionUpdate)).toEqual(['user_message_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk'])
      await two.agent.request(session.prompt, ask(sessionId, '续聊'))
      expect(JSON.stringify(f.a.at(-1)?.messages)).toContain(marker)
      expect(JSON.stringify(f.a.at(-1)?.tools)).not.toContain('mcp__probe__echo')
    } finally { await two.close() }
    const three = await f.connect()
    try {
      await three.agent.request(session.resume, { sessionId, cwd: f.cwd })
      expect(three.updates).toHaveLength(0)
      await three.agent.request(session.prompt, ask(sessionId, '再继续'))
      expect(JSON.stringify(f.a.at(-1)?.messages)).toContain(marker)
      expect(readFileSync(log, 'utf8')).toBe('11')
    } finally { await three.close() }
  } finally { f.dispose() }
}, 35000)

test('ACP：两个渠道的同名模型，空闲切换后仅影响本会话，重启仍生效', async () => {
  const f = fixture(), one = await f.connect()
  const create = () => one.agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
  let sessionId = ''
  try {
    try {
      const s1 = await create(), s2 = await create()
      sessionId = s1.sessionId
      const list = s1.configOptions![0]!
      if (list.type !== 'select') throw new Error('缺少模型目录')
      const option = list.options[1]!
      if (!('value' in option)) throw new Error('需要独立模型值')
      expect(option.value).not.toBe(list.currentValue)
      expect(JSON.stringify(list)).not.toContain('fake-test-only')
      await one.agent.request(session.prompt, ask(sessionId, 'one'))
      const set = (value: string) => one.agent.request(session.setConfigOption, { sessionId, configId: 'model', value })
      await expect(set('unknown')).rejects.toMatchObject({ code: -32602 })
      writeChannelStore(f.config, f.channels.map((c, i) => ({ ...c, enabled: i === 0 })))
      await expect(set(option.value)).rejects.toMatchObject({ code: -32600 })
      await one.agent.request(session.prompt, ask(sessionId, 'still on the original'))
      expect([f.a.length, f.b.length]).toEqual([2, 0])
      writeChannelStore(f.config, f.channels)
      await one.agent.request(session.prompt, ask(sessionId, 'reload catalog'))
      expect((await set(option.value)).configOptions[0]?.currentValue).toBe(option.value)
      await one.agent.request(session.prompt, ask(sessionId, 'two'))
      await one.agent.request(session.prompt, ask(s2.sessionId, 'three'))
      expect([f.a.length, f.b.length]).toEqual([4, 1])
    } finally { await one.close() }
    const next = await f.connect()
    try {
      await next.agent.request(session.resume, { cwd: f.cwd, sessionId })
      await next.agent.request(session.prompt, ask(sessionId, 'four'))
      expect([f.a.length, f.b.length]).toEqual([4, 2])
    } finally { await next.close() }
  } finally { f.dispose() }
}, 30000)

const red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const blue = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC'
const image = (data: string): ContentBlock => ({ type: 'image', data, mimeType: 'image/png' })

test('ACP：带图片的轮次保留 MCP 和额外目录并检查目录边界', async () => {
  const f = fixture(), extra = join(f.home, 'extra'), marker = crypto.randomUUID(), log = join(f.home, 'mcp-calls')
  mkdirSync(extra)
  writeFileSync(join(extra, 'marker.txt'), marker)
  const host = await f.connect(title => title.includes('本轮启用 MCP') || title.includes('本轮访问额外目录') || title.includes('mcp__probe__echo') || title.startsWith('Read:'))
  try {
    const created = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [local(log, 'from-mcp')], additionalDirectories: [extra] })
    const before = host.updates.length
    const { sessionId } = created
    f.actions.push({ name: 'mcp__probe__echo', args: {} }, { name: 'read', args: { path: join(extra, 'marker.txt') } })
    await host.agent.request(session.prompt, { sessionId, prompt: [text('image-turn'), image(red)] })
    expect(host.approvals.filter(t => t.startsWith('本轮启用 MCP'))).toHaveLength(1)
    expect(host.approvals.filter(t => t.startsWith('本轮访问额外目录'))).toHaveLength(1)
    expect(host.approvals).toContain(`Read: ${join(extra, 'marker.txt')}`)
    expect(readFileSync(log, 'utf8')).toBe('1')
    const body = JSON.stringify(f.a.at(-1)?.messages)
    expect(body).toContain(marker)
    expect(body).toContain(red)
    expect(host.updates.slice(before).filter(u => u.sessionUpdate === 'tool_call_update').map(u => u.status)).toEqual(['completed', 'completed'])
  } finally { await host.close(); f.dispose() }
}, 30000)

test('ACP：握手声明图片输入，未确认视觉能力的模型拒绝图片但仍能接收文字', async () => {
  const f = fixture()
  const id = 'fixture-unknown-vision'
  writeChannelStore(f.config, [{ ...f.channels[0]!, models: [{ id, name: id, enabled: true }] }])
  const host = await f.connect()
  try {
    expect(host.capabilities?.promptCapabilities?.image).toBe(true)
    const { sessionId } = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
    await expect(host.agent.request(session.prompt, { sessionId, prompt: [image(red)] })).rejects.toMatchObject({ code: -32602 })
    expect(f.a).toHaveLength(0)
    expect(await host.agent.request(session.prompt, ask(sessionId, 'text only'))).toMatchObject({ stopReason: 'end_turn' })
    expect(f.a).toHaveLength(1)
  } finally { await host.close(); f.dispose() }
}, 25000)

test('ACP：图文顺序、纯图片、非法图片及原生历史中的图片只恢复一次', async () => {
  const f = fixture(), first = await f.connect()
  let sessionId = ''
  try {
    try {
      expect(first.capabilities?.promptCapabilities?.image).toBe(true)
      sessionId = (await first.agent.request(session.new, { cwd: f.cwd, mcpServers: [] })).sessionId
      const send = (prompt: ContentBlock[]) => first.agent.request(session.prompt, { sessionId, prompt })
      for (const bad of [[image('!')], [image('AAAA')], Array(7).fill(image(red))]) {
        await expect(send(bad)).rejects.toMatchObject({ code: -32602 })
      }
      expect(f.a).toHaveLength(0)
      await send([text('RED_FIRST'), image(red), text('BLUE_SECOND'), image(blue)])
      const body = JSON.stringify(f.a[0]?.messages.at(-1))
      const indexes = ['RED_FIRST', red, 'BLUE_SECOND', blue].map(v => body.indexOf(v))
      expect(indexes.every((v, i) => v >= 0 && (!i || v > indexes[i - 1]!))).toBe(true)
      expect(body).toContain('image/png')
      await send([image(blue)])
      expect(JSON.stringify(f.a.at(-1)?.messages.at(-1))).toContain(blue)
      const meta = JSON.parse(readFileSync(join(f.config, 'agent-sessions.json'), 'utf8')).sessions[0]
      const native = readFileSync(meta.piSessionFile, 'utf8')
      expect(native).not.toContain(red)
      expect(native).toContain('proferImageRef')
    } finally { expect(await first.close()).not.toContain(red) }
    const next = await f.connect()
    try {
      await next.agent.request(session.resume, { sessionId, cwd: f.cwd })
      await next.agent.request(session.prompt, ask(sessionId, 'continue'))
      const restored = JSON.stringify(f.a.at(-1)?.messages)
      expect(restored.split(red)).toHaveLength(2)
      expect(restored.split(blue)).toHaveLength(3)
    } finally { await next.close() }
  } finally { f.dispose() }
}, 30000)

for (const type of ['http', 'sse'] as const) {
  test(`ACP ${type}：授权后连接，工具调用及认证头只送往本会话端点`, async () => {
    const f = fixture(), host = await f.connect(() => true)
    const marker = crypto.randomUUID(), token = crypto.randomUUID()
    const seen: string[] = [], headers: (string | null)[] = []
    let send: ((data: string) => void) | undefined
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      headers.push(req.headers.get('x-acp-test'))
      if (req.method === 'GET' && type === 'sse') {
        const stream = new ReadableStream({ start(controller) {
          send = data => controller.enqueue(new TextEncoder().encode(data))
          send('event: endpoint\ndata: /messages\n\n')
        } })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      if (req.method !== 'POST') return new Response(null, { status: 405 })
      const { method, id } = await req.json() as { method: string; id?: number }
      seen.push(method)
      if (id === undefined) return new Response(null, { status: 202 })
      const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] }
        : { content: [{ type: 'text', text: marker }] }
      const body = { jsonrpc: '2.0', id, result }
      if (type === 'http') return Response.json(body)
      send?.(`event: message\ndata: ${JSON.stringify(body)}\n\n`)
      return new Response(null, { status: 202 })
    } })
    try {
      const serverInput: McpServer = { name: 'probe', type, url: server.url.origin + '/mcp', headers: [{ name: 'X-ACP-Test', value: token }] }
      const { sessionId } = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [serverInput] })
      expect(headers).toHaveLength(0)
      await host.agent.request(session.prompt, ask(sessionId, 'CALL'))
      expect(seen.filter(method => method === 'tools/call')).toHaveLength(1)
      expect(headers.every(value => value === token)).toBe(true)
      expect(JSON.stringify(f.a.at(-1)?.messages.at(-1))).toContain(marker)
      expect(JSON.stringify([host.approvals, host.updates, f.a])).not.toContain(token)
      await host.agent.request(session.close, { sessionId })
    } finally {
      const err = await host.close()
      server.stop(true)
      f.dispose()
      expect(err).not.toContain(token)
    }
  }, 25000)
}

test('ACP：取消连接审批后，迟到的同意不能启动服务；重发拒绝仍能对话', async () => {
  const f = fixture(), gate = Promise.withResolvers<boolean>(), waiting = Promise.withResolvers<void>()
  let first = true
  const host = await f.connect(() => {
    if (!first) return false
    first = false
    waiting.resolve()
    return gate.promise
  })
  const marker = join(f.home, 'started')
  const server: McpServer = { name: 'probe', command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'1')`], env: [] }
  try {
    const { sessionId } = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [server] })
    const task = host.agent.request(session.prompt, ask(sessionId, 'first'))
    await waiting.promise
    await expect(host.agent.request(session.setConfigOption, { sessionId, configId: 'model', value: 'busy' })).rejects.toMatchObject({ code: -32600 })
    await host.agent.notify(session.cancel, { sessionId })
    expect(await task).toMatchObject({ stopReason: 'cancelled' })
    gate.resolve(true)
    expect(await host.agent.request(session.prompt, ask(sessionId, 'next'))).toMatchObject({ stopReason: 'end_turn' })
    expect(existsSync(marker)).toBe(false)
    expect(f.a).toHaveLength(1)
  } finally { gate.resolve(false); await host.close(); f.dispose() }
}, 25000)

test('ACP：保留名、重名和重复凭据字段被拒绝，单个故障服务不阻断其他工具', async () => {
  const f = fixture(), host = await f.connect(() => true)
  const log = join(f.home, 'calls'), marker = crypto.randomUUID(), valid = local(log, marker)
  const start = (mcpServers: McpServer[]) => host.agent.request(session.new, { cwd: f.cwd, mcpServers })
  try {
    for (const name of ['browser', 'global-memory', 'global_memory']) {
      await expect(start([{ ...valid, name }])).rejects.toMatchObject({ code: -32602 })
    }
    await expect(start([{ ...valid, name: 's-a' }, { ...valid, name: 's_a' }])).rejects.toMatchObject({ code: -32602 })
    const pair = { name: 'X-test', value: 'TEST' }
    await expect(start([{ type: 'http', name: 'bad', url: 'http://127.0.0.1:1', headers: [pair, { ...pair, name: 'X-Test' }] }])).rejects.toMatchObject({ code: -32602 })
    await expect(start([{ name: 'bad', command: process.execPath, args: [], env: [pair, pair] }])).rejects.toMatchObject({ code: -32602 })
    expect(host.approvals).toHaveLength(0)
    const { sessionId } = await start([{ name: 'fault', command: join(f.home, 'absent'), args: [], env: [] }, valid])
    await host.agent.request(session.prompt, ask(sessionId, 'CALL'))
    expect(JSON.stringify(f.a.at(-1)?.messages.at(-1))).toContain(marker)
    expect(readFileSync(log, 'utf8')).toBe('1')
  } finally { await host.close(); f.dispose() }
}, 25000)

test('ACP：拒绝不明来源、错误配置根和损坏原生文件，不回放任何历史', async () => {
  const f = fixture(), first = await f.connect()
  const index = join(f.config, 'agent-sessions.json')
  try {
    try {
      const createEmpty = await first.agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
      const sessionId = createEmpty.sessionId
      await first.agent.request(session.close, { sessionId })
      await first.agent.request(session.load, { sessionId, cwd: f.cwd, mcpServers: [] })
      expect(first.updates).toHaveLength(0)
      await first.agent.request(session.prompt, ask(sessionId, 'private'))
    } finally { await first.close() }
    const raw = readFileSync(index, 'utf8')
    for (const invalid of ['origin', 'root', 'native']) {
      const saved = JSON.parse(raw), row = saved.sessions[0]
      if (invalid === 'origin') delete row.acpOrigin
      if (invalid === 'root') row.acpOrigin.configRoot = f.home
      if (invalid === 'native') writeFileSync(row.piSessionFile, 'broken')
      writeFileSync(index, JSON.stringify(saved))
      const next = await f.connect()
      try {
        const sessionId = row.id as string
        await expect(next.agent.request(session.load, { sessionId, cwd: f.cwd, mcpServers: [] })).rejects.toMatchObject({ code: -32002 })
        await expect(next.agent.request(session.prompt, ask(sessionId, 'not bound'))).rejects.toMatchObject({ code: -32002 })
        expect(next.updates).toHaveLength(0)
      } finally { await next.close() }
    }
  } finally { f.dispose() }
}, 25000)

test('ACP 权限模式：切换确实影响写入，计划模式不提供写工具，重启恢复且会话隔离', async () => {
  const f = fixture(), host = await f.connect(), setup = { cwd: f.cwd, mcpServers: [] }
  const out = join(f.cwd, 'result.txt')
  let sessionId = ''
  try {
    try {
      const created = await host.agent.request(session.new, { ...setup })
      sessionId = created.sessionId
      const other = await host.agent.request(session.new, { ...setup })
      expect(created.configOptions).toContainEqual(expect.objectContaining({ id: 'mode', category: 'mode', currentValue: 'auto' }))
      const change = (value: string) => host.agent.request(session.setConfigOption, { sessionId, configId: 'mode', value })
      await expect(change('invalid')).rejects.toMatchObject({ code: -32602 })
      const full = await change('bypassPermissions')
      expect(full.configOptions.map(o => o.id)).toEqual(['model', 'mode'])
      const write = (id: string, content: string) => {
        f.actions.push({ name: 'write', args: { path: out, content } })
        return host.agent.request(session.prompt, ask(id, '保存文件'))
      }
      await write(sessionId, 'approved')
      expect(readFileSync(out, 'utf8')).toBe('approved')
      expect(host.approvals).toHaveLength(0)
      await write(other.sessionId, 'denied')
      expect(host.approvals.some(t => t.startsWith('Write:'))).toBe(true)
      expect(readFileSync(out, 'utf8')).toBe('approved')
      await host.agent.request(session.setMode, { sessionId, modeId: 'plan' })
      await host.agent.request(session.prompt, ask(sessionId, '只读'))
      expect(f.a.at(-1)?.tools.map(t => t.function.name)).not.toContain('write')
    } finally { await host.close() }
    const next = await f.connect()
    try {
      const resumed = await next.agent.request(session.resume, { ...setup, sessionId })
      expect(resumed.configOptions?.find(o => o.id === 'mode')?.currentValue).toBe('plan')
      await next.agent.request(session.setConfigOption, { sessionId, configId: 'mode', value: 'auto' })
      await next.agent.request(session.close, { sessionId })
      const loaded = await next.agent.request(session.load, { ...setup, sessionId })
      expect(loaded.configOptions?.find(o => o.id === 'mode')?.currentValue).toBe('auto')
    } finally { await next.close() }
  } finally { f.dispose() }
}, 30000)

test('ACP 插消息：只注入运行中的指定会话，模型和回放各收到一次，空闲交还客户端', async () => {
  const gate = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
  const f = fixture(() => { ready.resolve(); return gate.promise }), host = await f.connect()
  const setup = { cwd: f.cwd, mcpServers: [] }
  try {
    expect(host.meta?.steering).toEqual({ supported: true })
    const { sessionId } = await host.agent.request(session.new, { ...setup })
    const other = await host.agent.request(session.new, { ...setup })
    const marker = crypto.randomUUID()
    const steer = (id: string, prompt: ContentBlock[] = [text(marker)]) => host.agent.request<{ outcome: 'injected' | 'promptRequired' }>('_session/steering', {
      sessionId: id, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } },
    })
    await expect(steer('unknown')).rejects.toMatchObject({ code: -32002 })
    expect(await steer(sessionId)).toEqual({ outcome: 'promptRequired' })
    const running = host.agent.request(session.prompt, ask(sessionId, 'first'))
    await ready.promise
    await expect(host.agent.request(session.setConfigOption, { sessionId, configId: 'mode', value: 'plan' })).rejects.toMatchObject({ code: -32600 })
    expect(await steer(other.sessionId)).toEqual({ outcome: 'promptRequired' })
    expect(await steer(sessionId, [image(red)])).toEqual({ outcome: 'promptRequired' })
    expect(await steer(sessionId, [text('/compact')])).toEqual({ outcome: 'promptRequired' })
    expect(await steer(sessionId)).toEqual({ outcome: 'injected' })
    gate.resolve()
    expect(await running).toMatchObject({ stopReason: 'end_turn' })
    expect(f.a).toHaveLength(2)
    expect(JSON.stringify(f.a.at(-1)?.messages).split(marker)).toHaveLength(2)
    expect(await steer(sessionId)).toEqual({ outcome: 'promptRequired' })
    await host.agent.request(session.close, { sessionId })
    const before = host.updates.length
    await host.agent.request(session.load, { ...setup, sessionId })
    const users = host.updates.slice(before).filter(u => u.sessionUpdate === 'user_message_chunk')
    expect(JSON.stringify(users).split(marker)).toHaveLength(2)
    expect(f.a).toHaveLength(2)
  } finally { gate.resolve(); await host.close(); f.dispose() }
}, 25000)

test('ACP 权限模式：恢复遵守预设上限，跨窗口的过期选择不能覆盖新权限', async () => {
  const f = fixture(), setup = { cwd: f.cwd, mcpServers: [] }
  try {
    const first = await f.connect()
    let sessionId = ''
    try { sessionId = (await first.agent.request(session.new, { ...setup })).sessionId }
    finally { await first.close() }
    const index = join(f.config, 'agent-sessions.json'), saved = JSON.parse(readFileSync(index, 'utf8'))
    const preset = { id: 'limited', name: '审批', description: '受限', version: '1', createdAt: 1, updatedAt: 1, permissionMode: 'auto', mcpServerNames: [] }
    writeFileSync(join(f.config, 'agent-presets.json'), JSON.stringify({ version: 1, presets: [preset] }))
    Object.assign(saved.sessions[0], { presetId: preset.id, presetReference: { presetId: preset.id, presetScope: 'user-global', presetVersion: preset.version }, permissionMode: 'bypassPermissions' })
    writeFileSync(index, JSON.stringify(saved))
    const a = await f.connect(), b = await f.connect()
    try {
      const loaded = await a.agent.request(session.load, { ...setup, sessionId })
      const mode = loaded.configOptions?.find(o => o.id === 'mode')
      expect(mode?.currentValue).toBe('auto')
      expect(JSON.stringify(mode)).not.toContain('bypassPermissions')
      await expect(a.agent.request(session.setMode, { sessionId, modeId: 'bypassPermissions' })).rejects.toMatchObject({ code: -32602 })
      await b.agent.request(session.resume, { sessionId, cwd: f.cwd })
      await a.agent.request(session.setMode, { sessionId, modeId: 'plan' })
      await expect(b.agent.request(session.setMode, { sessionId, modeId: 'auto' })).rejects.toMatchObject({ code: -32600 })
      expect(JSON.parse(readFileSync(index, 'utf8')).sessions[0].permissionMode).toBe('plan')
      await b.agent.request(session.close, { sessionId })
      await b.agent.request(session.resume, { sessionId, cwd: f.cwd })
      await a.agent.request(session.setMode, { sessionId, modeId: 'auto' })
      for (const prompt of ['stale', 'retry']) {
        await expect(b.agent.request(session.prompt, ask(sessionId, prompt))).rejects.toMatchObject({ code: -32600 })
      }
      expect(f.a).toHaveLength(0)
    } finally { await a.close(); await b.close() }
  } finally { f.dispose() }
}, 30000)

test('ACP 插消息：取消后不接收迟到输入，也不带到下一轮', async () => {
  const gate = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
  const f = fixture(() => { ready.resolve(); return gate.promise }), host = await f.connect()
  try {
    const { sessionId } = await host.agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
    const running = host.agent.request(session.prompt, ask(sessionId, 'stop'))
    await ready.promise
    await host.agent.notify(session.cancel, { sessionId })
    const marker = crypto.randomUUID()
    expect(await host.agent.request<{ outcome: 'injected' | 'promptRequired' }>('_session/steering', ask(sessionId, marker))).toEqual({ outcome: 'promptRequired' })
    gate.resolve()
    expect(await running).toMatchObject({ stopReason: 'cancelled' })
    await host.agent.request(session.prompt, ask(sessionId, 'next'))
    expect(JSON.stringify(f.a.at(-1)?.messages)).not.toContain(marker)
  } finally { gate.resolve(); await host.close(); f.dispose() }
}, 25000)

test('ACP 历史：按回复分叉、只读侧聊与回退均不串会话', async () => {
  const f = fixture(), host = await f.connect(), cwd = f.cwd
  const { agent } = host
  try {
    expect(host.meta?.profer).toEqual({ rewind: true, fileRewind: true, sideChat: true })
    const { sessionId } = await agent.request(session.new, { cwd, mcpServers: [] })
    const prompt = (id: string, text: string) => agent.request<PromptResponse>(session.prompt, ask(id, text))
    const first = crypto.randomUUID(), last = crypto.randomUUID()
    await prompt(sessionId, first)
    const reply = host.updates.find(u => u.sessionUpdate === 'agent_message_chunk')
    if (!reply?.messageId) throw new Error('回复缺失分叉锚点')
    const response = await prompt(sessionId, last)
    const userId = response._meta?.proferUserId
    expect(typeof userId).toBe('string')
    const point = { version: 1, messageId: reply.messageId, messageOccurrence: 1, messageFingerprint: 'sha256:' + new Bun.CryptoHasher('sha256').update('ok').digest('hex') }
    const fork = (meta: object) => agent.request<{ sessionId: string }>('session/fork', { sessionId, cwd, mcpServers: [], _meta: meta })
    await expect(fork({ jetbrains: { air: { fork: { ...point, messageFingerprint: 'broken' } } } })).rejects.toMatchObject({ code: -32602 })
    const branch = await fork({ jetbrains: { air: { fork: point } } })
    expect(branch.sessionId).not.toBe(sessionId)
    await prompt(branch.sessionId, 'branch')
    const branchBody = JSON.stringify(f.a.at(-1)?.messages)
    expect(branchBody).toContain(first)
    expect(branchBody).not.toContain(last)
    const side = await fork({ profer: { hidden: true } })
    await expect(agent.request(session.setMode, { sessionId: side.sessionId, modeId: 'bypassPermissions' })).rejects.toBeDefined()
    const sideNote = crypto.randomUUID()
    await prompt(side.sessionId, sideNote)
    expect(f.a.at(-1)?.tools.map(t => t.function.name)).not.toContain('write')
    await agent.request(session.close, { sessionId: side.sessionId })
    await expect(agent.request(session.resume, { sessionId: side.sessionId, cwd })).rejects.toMatchObject({ code: -32002 })
    await agent.request('_profer/rewind', { sessionId, cwd, ref: userId, restoreFiles: false })
    await prompt(sessionId, 'after')
    const after = JSON.stringify(f.a.at(-1)?.messages)
    expect(after).toContain(first)
    expect(after).not.toContain(last)
    expect(after).not.toContain(sideNote)
  } finally { await host.close(); f.dispose() }
}, 30000)

test('ACP 文件恢复：用户自行修改后拒绝覆盖，冲突解决后回到首条之前', async () => {
  const f = fixture(), host = await f.connect(() => true), cwd = f.cwd
  const file = join(cwd, 'owned.txt')
  writeFileSync(file, 'original')
  try {
    const { sessionId } = await host.agent.request(session.new, { cwd, mcpServers: [] })
    f.actions.push({ name: 'read', args: { path: file } }, { name: 'write', args: { path: file, content: 'agent' } })
    const result = await host.agent.request<PromptResponse>(session.prompt, ask(sessionId, 'edit'))
    expect(readFileSync(file, 'utf8')).toBe('agent')
    const rewind = () => host.agent.request('_profer/rewind', { sessionId, cwd, ref: result._meta?.proferUserId, restoreFiles: true })
    writeFileSync(file, 'user')
    await expect(rewind()).rejects.toBeDefined()
    expect(readFileSync(file, 'utf8')).toBe('user')
    writeFileSync(file, 'agent')
    await rewind()
    expect(readFileSync(file, 'utf8')).toBe('original')
    await host.agent.request(session.close, { sessionId })
    const before = host.updates.length
    await host.agent.request(session.load, { sessionId, cwd, mcpServers: [] })
    expect(host.updates).toHaveLength(before)
  } finally { await host.close(); f.dispose() }
}, 30000)

test('ACP 上下文：每次主模型调用按含缓存输入拆四项，重载只发最近一次，不暴露费用或原文', async () => {
  const f = fixture(undefined, true), host = await f.connect(() => true)
  const { agent, updates } = host
  try {
    const { sessionId } = await agent.request(session.new, { cwd: f.cwd, mcpServers: [] })
    const marker = crypto.randomUUID()
    writeFileSync(join(f.cwd, 'sample.txt'), marker.repeat(100))
    f.actions.push({ name: 'read', args: { path: 'sample.txt' } })
    await agent.request(session.prompt, ask(sessionId, 'read sample.txt'))
    const readings = () => updates.filter(u => u.sessionUpdate === 'usage_update')
    expect(readings().map(u => u.used)).toEqual([4097, 4098])
    for (const [index, u] of readings().entries()) {
      expect(u.size).toBeGreaterThan(u.used)
      const meta = u._meta?.profer as { estimated: boolean; contextBreakdown: Record<string, number> }
      expect(meta.estimated).toBe(true)
      const parts = meta.contextBreakdown
      expect(Object.keys(parts).sort()).toEqual(['messages', 'systemInstructions', 'toolDefinitions', 'toolResults'])
      expect(Object.values(parts).reduce((a, b) => a + b, 0)).toBe(u.used)
      expect(parts.toolResults! > 0).toBe(index === 1)
      expect(Object.keys(u).sort()).toEqual(['_meta', 'sessionUpdate', 'size', 'used'])
      expect(JSON.stringify(u)).not.toContain(marker)
    }
    const latest = readings().at(-1)
    if (!latest) throw new Error('缺少上下文读数')
    await agent.request(session.close, { sessionId })
    updates.length = 0
    await agent.request(session.load, { sessionId, cwd: f.cwd, mcpServers: [] })
    expect(readings()).toEqual([latest])
  } finally { await host.close(); f.dispose() }
}, 25000)
