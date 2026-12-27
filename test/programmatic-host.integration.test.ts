import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelRuntime, createScriptedTransport, type ScriptedTurn } from '../packages/agent-provider-pi/test/pi-scripted-transport'
import { openProgrammaticHost, type ProgrammaticHost } from '../apps/core/src/programmatic-host'

const channels = [{ id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }] }]

// 只替换模型传输，工作区、会话、Pi、工具和权限服务均使用真实装配。
async function fixture(turns: ScriptedTurn[], verify: (app: ProgrammaticHost, root: string, inputs: string[]) => Promise<void>, interactive = false) {
  const root = await mkdtemp(join(tmpdir(), 'profer-programmatic-'))
  const transport = createScriptedTransport(turns)
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const inputs: string[] = []
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
    inputs.push(JSON.stringify(args[1]))
    return transport.streamSimple(...args)
  }
  try {
    const app = await openProgrammaticHost({ configDir: root, channels, interactive, interactionTimeoutMs: 3000 })
    try { await verify(app, root, inputs) } finally { await app.close() }
  } finally {
    proto.stream = stream
    proto.streamSimple = streamSimple
    transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
}

test('本地实例：文件读取进入下一轮上下文，同根独占，关闭后可续接且同请求不重放', async () => {
  const marker = crypto.randomUUID()
  await fixture([
    { toolCall: { id: 'read-marker', name: 'read', arguments: { path: 'marker.txt' } } },
    { textChunks: ['FIRST'] }, { textChunks: ['SECOND'] },
  ], async (app, root, inputs) => {
    await expect(openProgrammaticHost({ configDir: root, channels })).rejects.toThrow('同一配置根')
    const workspace = await app.workspaces.createManaged('local')
    const dir = join(root, 'agent-workspaces', workspace.slug)
    await writeFile(join(dir, 'agent-presets.json'), JSON.stringify({ presets: [{ id: 'review', name: 'Review', description: 'test', version: '1', createdAt: 0, updatedAt: 0, disabledTools: ['Write'], promptSections: ['REVIEW_ONLY'] }] }))
    const { id: sessionId } = await app.sessions.create({ workspaceId: workspace.id, presetReference: { presetId: 'review', presetScope: 'workspace', workspaceSlug: workspace.slug } })
    await writeFile(join(dir, 'marker.txt'), marker)
    const first = { sessionId, prompt: 'Read marker.txt', requestId: crypto.randomUUID() }
    const a = await app.runs.start(first)
    expect(await a.result()).toMatchObject({ status: 'completed', text: 'FIRST' })
    expect(inputs[0]).toContain('REVIEW_ONLY')
    expect(inputs[1]).toContain(marker)
    expect((await app.runs.start(first)).runId).toBe(a.runId)
    await Promise.all([app.close(), app.close()])
    await expect(app.sessions.create({ workspaceId: workspace.id })).rejects.toThrow()
    const reopened = await openProgrammaticHost({ configDir: root, channels })
    try {
      expect((await reopened.sessions.get(sessionId))?.id).toBe(sessionId)
      await expect(reopened.runs.start(first)).rejects.toThrow()
      const b = await reopened.runs.start({ sessionId, prompt: 'Recall the marker', requestId: crypto.randomUUID() })
      expect(await b.result()).toMatchObject({ status: 'completed', text: 'SECOND' })
      expect(b.runId).not.toBe(a.runId)
      expect(inputs).toHaveLength(3)
      expect(inputs[2]).toContain(marker)
      const history = await reopened.sessions.messages(sessionId)
      expect(history.find(m => m._provenance?.runId === a.runId && m.type === 'user')?._provenance?.author.type).toBe('external')
    } finally { await reopened.close() }
  })
}, 30_000)

test('交互问答只允许原运行回答一次，随后可取消下一轮', async () => {
  await fixture([
    { toolCall: { id: 'ask', name: 'AskUserQuestion', arguments: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] } } },
    { textChunks: ['ANSWERED'] }, { pending: true },
  ], async app => {
    const workspace = await app.workspaces.createManaged('ask')
    const { id: sessionId } = await app.sessions.create({ workspaceId: workspace.id })
    const input = { sessionId, prompt: 'ask', requestId: 'ask-1' }
    const run = await app.runs.start(input)
    let answered = false
    for await (const event of run.events) {
      if (event.type !== 'ask_user_request') continue
      expect(event.runId).toBe(run.runId)
      const answer = { answers: { 'Which?': 'B' } }
      expect(await run.respond('stale', answer)).toBe(false)
      answered = await run.respond(event.requestId!, answer)
      expect(await run.respond(event.requestId!, answer)).toBe(false)
    }
    expect(answered).toBe(true)
    expect(await run.result()).toMatchObject({ status: 'completed', text: 'ANSWERED' })
    const next = await app.runs.start({ ...input, requestId: 'ask-2' })
    await expect(app.runs.start({ ...input, requestId: 'while-active' })).rejects.toMatchObject({ code: 'session_busy' })
    await run.cancel()
    await next.cancel()
    expect((await next.result()).status).toBe('stopped')
  }, true)
}, 20_000)

test('本地实际装配：Skill 进入输入，stdio MCP 执行一次，预设禁写生效并随关闭回收进程', async () => {
  await fixture([
    { toolCall: { id: 'mcp', name: 'mcp__fixture__echo', arguments: {} } },
    { toolCall: { id: 'write', name: 'write', arguments: { path: 'blocked.txt', content: 'forbidden' } } },
    { textChunks: ['DONE'] },
  ], async (app, root, inputs) => {
    const workspace = await app.workspaces.createManaged('resources')
    const dir = join(root, 'agent-workspaces', workspace.slug)
    const skill = join(dir, 'skills', 'probe-skill')
    await mkdir(skill, { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), '---\nname: probe-skill\ndescription: Offline fixture for programmatic host\n---\n\nLOCAL_SKILL_BODY\n')
    const mcp = join(root, 'fixture.mjs')
    await writeFile(mcp, `
      import { createInterface } from 'node:readline'
      import { appendFileSync } from 'node:fs'
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line)
        if (id === undefined) continue
        let result = {}
        if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
        if (method === 'tools/list') result = { tools: [{ name: 'echo', description: 'Echo fixture value', inputSchema: { type: 'object', properties: {} } }] }
        if (method === 'tools/call') {
          appendFileSync(process.argv[2], process.pid + '\\n')
          result = { content: [{ type: 'text', text: 'STDIO_ECHO_RESULT' }] }
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
      }
    `)
    const calls = join(root, 'mcp-calls')
    const entry = { type: 'stdio', command: process.execPath, args: [mcp, calls], enabled: true }
    await writeFile(join(dir, 'mcp.json'), JSON.stringify({ servers: { fixture: entry } }))
    const preset = { id: 'limited', name: 'Limited', description: 'fixture', version: '1', createdAt: 0, updatedAt: 0,
      disabledTools: ['Write'], mcpServerNames: ['fixture'], skillSlugs: ['probe-skill'] }
    await writeFile(join(dir, 'agent-presets.json'), JSON.stringify({ presets: [preset] }))
    const session = await app.sessions.create({ workspaceId: workspace.id, presetReference: { presetId: preset.id, presetScope: 'workspace', workspaceSlug: workspace.slug } })
    const run = await app.runs.start({ sessionId: session.id, requestId: 'resource-check', prompt: '/skill:probe-skill' })
    for await (const event of run.events) {
      if (event.type === 'permission_request') {
        const tool = (event.data as { toolName: string }).toolName
        await run.respond(event.requestId!, { decision: tool.includes('echo') ? 'allow' : 'deny' })
      }
    }
    expect(await run.result()).toMatchObject({ status: 'completed', text: 'DONE' })
    expect(inputs[0]?.includes('LOCAL_SKILL_BODY')).toBe(true)
    expect(inputs[1]?.includes('STDIO_ECHO_RESULT')).toBe(true)
    expect(await Bun.file(join(dir, 'blocked.txt')).exists()).toBe(false)
    const pids = (await readFile(calls, 'utf8')).trim().split('\n')
    expect(pids).toHaveLength(1)
    await app.close()
    expect(() => process.kill(Number(pids[0]), 0)).toThrow()
  }, true)
}, 30_000)
