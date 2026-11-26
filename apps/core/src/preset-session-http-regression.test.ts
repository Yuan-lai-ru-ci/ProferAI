import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, PresetReference } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { createCoreServer, listenCoreServer, closeCoreServer } from './server'

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-preset-http-regression-')))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [{ id: 'pi', name: 'Pi fixture', provider: 'anthropic' as const, apiKey: 'fixture-only', agentRuntimes: ['pi' as const],
      models: [{ id: 'fixture', name: 'Fixture', enabled: true }] }] }
  const runtime = createCoreAgentRuntime(config)
  const workspace = runtime.workspaces.createManaged('Owner')
  const reference: PresetReference = { presetId: 'owner-preset', presetScope: 'workspace', workspaceSlug: workspace.slug, presetVersion: '1.0.0' }
  writeFileSync(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [
    { id: reference.presetId, name: 'Owner', description: 'Explicit selection', isBuiltin: false, version: '1.0.0', createdAt: 1, updatedAt: 1, permissionMode: 'plan' },
  ] }))
  const server = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-only' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { root, runtime, workspace, reference,
    async post(path: string, input: Record<string, unknown>) {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-only' },
        body: JSON.stringify({ workspaceId: workspace.id, ...input }) })
      return { status: response.status, body: await response.json() as AgentSessionMeta & { error?: string } }
    },
    async patch(id: string, input: Record<string, unknown>) {
      const response = await fetch(`${base}/sessions/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-only' }, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() as AgentSessionMeta & { error?: string } }
    },
    async close() { await closeCoreServer(server); await runtime.shutdown(); rmSync(root, { recursive: true, force: true }) },
  }
}

test('unversioned normal and configured selections remain latest instead of silently pinning the resolved entity version', async () => {
  const f = await fixture()
  try {
    const latest = { ...f.reference }; delete latest.presetVersion
    const ids: string[] = []
    for (const path of ['/sessions', '/sessions/configured', '/sessions?ignored=1']) {
      const response = await f.post(path, { presetReference: latest, ...(path.endsWith('?ignored=1') ? { useCoreDefaults: true } : {}) })
      expect(response.status).toBe(201)
      expect(response.body.presetReference).toEqual(latest)
      ids.push(response.body.id)
    }
    // 更新实体后，无版本会话下一Run读最新策略，明确旧版本仍拒绝。
    writeFileSync(join(f.root, 'workspaces', f.workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [
      { id: latest.presetId, name: 'Owner', description: '', isBuiltin: false, version: '2.0.0', createdAt: 1, updatedAt: 2, permissionMode: 'auto' },
    ] }))
    for (const id of ids) {
      const session = f.runtime.sessions.getMeta(id)!
      expect(session.presetReference).toEqual(latest)
      expect(await f.runtime.coordinator.run(f.runtime.createQuery(session, 'latest fixture')).promise).toMatchObject({ status: 'completed' })
      expect(f.runtime.sessions.getMeta(id)?.presetReference).toEqual(latest)
    }
  } finally { await f.close() }
}, 30_000)

test('explicit preset rebinding validates the same strict reference contract and never exposes compensation permission sources', async () => {
  const f = await fixture()
  try {
    const created = await f.post('/sessions', { presetReference: f.reference })
    expect(created.status).toBe(201)
    for (const input of [
      { presetReference: { ...f.reference, presetVersion: 7 } },
      { presetReference: { presetId: 'standard', presetScope: 'builtin-meta', workspaceSlug: 37 } },
      { presetReference: { ...f.reference, workspaceSlug: 'foreign-workspace' } },
      { presetReference: { presetId: 'standard', presetScope: 'builtin-meta', workspaceSlug: 'foreign-workspace' } },
      { presetReference: null },
      { presetReference: [] },
      { presetReference: f.reference, permissionModeSource: 'user' },
    ]) {
      const before = f.runtime.sessions.getMeta(created.body.id)
      const response = await f.patch(created.body.id, { ...input, expectedRevision: before?.revision })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(f.runtime.sessions.getMeta(created.body.id)).toEqual(before)
    }
    const latest = { ...f.reference }; delete latest.presetVersion
    const response = await f.patch(created.body.id, { presetReference: latest, expectedRevision: created.body.revision })
    expect(response.status).toBe(200)
    expect(response.body.presetReference).toEqual(latest)
  } finally { await f.close() }
})

// 真实 HTTP → runtime → 所属 Core 文件持久化；无真实模型请求，不借桌面默认岗位。
test('configured creation preserves the explicit scoped/versioned preset instead of silently choosing the default', async () => {
  const f = await fixture()
  try {
    for (const path of ['/sessions', '/sessions/configured', '/sessions?ignored=1']) {
      const response = await f.post(path, { presetReference: f.reference, ...(path.endsWith('?ignored=1') ? { useCoreDefaults: true } : {}) })
      expect(response.status).toBe(201)
      expect(response.body).toMatchObject({ presetId: f.reference.presetId, presetReference: f.reference, permissionMode: 'plan' })
      expect(f.runtime.sessions.getMeta(response.body.id)?.presetReference).toEqual(f.reference)
    }
  } finally { await f.close() }
})

test('explicit stale versions fail atomically on normal and configured creation', async () => {
  const f = await fixture()
  try {
    for (const path of ['/sessions', '/sessions/configured']) {
      const count = f.runtime.sessions.list().length
      const response = await f.post(path, { presetReference: { ...f.reference, presetVersion: 'obsolete' } })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(f.runtime.sessions.list()).toHaveLength(count)
    }
  } finally { await f.close() }
})

test('explicit different workspace or inconsistent preset ID is rejected, never normalized into another binding', async () => {
  const f = await fixture()
  try {
    for (const path of ['/sessions', '/sessions/configured']) {
      for (const input of [
        { presetReference: { ...f.reference, workspaceSlug: 'another-workspace' } },
        { presetId: 'standard', presetReference: f.reference },
      ]) {
        const count = f.runtime.sessions.list().length
        expect((await f.post(path, input)).status).toBeGreaterThanOrEqual(400)
        expect(f.runtime.sessions.list()).toHaveLength(count)
      }
    }
  } finally { await f.close() }
})

test('malformed explicit references cannot be discarded and interpreted as omitted defaults', async () => {
  const f = await fixture()
  try {
    for (const path of ['/sessions', '/sessions/configured']) {
      for (const presetReference of [null, 'owner-preset', [], {}, { ...f.reference, presetVersion: 7 }]) {
        const count = f.runtime.sessions.list().length
        expect((await f.post(path, { presetReference })).status).toBeGreaterThanOrEqual(400)
        expect(f.runtime.sessions.list()).toHaveLength(count)
      }
    }
  } finally { await f.close() }
})
