import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime, createScriptedTransport } from '../../agent-provider-pi/test/pi-scripted-transport'
import { Profer, createRequestId, openTerminal } from '@profer/sdk/embedded'

test('独立 Profer SDK：真实工具审批、拒写、退出重开后保留原生上下文，无内置浏览器', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-embedded-'))
  const marker = crypto.randomUUID()
  const transport = createScriptedTransport([
    { toolCall: { id: 'read-file', name: 'read', arguments: { path: 'marker.txt' } } },
    { toolCall: { id: 'write-file', name: 'write', arguments: { path: 'marker.txt', content: 'replaced' } } },
    { textChunks: ['first', ' answer'] },
    { textChunks: ['second answer'] },
    { pending: true },
  ])
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const contexts: string[] = []
  const pending = Promise.withResolvers<void>()
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
    contexts.push(JSON.stringify(args[1]))
    const result = transport.streamSimple(...args)
    if (contexts.length === 5) pending.resolve()
    return result
  }
  const open = () => Profer.open({ mode: 'local', configDir, interactive: true, interactionTimeoutMs: 3000,
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', baseUrl: 'http://127.0.0.1:1', apiKey: 'unused',
      models: [{ id: 'claude-sonnet-4-5', name: 'offline', enabled: true }] }] })
  let app: Awaited<ReturnType<typeof open>> | undefined
  try {
    app = await open()
    const workspace = await app.workspaces.createManaged('SDK local')
    const file = join(configDir, 'agent-workspaces', workspace.slug, 'marker.txt')
    await writeFile(file, marker)
    const { id: sessionId } = await app.sessions.create({ workspaceId: workspace.id })
    const first = await app.runs.start({ sessionId, requestId: createRequestId(), prompt: '读取 marker.txt，再尝试写入' })
    const decisions: string[] = []
    for await (const event of first.events) {
      if (event.type !== 'permission_request') continue
      const { toolName } = event.data as { toolName: string }
      decisions.push(toolName)
      expect(await first.respond(event.requestId!, { decision: toolName === 'Read' ? 'allow' : 'deny' })).toBe(true)
    }
    expect(await first.result()).toMatchObject({ status: 'completed', text: 'first answer' })
    expect(decisions).toEqual(['Read', 'Write'])
    expect(await readFile(file, 'utf8')).toBe(marker)
    expect(contexts[1]).toContain(marker)
    expect(transport.calls[0]?.systemPrompt).toContain('Profer')
    const tools = transport.calls[0]!.toolNames
    expect(tools).toContain('read')
    expect(tools.some(name => /browser|computer|preview|visualization/i.test(name))).toBe(false)
    await app.close()
    expect((await import('node:fs')).existsSync(join(configDir, '.core-execution-lock'))).toBe(false)
    app = await open()
    expect((await app.sessions.messages(sessionId)).some(m => m.type === 'assistant')).toBe(true)
    const second = await app.runs.start({ sessionId, requestId: createRequestId(), prompt: '继续上轮' })
    expect(await second.result()).toMatchObject({ status: 'completed', text: 'second answer', sessionId })
    expect(contexts[3]).toContain(marker)
    const third = await app.runs.start({ sessionId, requestId: createRequestId(), prompt: '取消本轮' })
    await pending.promise
    await third.cancel()
    expect((await third.result()).status).toBe('stopped')
    console.info('[Profer SDK] 已实测：读→允许，写→拒绝，重开保留上下文，第三轮取消。实际工具：', tools.join(', '))
  } finally {
    transport.releasePending()
    try { await app?.close() } finally {
      Object.assign(proto, { stream, streamSimple })
      await rm(configDir, { recursive: true, force: true })
    }
  }
}, 15_000)


test('终端计划模式不连接 MCP，不向模型暴露写入工具；退出后可以重新获取同根写锁', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-plan-'))
  const transport = createScriptedTransport([{ textChunks: ['plan ok'] }])
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const options = { configDir, channels: [{ id: 'local', name: 'local', provider: 'anthropic' as const,
    apiKey: 'unused', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'claude-sonnet-4-5', name: 'offline', enabled: true }] }] }
  let host: Awaited<ReturnType<typeof openTerminal>> | undefined
  try {
    proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => transport.streamSimple(...args)
    host = await openTerminal(options)
    const w = await host.workspaces.createManaged('plan')
    const session = await host.sessions.create({ workspaceId: w.id })
    await host.sessions.configure(session.id, { permissionMode: 'plan' })
    // 如果运行时仍然发现工作区资源，就会在模型调用前失败。
    await writeFile(join(configDir, 'agent-workspaces', w.slug, 'mcp.json'), 'invalid')
    const run = await host.runs.start({ sessionId: session.id, requestId: createRequestId(), prompt: '只给出计划' })
    expect((await run.result()).status).toBe('completed')
    const names = transport.calls[0]!.toolNames
    expect(names).toContain('mcp__global-memory__search_global_memory')
    expect(names).toContain('read')
    expect(names.filter(n => /^(write|edit|bash|powershell|mcp__playground__|mcp__.*__append_global_memory)/i.test(n))).toEqual([])
    await host.close()
    host = await openTerminal(options)
    expect((await host.sessions.get(session.id))?.permissionMode).toBe('plan')
  } finally {
    Object.assign(proto, { stream, streamSimple })
    try { await host?.close() } finally { await rm(configDir, { recursive: true, force: true }) }
  }
}, 15000)

test('终端完全自动模式开放：默认逐次审批，切 bypassPermissions 免审批写文件且保留提问；切回受限预设自动收紧', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-bypass-'))
  const transport = createScriptedTransport([
    { toolCall: { id: 'read-file', name: 'read', arguments: { path: 'note.txt' } } },
    { toolCall: { id: 'write-file', name: 'write', arguments: { path: 'note.txt', content: 'updated-by-bypass' } } },
    { toolCall: { id: 'ask', name: 'AskUserQuestion', arguments: { questions: [{ question: '继续吗？', options: [{ label: '继续' }, { label: '暂停' }] }] } } },
    { textChunks: ['bypass ok'] },
  ])
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const options = { configDir, channels: [{ id: 'local', name: 'local', provider: 'anthropic' as const,
    apiKey: 'unused', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'claude-sonnet-4-5', name: 'offline', enabled: true }] }] }
  let host: Awaited<ReturnType<typeof openTerminal>> | undefined
  try {
    proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => transport.streamSimple(...args)
    host = await openTerminal(options)
    const w = await host.workspaces.createManaged('bypass')
    const wsDir = join(configDir, 'agent-workspaces', w.slug)
    const file = join(wsDir, 'note.txt')
    await writeFile(file, 'initial')
    await writeFile(join(wsDir, 'agent-presets.json'), JSON.stringify({
      presets: [
        { id: 'plan-only', name: '只读计划', description: '锁定计划模式', version: '1', createdAt: 1, updatedAt: 1, permissionMode: 'plan', mcpServerNames: [] },
        { id: 'auto-cap', name: '上限逐次审批', description: '最高允许逐次审批', version: '1', createdAt: 1, updatedAt: 1, permissionMode: 'auto', mcpServerNames: [] },
      ],
    }))

    const session = await host.sessions.create({ workspaceId: w.id })
    expect(session.permissionMode).toBe('auto')
    expect((await host.sessions.catalog(session.id)).permission.options).toEqual(['auto', 'plan', 'bypassPermissions'])

    await host.sessions.configure(session.id, { permissionMode: 'bypassPermissions' })
    const run = await host.runs.start({ sessionId: session.id, requestId: createRequestId(), prompt: '读取并改写 note.txt 后询问是否继续' })
    const permissionRequests: string[] = []
    const askRequests: string[] = []
    for await (const event of run.events) {
      if (event.type === 'permission_request') permissionRequests.push(event.requestId!)
      if (event.type === 'ask_user_request') {
        askRequests.push(event.requestId!)
        expect(await run.respond(event.requestId!, { answers: { '继续吗？': '继续' } })).toBe(true)
      }
    }
    expect(await run.result()).toMatchObject({ status: 'completed', text: 'bypass ok' })
    expect(permissionRequests).toEqual([])
    expect(askRequests).toHaveLength(1)
    expect(await readFile(file, 'utf8')).toBe('updated-by-bypass')

    await host.close()
    host = await openTerminal(options)
    expect((await host.sessions.get(session.id))?.permissionMode).toBe('bypassPermissions')

    // 切到 auto 上限预设时，权限自动收紧到 auto，且目录不再提供 bypassPermissions。
    const autoPreset = (await host.sessions.catalog(session.id)).presets.find(p => p.reference.presetId === 'auto-cap')!
    await host.sessions.configure(session.id, { presetReference: autoPreset.reference })
    const afterAuto = await host.sessions.catalog(session.id)
    expect(afterAuto.permission).toEqual({ mode: 'auto', options: ['auto', 'plan'] })

    // 切到 plan 锁定预设时，进一步收紧到 plan。
    const planPreset = afterAuto.presets.find(p => p.reference.presetId === 'plan-only')!
    await host.sessions.configure(session.id, { presetReference: planPreset.reference })
    expect((await host.sessions.catalog(session.id)).permission).toEqual({ mode: 'plan', options: ['plan'] })
  } finally {
    Object.assign(proto, { stream, streamSimple })
    try { await host?.close() } finally { await rm(configDir, { recursive: true, force: true }) }
  }
}, 15000)
