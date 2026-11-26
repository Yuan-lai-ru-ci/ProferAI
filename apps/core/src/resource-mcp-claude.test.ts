import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEffectiveAgentPresetPolicy } from '@profer/shared'
import { ClaudeAgentAdapter, type ClaudeAgentQueryOptions } from '@profer/agent-provider-claude'
import { createClaudeSdkDouble } from '../../../packages/agent-provider-claude/test-hosts/claude-sdk-double'
import { PiMcpClientManager, discoverExternalMcpTools } from '@profer/agent-provider-pi/pi/mcp-tools'
import { loadCoreMcpServers } from './mcp-resources'

test('Given Core frozen global MCP snapshot When discovery and real Claude adapter start Then SDK receives exactly the same old transport after config changes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-global-mcp-claude-')))
  const directory = join(root, 'workspace'); mkdirSync(directory)
  const seenAuth: Array<string | undefined> = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    seenAuth.push(req.headers.authorization)
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    if (body.id === undefined) { res.writeHead(202).end(); return }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'claude-snapshot', version: '1' } } : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager(), double = createClaudeSdkDouble()
  const adapter = new ClaudeAgentAdapter({ sdkLoader: async () => double.module, spawnProcess: double.spawnProcess })
  const policy = createEffectiveAgentPresetPolicy({ id: 'fixture', name: 'Fixture', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, mcpServerNames: ['service'] }, { presetId: 'fixture', presetScope: 'builtin-meta' })
  const save = (token: string) => writeFileSync(join(root, 'global-mcp.json'), JSON.stringify([{ name: 'service', workspaceIds: ['workspace-id'], entry: { type: 'http', enabled: true, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: { Authorization: token } } }]))
  try {
    save('synthetic-old')
    const snapshot = loadCoreMcpServers(directory, false, policy, { configDir: root, workspaceId: 'workspace-id' })
    const inventory = await discoverExternalMcpTools(snapshot, { manager, strict: true, workspaceSlug: `${root}:workspace-id` })
    expect(inventory.map(item => item.config)).toEqual([snapshot.service!])
    save('synthetic-new')
    const query: ClaudeAgentQueryOptions = { sessionId: 'fake-sdk-mcp-snapshot', prompt: 'offline', sdkCliPath: '/unused/fake-claude', env: {}, sdkPermissionMode: 'auto', allowDangerouslySkipPermissions: false, systemPrompt: 'offline fixture', mcpServers: snapshot }
    const stream = adapter.query(query)[Symbol.asyncIterator]()
    const pending = stream.next()
    for (let i = 0; i < 100 && !double.state.options; i++) await new Promise(resolve => setTimeout(resolve, 1))
    expect(double.state.options?.mcpServers).toBe(snapshot)
    expect(double.state.options?.mcpServers).toMatchObject({ service: { headers: { Authorization: 'synthetic-old' } } })
    expect(seenAuth.every(value => value === 'synthetic-old')).toBe(true)
    expect(loadCoreMcpServers(directory, false, policy, { configDir: root, workspaceId: 'workspace-id' })).toMatchObject({ service: { headers: { Authorization: 'synthetic-new' } } })
    double.push({ type: 'result', subtype: 'success', session_id: 'fake-sdk-mcp-snapshot', terminal_reason: 'completed' })
    await pending; expect((await stream.next()).done).toBe(true)
    expect(JSON.stringify(manager.snapshots())).not.toContain('synthetic-old')
  } finally { adapter.dispose(); double.dispose(); await manager.dispose(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})
