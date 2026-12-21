import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEffectiveAgentPresetPolicy } from '@profer/shared'
import { PiMcpClientManager, discoverExternalMcpTools } from '@profer/agent-provider-pi/pi/mcp-tools'
import { loadCoreMcpServers } from './mcp-resources'

test('Given Core frozen global MCP snapshot When discovery starts Then Pi retains the old transport after config changes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-global-mcp-pi-')))
  const directory = join(root, 'workspace'); mkdirSync(directory)
  const seenAuth: Array<string | undefined> = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    seenAuth.push(req.headers.authorization)
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    if (body.id === undefined) { res.writeHead(202).end(); return }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'pi-snapshot', version: '1' } } : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager()
  const policy = createEffectiveAgentPresetPolicy({ id: 'fixture', name: 'Fixture', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, mcpServerNames: ['service'] }, { presetId: 'fixture', presetScope: 'builtin-meta' })
  const save = (token: string) => writeFileSync(join(root, 'global-mcp.json'), JSON.stringify([{ name: 'service', workspaceIds: ['workspace-id'], entry: { type: 'http', enabled: true, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: { Authorization: token } } }]))
  try {
    save('synthetic-old')
    const snapshot = loadCoreMcpServers(directory, false, policy, { configDir: root, workspaceId: 'workspace-id' })
    const inventory = await discoverExternalMcpTools(snapshot, { manager, strict: true, workspaceSlug: `${root}:workspace-id` })
    expect(inventory.map(item => item.config)).toEqual([snapshot.service!])
    save('synthetic-new')
    expect(inventory[0]?.config).toEqual(snapshot.service!)
    expect(JSON.stringify(inventory[0]?.config)).toContain('synthetic-old')
    expect(JSON.stringify(loadCoreMcpServers(directory, false, policy, { configDir: root, workspaceId: 'workspace-id' }))).toContain('synthetic-new')
    expect(seenAuth).toContain('synthetic-old')
  } finally {
    await manager.dispose()
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
