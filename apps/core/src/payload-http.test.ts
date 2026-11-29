import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

for (const principal of ['owner', 'paired'] as const) {
  test(`新增HTTP正文合同：${principal}可读所属session页/全文，不授任意hash/path或管理权`, async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'core-payload-http-'))
    const runtime = createCoreAgentRuntime({ configDir, workspaceRoot: join(configDir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
    const workspace = runtime.workspaces.createManaged('HTTP payload')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'HTTP payload', runtime: 'pi' })
    const original = 'HTTP正文原文😀'.repeat(70_000)
    runtime.sessions.appendMessages(session.id, [{ type: 'user', uuid: 'http-full', message: { role: 'user', content: original } }])
    const server = createCoreServer({ runtime, version: 'test', apiKey: 'fixture-secret', ...(principal === 'paired' ? { authorizeRequest: () => true } : {}) })
    await listenCoreServer(server, '127.0.0.1', 0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = (path: string, body?: unknown, auth = true) => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...(auth ? { authorization: 'Bearer fixture-secret' } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    try {
      const legacy = await (await call(`/sessions/${session.id}/messages`)).json() as { messages: unknown[] }
      expect(Array.isArray(legacy.messages)).toBe(true)
      expect(JSON.stringify(legacy.messages).length).toBeLessThan(256 * 1024)
      const response = await call(`/sessions/${session.id}/messages/page?tail=1`)
      expect(response.status).toBe(200)
      const page = await response.json() as { revision: string; startIndex: number; endIndex: number; messages: unknown[] }
      expect(page).toMatchObject({ startIndex: 0, endIndex: 1, messageIndexes: [0] })
      expect(page.messages).toEqual(legacy.messages)
      const body = { messageUuid: 'http-full', expectedRevision: page.revision }
      const full = await call(`/sessions/${session.id}/messages/payload`, body)
      expect(full.status).toBe(200)
      expect(await full.json()).toMatchObject({ revision: page.revision, issues: [], message: { message: { content: original } } })
      for (const extra of [{ path: '/etc/passwd' }, { hash: `sha256:${'0'.repeat(64)}` }, { owner: { id: session.id, kind: 'chat' } }, { sessionId: 'another-session' }]) {
        expect((await call(`/sessions/${session.id}/messages/payload`, { ...body, ...extra })).status).toBe(400)
      }
      expect((await call(`/sessions/${session.id}/messages/page?tail=0`)).status).toBe(400)
      expect((await call(`/sessions/${session.id}/messages/page?tail=1&path=/etc/passwd`)).status).toBe(400)
      expect((await call('/sessions/no-such-session/messages/page?tail=1')).status).toBe(404)
      runtime.sessions.appendMessages(session.id, [{ type: 'user', uuid: 'later', message: { role: 'user', content: 'changed revision' } }])
      expect((await call(`/sessions/${session.id}/messages/payload`, body)).status).toBe(409)
      if (principal === 'owner') expect((await call(`/sessions/${session.id}/messages/page?tail=1`, undefined, false)).status).toBe(401)
      // 资源管理与执行同属配对授权：预设/Skills/MCP 目录对 paired 开放。
      else expect((await call('/resources/operations', { operation: 'listGlobalMcpServers', args: [] })).status).toBe(200)
    } finally { await closeCoreServer(server); await runtime.shutdown(); rmSync(configDir, { recursive: true, force: true }) }
  }, 20_000)
}

test('对话组分页：turns 从倒数第 N 条真实用户输入开始，tool_result 不算用户轮', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'core-turns-page-'))
  const runtime = createCoreAgentRuntime({ configDir, workspaceRoot: join(configDir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  const server = createCoreServer({ runtime, version: 'test', apiKey: 'fixture-secret' })
  try {
    const workspace = runtime.workspaces.createManaged('turns')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'turns', runtime: 'pi' })
    const user = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } })
    runtime.sessions.appendMessages(session.id, [
      user('u1', 'one'),
      { type: 'user', uuid: 'tr', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'tool output' }] } },
      user('u2', 'two'),
      user('u3', 'three'),
    ])
    await listenCoreServer(server, '127.0.0.1', 0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = (path: string) => fetch(`${base}${path}`, { headers: { authorization: 'Bearer fixture-secret' } })
    const latest = await (await call(`/sessions/${session.id}/messages/page?turns=2`)).json() as { startIndex: number; hasMore: boolean; messages: Array<{ uuid?: string }> }
    // 倒数第 2 条真实用户输入是 u2（tool_result 的 user 消息不计组）。
    expect(latest.startIndex).toBe(2)
    expect(latest.hasMore).toBe(true)
    expect(latest.messages.map(message => message.uuid)).toEqual(['u2', 'u3'])
    const earlier = await (await call(`/sessions/${session.id}/messages/page?turns=2&before=${latest.startIndex}`)).json() as { startIndex: number; hasMore: boolean; messages: Array<{ uuid?: string }> }
    expect(earlier.startIndex).toBe(0)
    expect(earlier.hasMore).toBe(false)
    expect(earlier.messages.map(message => message.uuid)).toEqual(['u1', 'tr'])
    expect((await call(`/sessions/${session.id}/messages/page?turns=2&tail=60`)).status).toBe(400)
  } finally {
    await closeCoreServer(server)
    await runtime.shutdown()
    rmSync(configDir, { recursive: true, force: true })
  }
})
