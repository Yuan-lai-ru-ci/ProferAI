import { test } from 'node:test'
import assert from 'node:assert/strict'
const { partialDeepStrictEqual } = assert as typeof assert & { partialDeepStrictEqual(actual: unknown, expected: unknown): void }
import WebSocket from 'ws'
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

test('两个真实 WSS 客户端，撤销只断开对应 binding，大响应不截断', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  const dir = mkdtempSync(join(tmpdir(), 'core-wss-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces') })
  const host = await CoreConnectionHost.open(dir, 'wss-test', { version: 'v'.repeat(300_000), apiKey: 'owner', coreId: 'wss-test', runtime })
  const sockets: InstanceType<typeof WebSocket>[] = []
  try {
    await host.setSharing(true)
    const port = host.service.state().port
    const first = host.service.pair(host.service.invite(['127.0.0.1']).invitationToken, 'first')
    const second = host.service.pair(host.service.invite(['127.0.0.1']).invitationToken, 'second')
    for (const client of [first, second]) {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false, headers: { authorization: `Bearer ${client.credential}` } })
      sockets.push(ws)
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    }
    assert.equal(((await tlsCall(port, '/identity', second.credential)).value.version as string).length, 300_000)
    const closed = new Promise<void>(resolve => sockets[0]!.once('close', () => resolve()))
    host.service.revoke(first.bindingId)
    await closed
    assert.equal(sockets[1]!.readyState, WebSocket.OPEN)
    const event = new Promise<string>(resolve => sockets[1]!.once('message', raw => resolve(raw.toString())))
    runtime.publish({ type: 'planning', sessionId: '', payload: { changed: true } })
    assert.ok((await event).includes('planning_event'))
  } finally { for (const ws of sockets) ws.terminate(); await host.close(); runtime.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

test('真实TLS/WS在授权截止主动断开、HTTP拒绝，owner仍可用且历史保留', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  const dir = mkdtempSync(join(tmpdir(), 'core-expiring-ws-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces') })
  const host = await CoreConnectionHost.open(dir, 'expiry-ws', { version: 'test', coreId: 'expiry-ws', apiKey: 'owner', runtime })
  const owner = createCoreServer({ version: 'test', coreId: 'expiry-ws', apiKey: 'owner', connectionHandler: host.handleOwner })
  await listenCoreServer(owner, '127.0.0.1', 0)
  const now = Date.now
  const originalTimeout = globalThis.setTimeout
  let expiryTick: (() => void) | undefined
  let socket: InstanceType<typeof WebSocket> | undefined
  try {
    await host.setSharing(true)
    // 捕获合法一分钟期限的计时器；手动推进时钟，不放宽生产最小时长。
    globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 60000) expiryTick = callback
      return originalTimeout(callback, delay, ...args)
    }) as typeof setTimeout
    const pairedAt = now()
    Date.now = () => pairedAt
    const invitation = host.service.invite(['127.0.0.1'], undefined, 300, 60)
    const paired = host.service.pair(invitation.invitationToken, 'expiring')
    Date.now = now
    globalThis.setTimeout = originalTimeout
    assert.notEqual(expiryTick, undefined)
    socket = new WebSocket(`wss://127.0.0.1:${host.service.state().port}/ws`, { rejectUnauthorized: false, headers: { authorization: `Bearer ${paired.credential}` } })
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject) })
    assert.equal((await tlsCall(host.service.state().port, '/identity', paired.credential)).status, 200)
    const closed = new Promise<void>(resolve => socket!.once('close', () => resolve()))
    Date.now = () => paired.expiresAt!
    expiryTick!()
    await closed
    assert.equal((await tlsCall(host.service.state().port, '/identity', paired.credential)).status, 401)
    assert.equal(host.service.state().bindings.some(binding => binding.id === paired.bindingId), true)
    const address = owner.address()
    if (!address || typeof address === 'string') throw new Error('owner listen')
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/connection/state`, { headers: { authorization: 'Bearer owner' } })).status, 200)
  } finally {
    globalThis.setTimeout = originalTimeout; Date.now = now
    socket?.terminate(); await host.close(); await closeCoreServer(owner); runtime.dispose(); rmSync(dir, { recursive: true, force: true })
  }
})


test('paired WSS不授予伪造owner/desktop host能力，渠道注入仍拒绝，owner WS和paired执行保持可用', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  const dir = mkdtempSync(join(tmpdir(), 'core-policy-ws-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: dir, workspaceRoot: join(dir, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture', name: 'Fixture', provider: 'anthropic', apiKey: 'fixture-ws-secret', models: [{ id: 'fixture-model', name: 'Fixture Model', enabled: true }] }] })
  const options = { version: 'test', coreId: 'policy-ws', apiKey: 'owner', runtime }
  const host = await CoreConnectionHost.open(dir, 'policy-ws', options)
  const owner = createCoreServer(options)
  const sockets: InstanceType<typeof WebSocket>[] = []
  const open = async (url: string, token: string) => {
    const ws = new WebSocket(url, { rejectUnauthorized: false, headers: { authorization: `Bearer ${token}`, 'x-profer-role': 'owner', 'x-profer-host': 'desktop' } })
    sockets.push(ws)
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    return ws
  }
  let sequence = 0
  const command = (ws: InstanceType<typeof WebSocket>, body: object): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const requestId = `policy-${++sequence}`
    const timer = setTimeout(() => { ws.off('message', listener); reject(new Error('command timeout')) }, 5000)
    const listener = (raw: import('ws').RawData) => { const frame = JSON.parse(raw.toString()); if (frame.commandId === requestId) { clearTimeout(timer); ws.off('message', listener); resolve(frame) } }
    ws.on('message', listener); ws.send(JSON.stringify({ ...body, _cmdId: requestId, role: 'owner', host: 'desktop', principal: { kind: 'owner' } }))
  })
  try {
    await listenCoreServer(owner, '127.0.0.1', 0)
    await host.setSharing(true)
    const address = owner.address(); if (!address || typeof address === 'string') throw new Error('listen')
    const { credential } = host.service.pair(host.service.invite(['127.0.0.1']).invitationToken, 'paired')
    const remote = await open(`wss://127.0.0.1:${host.service.state().port}/ws?role=owner&host=desktop`, credential)
    const local = await open(`ws://127.0.0.1:${address.port}/ws`, 'owner')
    const session = runtime.sessions.create({ title: 'Paired WS', workspaceId: runtime.workspaces.createManaged('Fixture').id, runtime: 'pi', permissionMode: 'auto', channelId: 'fixture', modelId: 'fixture-model' })
    // 旧桌面（v0.17.x）把宿主命令当作发送前置：配对连接按成功空操作回答，
// 但不 attach 宿主、不绑定会话，desktop_host_response 也不会被接受。
    partialDeepStrictEqual(await command(remote, { type: 'register_desktop_host', sessionIds: [session.id] }), { ok: true, data: { registered: true } })
    partialDeepStrictEqual(await command(remote, { type: 'bind_desktop_host', sessionId: session.id }), { ok: true, data: { bound: true } })
    partialDeepStrictEqual(await command(remote, { type: 'desktop_host_response', response: { requestId: 'forged', result: 'fixture-secret' } }), { ok: true, data: { accepted: false } })
    for (const body of [
      { type: 'desktop_channels_snapshot', channels: [{ id: 'injected', provider: 'openai', apiKey: 'fixture-injected' }] },
      { type: 'import_legacy_deletion', sessionId: session.id, sourceRequestId: 'fixture', sessionIds: [session.id] },
    ]) partialDeepStrictEqual(await command(remote, body), { ok: false, error: 'owner_only' })
    assert.equal(runtime.channels.some(channel => channel.id === 'injected'), false)
    partialDeepStrictEqual(await command(local, { type: 'register_desktop_host', sessionIds: [] }), { ok: true, data: { registered: true } })
    partialDeepStrictEqual(await command(remote, { type: 'core_snapshot' }), { ok: true })
    const approval = runtime.permissions.createCanUseTool({ sessionId: session.id, runId: 'paired-run-fixture', sendPermissionRequest() {} })('Execute', { fixture: 'isolated' }, { signal: new AbortController().signal, toolUseID: 'paired-tool-fixture' })
    const pending = runtime.permissions.listPending(session.id)[0]!
    assert.ok(pending?.requestId)
    partialDeepStrictEqual(await command(remote, { type: 'respond_permission', sessionId: session.id, requestId: pending.requestId, behavior: 'allow' }), { ok: true, data: false })
    partialDeepStrictEqual(await command(remote, { type: 'respond_permission', sessionId: session.id, requestId: pending.requestId, runId: 'wrong-run', behavior: 'allow' }), { ok: true, data: false })
    partialDeepStrictEqual(await command(remote, { type: 'respond_permission', sessionId: session.id, requestId: pending.requestId, runId: 'paired-run-fixture', behavior: 'allow' }), { ok: true, data: true })
    partialDeepStrictEqual(await approval, { behavior: 'allow' })
    partialDeepStrictEqual(await command(remote, { type: 'send_message', sessionId: session.id, prompt: 'WS paired execution', credentials: {} }), { ok: false, error: 'authenticated_host_required' })
    partialDeepStrictEqual(await command(remote, { type: 'send_message', sessionId: session.id, prompt: 'WS paired execution' }), { ok: true, data: { accepted: true, sessionId: session.id } })
  } finally { for (const ws of sockets) ws.terminate(); await host.close(); await closeCoreServer(owner); await runtime.shutdown(); rmSync(dir, { recursive: true, force: true }) }
})
