import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime, createScriptedTransport } from '../../agent-provider-pi/test/pi-scripted-transport'
import { createRequestId, openTerminal } from './embedded'

const channels = [{ id: 'fixture', name: 'fixture', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'fixture', name: 'fixture', enabled: true }] }]
async function fixture(turns: Parameters<typeof createScriptedTransport>[0], run: (app: Awaited<ReturnType<typeof openTerminal>>, transport: ReturnType<typeof createScriptedTransport>, configDir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'profer-memory-e2e-')), transport = createScriptedTransport(turns)
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>, original = { stream: proto.stream, streamSimple: proto.streamSimple }
  proto.stream = proto.streamSimple = transport.streamSimple
  let app: Awaited<ReturnType<typeof openTerminal>> | undefined
  try { app = await openTerminal({ configDir: dir, channels }); await run(app, transport, dir) }
  finally { proto.stream = original.stream; proto.streamSimple = original.streamSimple; try { await app?.close() } finally { transport.releasePending(); await rm(dir, { recursive: true, force: true }) } }
}

test('真实 Agent 逐次审批追加；新会话检索正文，极简预设无记忆工具和索引', async () => {
  await fixture([
    { toolCall: { id: 'append', name: 'mcp__global-memory__append_global_memory', arguments: { category: 'preferences', entry: 'memory-cross-session: body-only-7c91' } } },
    { textChunks: ['MEMORY_DONE'] },
    { toolCall: { id: 'search', name: 'mcp__global-memory__search_global_memory', arguments: { query: 'memory-cross-session' } } },
    { textChunks: ['MEMORY_RECALL'] }, { textChunks: ['DISABLED'] },
  ], async (app, transport, configDir) => {
    const ws = await app.workspaces.createManaged('memory-e2e')

    const firstSession = await app.sessions.create({ workspaceId: ws.id })
    await app.sessions.configure(firstSession.id, { permissionMode: 'auto' })
    const first = await app.runs.start({ sessionId: firstSession.id, requestId: createRequestId(), prompt: 'read and add a preference' })
    let approvals = 0
    for await (const event of first.events) if (event.type === 'permission_request') {
      approvals++
      expect((event.data as { toolName: string }).toolName).toBe('mcp__global-memory__append_global_memory')
      expect(await first.respond(event.requestId!, { decision: 'allow' })).toBe(true)
    }
    expect(await first.result()).toMatchObject({ status: 'completed', text: 'MEMORY_DONE' })
    expect(approvals).toBe(1)
    expect(transport.calls[0]?.toolNames).toContain('mcp__global-memory__append_global_memory')
    const stored = await readFile(join(configDir, 'global-memory', 'preferences.md'), 'utf8')
    expect(stored).toContain('body-only-7c91')
    const boundary = transport.calls.length
    const secondSession = await app.sessions.create({ workspaceId: ws.id })
    const second = await app.runs.start({ sessionId: secondSession.id, requestId: createRequestId(), prompt: 'find preference from another session' })
    expect(await second.result()).toMatchObject({ status: 'completed' })
    const next = transport.calls[boundary]!
    expect(next.toolNames).toContain('mcp__global-memory__search_global_memory')
    expect(next.systemPrompt).toContain('<global_user_memory_index>')
    expect(next.systemPrompt).not.toContain('body-only-7c91')
    const history = await app.sessions.messages(secondSession.id)
    const result = history.find(m => !!m && typeof m === 'object' && 'type' in m && m.type === 'user' && JSON.stringify(m).includes('tool_result'))
    expect(JSON.stringify(result)).toContain('preferences.md')
    expect(JSON.stringify(result)).toContain('body-only-7c91')

    const minimal = await app.sessions.create({ workspaceId: ws.id, presetReference: { presetScope: 'builtin-meta', presetId: 'minimal' } })
    const last = await app.runs.start({ sessionId: minimal.id, requestId: createRequestId(), prompt: 'no memory' })
    expect(await last.result()).toMatchObject({ status: 'completed', text: 'DISABLED' })
    const disabled = transport.calls.at(-1)!
    expect(disabled.toolNames.filter(n => n.includes('memory'))).toEqual([])
    expect(disabled.systemPrompt).not.toContain('<global_user_memory_index>')
  })
})
