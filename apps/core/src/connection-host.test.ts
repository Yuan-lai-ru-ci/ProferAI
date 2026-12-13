import { runNodeScenario } from '../../../test/run-node-scenario'
import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:https'
import { CoreConnectionHost } from './connection-host'
import { createCoreServer, listenCoreServer, closeCoreServer } from './server'

function tlsCall(port: number, path: string, token?: string, payload?: unknown): Promise<{ status: number; value: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, agent: false, rejectUnauthorized: false, method: payload ? 'POST' : 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode!, value: JSON.parse(Buffer.concat(chunks).toString()) }))
    }); req.on('error', reject); req.end(payload ? JSON.stringify(payload) : undefined)
  })
}

test('TLS配对与业务共用入口、owner隔离、关闭监听和重启恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-lan-'))
  const options = { version: 'test', coreId: 'test', apiKey: 'owner-key' }
  let host = await CoreConnectionHost.open(dir, 'test', options)
  const owner = createCoreServer({ ...options, connectionHandler: host.handleOwner })
  await listenCoreServer(owner, '127.0.0.1', 0)
  const address = owner.address(); if (!address || typeof address === 'string') throw new Error('listen')
  const ownerUrl = `http://127.0.0.1:${address.port}`
  try {
    expect((await fetch(`${ownerUrl}/identity`, { headers: { authorization: 'Bearer owner-key' } })).status).toBe(200)
    expect(host.service.state().sharingEnabled).toBe(false)
    const enabled = await fetch(`${ownerUrl}/connection/sharing`, { method: 'PUT', headers: { authorization: 'Bearer owner-key' }, body: JSON.stringify({ enabled: true }) })
    expect(enabled.status).toBe(200)
    for (const ttlSeconds of [300, 1800, 3600, 86400, undefined, 59, '300', null]) {
      const before = Date.now()
      const response = await fetch(`${ownerUrl}/connection/invitations`, { method: 'POST', headers: { authorization: 'Bearer owner-key' }, body: JSON.stringify({ addresses: ['127.0.0.1'], ttlSeconds }) })
      const valid = ttlSeconds === undefined || (typeof ttlSeconds === 'number' && [300, 1800, 3600, 86400].includes(ttlSeconds))
      expect(response.status).toBe(valid ? 200 : 400)
      if (valid) {
        const invitation = await response.json() as { expiresAt: number }
        expect(invitation.expiresAt).toBeGreaterThanOrEqual(before + (ttlSeconds ?? 300) * 1000)
        expect(invitation.expiresAt).toBeLessThanOrEqual(Date.now() + (ttlSeconds ?? 300) * 1000)
      }
    }
    const port = host.service.state().port
    const invite = host.service.invite(['127.0.0.1'])
    const pair = await tlsCall(port, '/connection/pair', undefined, { invitationToken: invite.invitationToken, clientName: 'Windows', bindingTtlSeconds: 2592000 })
    expect(pair.status).toBe(200)
    expect(pair.value.expiresAt as number).toBeLessThanOrEqual(Date.now() + 86400000)
    expect(pair.value.expiresAt as number).toBeGreaterThan(Date.now() + 86300000)
    const credential = pair.value.credential as string
    expect((await tlsCall(port, '/identity', credential)).value.coreId).toBe('test')
    expect((await tlsCall(port, '/identity', 'owner-key')).status).toBe(401)
    expect((await tlsCall(port, '/connection/state', credential)).status).toBe(403)
    // 普通 headless 不开放停止动作，配对 TLS 和非 owner 请求无法访问。
    for (const token of [undefined, credential, 'owner-key']) {
      expect((await tlsCall(port, '/connection/shutdown', token, {})).status).toBe(403)
    }
    for (const token of [undefined, credential]) {
      const status = await fetch(`${ownerUrl}/connection/shutdown`, {
        method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {},
      })
      expect(status.status).toBe(401)
    }
    expect((await fetch(`${ownerUrl}/connection/shutdown`, { method: 'POST', headers: { authorization: 'Bearer owner-key' } })).status).toBe(404)
    expect((await tlsCall(port, '/connection/pair', undefined, { invitationToken: invite.invitationToken, clientName: 'again' })).status).toBe(400)
    await host.close()
    host = await CoreConnectionHost.open(dir, 'test', options)
    expect(host.service.state().port).toBe(port)
    expect((await tlsCall(port, '/identity', credential)).status).toBe(200)
    host.service.revoke(pair.value.bindingId as string)
    expect((await tlsCall(port, '/identity', credential)).status).toBe(401)
    await host.setSharing(false)
    await expect(tlsCall(port, '/identity', credential)).rejects.toThrow()
    expect((await fetch(`${ownerUrl}/identity`, { headers: { authorization: 'Bearer owner-key' } })).status).toBe(200)
  } finally { await host.close(); await closeCoreServer(owner); rmSync(dir, { recursive: true, force: true }) }
})

test('共享开关变化回调驱动中继热挂载', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-sharing-hook-'))
  const states: Array<{ sharingEnabled: boolean; port: number }> = []
  const host = await CoreConnectionHost.open(dir, 'sharing-hook', { version: 'test', coreId: 'sharing-hook', apiKey: 'owner-key' },
    undefined, state => states.push(state))
  try {
    await host.setSharing(true)
    await host.setSharing(false)
    expect(states[0]).toMatchObject({ sharingEnabled: true })
    expect(states[0]!.port).toBeGreaterThan(0)
    expect(states.at(-1)).toMatchObject({ sharingEnabled: false })
  } finally { await host.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('两个真实 WSS 客户端，撤销只断开对应 binding，大响应不截断', () => runNodeScenario(new URL('./connection-host-wss.cases.mts', import.meta.url), '两个真实 WSS '), 35_000)

test('配对客户端发送桌面用户消息，Core 生成自己的用户身份且不接受单轮凭据', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  const dir = mkdtempSync(join(tmpdir(), 'core-paired-message-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces'), mockAgent: true })
  const host = await CoreConnectionHost.open(dir, 'test', { version: 'test', coreId: 'test', apiKey: 'owner', runtime })
  try {
    await host.setSharing(true)
    const port = host.service.state().port
    const { credential } = host.service.pair(host.service.invite(['127.0.0.1']).invitationToken, 'Windows')
    const session = runtime.sessions.create({ title: 'Remote message', runtime: 'pi', workspaceId: runtime.workspaces.createManaged('Remote').id })
    const path = `/sessions/${session.id}/messages`
    const forgedAutomation = { prompt: 'Must reject forged automation', uuid: 'forged-automation', context: { trigger: {
      schemaVersion: 1, id: 'desktop-origin', kind: 'automation', actor: { type: 'automation' }, createdAt: 1,
    } } }
    expect((await tlsCall(port, path, undefined, forgedAutomation)).status).toBe(401)
    expect(await tlsCall(port, path, credential, { ...forgedAutomation, credentials: {} })).toMatchObject({ status: 403, value: { error: 'paired_user_message_required' } })
    expect(await tlsCall(port, path, credential, forgedAutomation)).toMatchObject({ status: 403, value: { error: 'paired_user_message_required' } })
    const completion = Promise.withResolvers<string | undefined>()
    let initiator: string | undefined
    runtime.subscribe(({ sessionId, payload }) => {
      if (sessionId !== session.id) return
      const event = payload as { type?: string; initiator?: string }
      if (event.type === 'runtime_started') initiator = event.initiator
      if (event.type === 'runtime_finished') completion.resolve(initiator)
    })
    const accepted = await tlsCall(port, path, credential, { prompt: 'Hello from paired desktop', uuid: 'desktop-message', skipGoalOnce: true })
    expect(accepted).toMatchObject({ status: 202, value: { accepted: true } })
    expect(await completion.promise).toBe('user')
    expect(JSON.stringify(runtime.sessions.readMessages(session.id))).toContain('Hello from paired desktop')
    expect((await tlsCall(port, path, credential, { prompt: 'Legacy paired send', uuid: 'legacy-desktop-message' })).status).toBe(202)
  } finally { await host.close(); await runtime.shutdown(); rmSync(dir, { recursive: true, force: true }) }
}, 15_000)

test('客户端在发送邀请前校验SPKI，错pin不消费邀请', async () => {
  const { connect } = await import('node:tls')
  const { createHash, X509Certificate } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'core-pin-'))
  const host = await CoreConnectionHost.open(dir, 'pin-test', { version: 'test', coreId: 'pin-test', apiKey: 'owner' })
  try {
    await host.setSharing(true)
    const invite = host.service.invite(['127.0.0.1'])
    const actualPin = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: host.service.state().port, rejectUnauthorized: false }, () => {
        const cert = new X509Certificate(socket.getPeerCertificate().raw)
        resolve(`sha256/${createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')}`)
        socket.destroy()
      }); socket.once('error', reject)
    })
    expect(actualPin).toBe(invite.pin.value)
    expect(actualPin).not.toBe(`sha256/${'A'.repeat(43)}=`)
    expect((await tlsCall(host.service.state().port, '/connection/pair', undefined, { invitationToken: invite.invitationToken, clientName: 'verified-client' })).status).toBe(200)
  } finally { await host.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('真实TLS/WS在授权截止主动断开、HTTP拒绝，owner仍可用且历史保留', () => runNodeScenario(new URL('./connection-host-wss.cases.mts', import.meta.url), '真实TLS/WS在'), 35_000)
// 所有凭据均为隔离fixture；不访问真实provider或账号。
test('paired HTTP仅获执行能力，敏感资源拒绝且渠道DTO无凭据；owner管理保持可用', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  const dir = mkdtempSync(join(tmpdir(), 'core-policy-http-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture-channel', name: 'Fixture', provider: 'openai', apiKey: 'fixture-provider-secret', baseUrl: 'https://fixture.test',
      codexOAuthCredentials: { accessToken: 'fixture-codex-secret' }, xaiOAuthCredentials: { accessToken: 'fixture-xai-secret' },
      models: [{ id: 'fixture-model', name: 'Fixture Model', enabled: true }] }] })
  const options = { version: 'test', coreId: 'policy', apiKey: 'owner', runtime, debug: { configDir: dir, workspaceRoot: join(dir, 'workspaces'), mockAgent: true, startedAt: Date.now() } }
  const host = await CoreConnectionHost.open(dir, 'policy', options)
  const owner = createCoreServer({ ...options, connectionHandler: host.handleOwner })
  await listenCoreServer(owner, '127.0.0.1', 0)
  const address = owner.address(); if (!address || typeof address === 'string') throw new Error('listen')
  const ownerCall = (path: string, payload?: unknown) => fetch(`http://127.0.0.1:${address.port}${path}`, { method: payload ? 'POST' : 'GET', headers: { authorization: 'Bearer owner' }, body: payload ? JSON.stringify(payload) : undefined })
  try {
    const workspace = runtime.workspaces.createManaged('Fixture')
    await runtime.resourceOperation({ operation: 'saveWorkspaceMcpConfig', args: [workspace.slug, { servers: { fixture: { type: 'http', url: 'https://fixture.test/mcp', enabled: false, headers: { Authorization: 'fixture-mcp-secret' } } } }] })
    await host.setSharing(true)
    const port = host.service.state().port
    const { credential } = host.service.pair(host.service.invite(['127.0.0.1']).invitationToken, 'paired')
    for (const path of ['/channels']) {
      const response = await tlsCall(port, path, credential)
      expect(response.status).toBe(200)
      expect(JSON.stringify(response.value)).toContain('fixture-model')
      for (const secret of ['fixture-provider-secret', 'fixture-codex-secret', 'fixture-xai-secret', 'apiKey', 'OAuthCredentials']) expect(JSON.stringify(response.value)).not.toContain(secret)
    }
    for (const [path, payload] of [
      ['/debug/state', undefined], ['/debug/reset', { confirm: 'not-reset' }], ['/fs/roots', undefined], ['/fs/entries?path=/', undefined],
      ['/fs/dirs', { path: join(dir, 'must-not-create') }], ['/workspaces/projects', { rootPath: dir }],
      ['/channels', { name: 'forged', provider: 'openai', apiKey: 'fixture-forged' }], ['/channels/test', {}],
      ['/account/operations', { operation: 'teamAuth', args: [] }],
    ] as const) {
      const response = await tlsCall(port, path, credential, payload)
      expect(response, path).toMatchObject({ status: 403 })
      expect(JSON.stringify(response.value)).not.toContain('fixture-mcp-secret')
    }
    // 资源管理（预设/Skills/MCP）随执行授权对配对开放；伪造 role/host 不提升身份。
    const pairedMcp = await tlsCall(port, '/resources/operations', credential, { operation: 'getWorkspaceMcpConfig', args: [workspace.slug], role: 'owner', host: 'desktop' })
    expect(pairedMcp).toMatchObject({ status: 200 })
    expect(JSON.stringify(pairedMcp.value)).toContain('fixture-mcp-secret')
    expect((await tlsCall(port, '/resources/operations', credential, { operation: 'getWorkspaceCapabilities', args: [workspace.slug] })).status).toBe(200)
    expect((await ownerCall('/debug/state')).status).toBe(200)
    expect((await ownerCall('/fs/roots')).status).toBe(200)
    const ownerMcp = await ownerCall('/resources/operations', { operation: 'getWorkspaceMcpConfig', args: [workspace.slug] })
    expect(ownerMcp.status).toBe(200)
    expect(JSON.stringify(await ownerMcp.json())).toContain('fixture-mcp-secret')
    // 配对连接可写资源（预设/Skills/MCP）；此写入在 owner 读取之后执行。
    expect((await tlsCall(port, '/resources/operations', credential, { operation: 'saveWorkspaceMcpConfig', args: [workspace.slug, { servers: {} }] })).status).toBe(200)
    expect((await ownerCall('/channels', { name: 'Owner fixture', provider: 'openai', apiKey: 'fixture-owner-provider' })).status).toBe(201)
    const session = await tlsCall(port, '/sessions', credential, { workspaceId: workspace.id, title: 'Remote', runtime: 'pi' })
    expect(session.status).toBe(201)
    expect((await tlsCall(port, `/sessions/${session.value.id}/messages`, credential, { prompt: 'paired remains executable' })).status).toBe(202)
  } finally { await host.close(); await closeCoreServer(owner); await runtime.shutdown(); rmSync(dir, { recursive: true, force: true }) }
}, 15_000)

test('paired WSS不授予伪造owner/desktop host能力，渠道注入仍拒绝，owner WS和paired执行保持可用', () => runNodeScenario(new URL('./connection-host-wss.cases.mts', import.meta.url), 'paired WS'), 35_000)
