import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEffectiveAgentPresetPolicy, type AgentWorkspace, type WorkspaceMcpConfig } from '@profer/shared'
import { executeCoreResourceOperation } from './resource-operations'
import { loadCoreMcpServers } from './mcp-resources'
import type { CoreResourceOperationContext } from './resource-paths'

const roots: string[] = []
afterAll(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })))
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-global-mcp-'))); roots.push(root)
  const workspaces = ['one', 'two'].map(slug => ({ id: `${slug}-id`, slug, name: slug } as AgentWorkspace))
  const context: CoreResourceOperationContext = { config: { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }, workspaces: { list: () => workspaces } }
  const directory = join(root, 'workspaces', 'one'); workspaces.forEach(ws => mkdirSync(join(root, 'workspaces', ws.slug), { recursive: true }))
  const call = (operation: string, ...args: unknown[]) => executeCoreResourceOperation(context, { operation, args })
  const load = (names?: string[], project = false) => loadCoreMcpServers(directory, project,
    createEffectiveAgentPresetPolicy({ id: 'test', name: 'Test', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, mcpServerNames: names }, { presetId: 'test', presetScope: 'builtin-meta' }), { configDir: root, workspaceId: 'one-id' })
  return { root, directory, call, load }
}
const definition = { name: 'service', entry: { type: 'http', enabled: true, url: 'http://127.0.0.1:1', headers: { Authorization: 'synthetic-global-only' } }, workspaceIds: ['one-id'] }

test('Given two Core config roots When global CRUD Then only owning Core and assigned workspace see compatible definitions', async () => {
  const a = fixture(), b = fixture()
  await a.call('saveGlobalMcpServer', definition, 'create')
  expect(await a.call('listGlobalMcpServers')).toEqual([definition])
  expect(await b.call('listGlobalMcpServers')).toEqual([])
  expect(JSON.parse(readFileSync(join(a.root, 'global-mcp.json'), 'utf8'))).toEqual([definition])
  if (process.platform !== 'win32') expect(statSync(join(a.root, 'global-mcp.json')).mode & 0o777).toBe(0o600)
  expect(a.load(['service'])).toMatchObject({ service: { headers: definition.entry.headers } })
  expect(await a.call('listWorkspaceGlobalMcpServers', 'two')).toEqual([])
  expect(await a.call('listWorkspaceGlobalMcpServers', 'one')).toEqual([{ name: 'service', enabled: true, shadowed: false }])
  await expect(a.call('saveGlobalMcpServer', definition, 'create')).rejects.toThrow('已存在')
  await a.call('saveGlobalMcpServer', { ...definition, entry: { ...definition.entry, enabled: false } }, 'update')
  expect(() => a.load(['service'])).toThrow('不存在、禁用或不可用')
  await a.call('deleteGlobalMcpServer', 'service')
  expect(await a.call('listGlobalMcpServers')).toEqual([])
  await expect(a.call('deleteGlobalMcpServer', 'service')).rejects.toThrow('不存在')
})

test('Given workspace same name and project local When resolving Then shadow global without copying its credentials', async () => {
  const f = fixture()
  await f.call('saveGlobalMcpServer', definition, 'create')
  writeFileSync(join(f.directory, 'mcp.json'), JSON.stringify({ future: true, servers: { service: { type: 'http', enabled: true, url: 'http://127.0.0.1:2', headers: { BASE: 'base' } } } }))
  writeFileSync(join(f.directory, 'mcp.local.json'), JSON.stringify({ servers: { service: { headers: { LOCAL: 'local' } } } }))
  expect(f.load(['service'], true).service?.headers).toEqual({ BASE: 'base', LOCAL: 'local' })
  expect(await f.call('listWorkspaceGlobalMcpServers', 'one')).toEqual([{ name: 'service', enabled: true, shadowed: true }])
  expect((await f.call('getWorkspaceMcpConfig', 'one') as WorkspaceMcpConfig).servers.service?.headers).toEqual({ BASE: 'base' })
  expect(JSON.stringify(await f.call('getWorkspaceCapabilities', 'one'))).not.toContain('synthetic-global-only')
  expect(() => f.load(['unknown'])).toThrow('不存在、禁用或不可用')
  writeFileSync(join(f.root, 'global-mcp.json'), '{invalid')
  expect(f.load([])).toEqual({})
  expect(() => f.load()).toThrow()
})

test('Given malformed globals or symlink When managing Then reject before writing or connecting', async () => {
  const f = fixture()
  for (const invalid of [
    { ...definition, workspaceIds: ['missing'] }, { ...definition, workspaceIds: ['one-id', 'one-id'] },
    { ...definition, name: 'goal' }, { ...definition, name: 'constructor' }, { ...definition, name: '__proto__' },
    { ...definition, entry: { ...definition.entry, headers: { Authorization: 12 } } },
    { ...definition, entry: { ...definition.entry, url: 'file:///private' } },
  ]) await expect(f.call('saveGlobalMcpServer', invalid, 'create')).rejects.toThrow()
  symlinkSync(join(f.root, 'outside.json'), join(f.root, 'global-mcp.json'))
  await expect(f.call('listGlobalMcpServers')).rejects.toThrow('软链')
  await expect(f.call('saveGlobalMcpServer', definition, 'create')).rejects.toThrow('软链')
})

test('Given malformed credential JSON When loading Core global config Then diagnostics never echo file bytes', async () => {
  const f = fixture(), secret = 'SYNTHETIC_BROKEN_CONFIG_SECRET'
  writeFileSync(join(f.root, 'global-mcp.json'), `[{"name":"service","entry":{"headers":{"Authorization":"${secret}"} invalid}]`)
  let caught: unknown
  try { await f.call('listGlobalMcpServers') } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(Error)
  expect(String(caught)).not.toContain(secret)
})
