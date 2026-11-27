import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { CHAT_IPC_CHANNELS as C, CORE_CHAT_REQUEST_OPERATIONS as R, CORE_CHAT_REQUESTS_CAPABILITY } from '@profer/shared'
import type { CoreChatAdmissionV1, CoreChatRequestStatusFound } from '@profer/shared'
import { createCoreChat } from './chat'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

/** 实际HTTP边界；operation double只验证路由/错误协议，不冒称provider去重验证。 */
async function fixture(paired: boolean) {
  const configDir = mkdtempSync(join(tmpdir(), 'chat-request-http-'))
  const runtime = createCoreAgentRuntime({ configDir, host: '127.0.0.1', port: 0, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true })
  const original = runtime.chat
  let calls = 0
  const chat = { ...original, requestProtocolVersion: 1 as number | undefined,
    operation: async (operation: string) => {
      calls++
      if (operation === 'legacy-positive') return { legacy: true }
      throw new Error(operation === 'legacy-error' ? 'LEGACY_ERROR' : '/private/config/chat-requests/secret.json API_KEY_SENTINEL')
    },
  }
  runtime.chat = chat as typeof original
  const server = createCoreServer({ runtime, version: 'test', apiKey: 'owner-test',
    ...(paired ? { authorizeRequest: (request: { headers: { authorization?: string } }) => request.headers.authorization === 'Bearer paired-test' } : {}),
  })
  await listenCoreServer(server, '127.0.0.1', 0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const headers = { authorization: `Bearer ${paired ? 'paired-test' : 'owner-test'}`, 'content-type': 'application/json' }
  return { chat, calls: () => calls,
    callRaw: (body: string) => fetch(`${base}/chat/operations`, { method: 'POST', headers, body }),
    call: (body: unknown, auth = true) => fetch(`${base}/chat/operations`, { method: 'POST', headers: auth ? headers : { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    identity: async () => await (await fetch(`${base}/identity`, { headers })).json() as { capabilities: string[] },
    close: async () => { runtime.chat = original; await closeCoreServer(server); await runtime.shutdown(); rmSync(configDir, { recursive: true, force: true }) },
  }
}

for (const paired of [false, true]) {
  test(`typed request HTTP owner/paired=${paired}: operation错误只公开unknown，不泄露内部错误`, async () => {
    const f = await fixture(paired)
    try {
      for (const operation of [R.SUBMIT, R.STATUS]) {
        const response = await f.call({ operation, args: [{}] })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: { version: 1, code: 'CHAT_REQUEST_UNAVAILABLE', message: 'Core Chat请求状态未知，请查询原请求', disposition: 'unknown' } })
      }
      expect(f.calls()).toBe(2)
    } finally { await f.close() }
  })

  test(`typed request HTTP owner/paired=${paired}: 受理前拒绝额外字段/非数组，鉴权失败零operation`, async () => {
    const f = await fixture(paired)
    try {
      for (const operation of [R.SUBMIT, R.STATUS]) {
        for (const body of [{ operation, args: [{}], path: '/client-path' }, { operation, args: null }]) {
          const response = await f.call(body)
          expect(response.status).toBe(400)
          expect(await response.json()).toEqual({ error: { version: 1, code: 'INVALID_CHAT_REQUEST', message: 'Core Chat请求参数无效', disposition: 'rejected' } })
        }
        expect((await f.call({ operation, args: [{}] }, false)).status).toBe(401)
      }
      expect(f.calls()).toBe(0)
    } finally { await f.close() }
  })
}

test('typed request HTTP能力仅实际协议marker广告，legacy响应/错误形状保持', async () => {
  const f = await fixture(false)
  try {
    expect((await f.identity()).capabilities).toContain(CORE_CHAT_REQUESTS_CAPABILITY)
    f.chat.requestProtocolVersion = undefined
    expect((await f.identity()).capabilities).not.toContain(CORE_CHAT_REQUESTS_CAPABILITY)
    expect((await f.identity()).capabilities).toContain('chat')
    expect(await (await f.call({ operation: 'legacy-positive', args: [], legacyExtra: true })).json()).toEqual({ result: { legacy: true } })
    expect(await (await f.call({ operation: 'legacy-error', args: [] })).json()).toEqual({ error: 'LEGACY_ERROR' })
  } finally { await f.close() }
})

for (const paired of [false, true]) {
  test(`真实typed Chat HTTP owner/paired=${paired}: 受理回包丢失后同run查询/重试不重复dispatch`, async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'chat-request-real-http-'))
    const config = { configDir, host: '127.0.0.1', port: 0, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true,
      channels: [{ id: 'mock', name: 'Mock', provider: 'openai' as const, baseUrl: 'https://mock.invalid/v1', apiKey: 'test', models: [{ id: 'model', name: 'Model', enabled: true }] }],
    }
    const runtime = createCoreAgentRuntime(config), originalChat = runtime.chat
    let releaseProvider!: () => void, releaseReply!: () => void
    const providerWait = new Promise<void>(resolve => { releaseProvider = resolve })
    const replyWait = new Promise<void>(resolve => { releaseReply = resolve })
    let dispatches = 0, accepted: CoreChatAdmissionV1 | undefined, holdFirstReply = true
    const createChat = () => createCoreChat({ configDir, listChannels: () => runtime.listChannelConfigs(), emit: () => {},
      fetch: (async (_url: unknown, init?: RequestInit) => {
        if (!JSON.parse(String(init?.body)).stream) return Response.json({ choices: [{ message: { content: 'title' } }] })
        dispatches++; await providerWait
        return new Response('data: {"choices":[{"delta":{"content":"reply"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }) as typeof globalThis.fetch,
    })
    let chat = createChat()
    runtime.chat = { ...chat, operation: async (operation, args) => {
      const result = await chat.operation(operation, args)
      if (operation === R.SUBMIT && holdFirstReply) { holdFirstReply = false; accepted = result as CoreChatAdmissionV1; await replyWait }
      return result
    } }
    const server = createCoreServer({ runtime, version: 'test', apiKey: 'owner-test',
      ...(paired ? { authorizeRequest: (request: { headers: { authorization?: string } }) => request.headers.authorization === 'Bearer paired-test' } : {}),
    })
    await listenCoreServer(server, '127.0.0.1', 0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const headers = { authorization: `Bearer ${paired ? 'paired-test' : 'owner-test'}`, 'content-type': 'application/json' }
    const call = async (operation: string, args: unknown[], signal?: AbortSignal) => fetch(`${base}/chat/operations`, { method: 'POST', headers, body: JSON.stringify({ operation, args }), signal })
    const result = async (operation: string, args: unknown[]) => {
      const response = await call(operation, args)
      expect(response.status).toBe(200)
      return (await response.json() as { result: unknown }).result
    }
    try {
      const identity = await (await fetch(`${base}/identity`, { headers })).json() as { capabilities: string[] }
      expect(identity.capabilities).toContain(CORE_CHAT_REQUESTS_CAPABILITY)
      const meta = await result(C.CREATE_CONVERSATION, ['fixture', 'model', 'mock']) as { id: string }
      const input = { conversationId: meta.id, runId: 'lost-response-run', userMessage: 'question', messageHistory: [], channelId: 'mock', modelId: 'model' }
      const controller = new AbortController()
      const first = call(R.SUBMIT, [input], controller.signal).then(() => false, () => true)
      for (let n = 0; n < 100 && !accepted; n++) await Bun.sleep(5)
      expect(accepted).toMatchObject({ version: 1, accepted: true, conversationId: meta.id, runId: input.runId })
      controller.abort(); expect(await first).toBe(true); releaseReply()
      const pending = await result(R.STATUS, [{ conversationId: meta.id, runId: input.runId }]) as CoreChatRequestStatusFound
      expect(pending).toMatchObject({ version: 1, found: true, state: 'pending', live: true, userMessageId: accepted!.userMessageId })
      expect(await result(R.SUBMIT, [input])).toEqual(accepted)
      expect(dispatches).toBe(1)
      releaseProvider()
      let completed: CoreChatRequestStatusFound | undefined
      for (let n = 0; n < 100; n++) {
        const status = await result(R.STATUS, [{ conversationId: meta.id, runId: input.runId }]) as CoreChatRequestStatusFound
        if (status.state === 'completed' && !status.live) { completed = status; break }
        await Bun.sleep(5)
      }
      expect(completed).toMatchObject({ found: true, state: 'completed', live: false })
      expect(completed?.revision).toMatch(/^[a-f0-9]{64}$/)
      expect(JSON.stringify(completed)).not.toContain('fingerprint')
      expect(JSON.stringify(completed)).not.toContain(configDir)
      const conflict = await call(R.SUBMIT, [{ ...input, userMessage: 'changed' }])
      expect(await conflict.json()).toEqual({ error: { version: 1, code: 'CHAT_REQUEST_UNAVAILABLE', message: 'Core Chat请求状态未知，请查询原请求', disposition: 'unknown' } })
      expect(dispatches).toBe(1)
      expect((await call('retireRequestAdmission', [meta.id, input.runId])).status).toBe(400)
      await chat.shutdown(); chat = createChat(); runtime.chat = chat
      expect(await result(R.SUBMIT, [input])).toEqual(accepted)
      expect(await result(R.STATUS, [{ conversationId: meta.id, runId: input.runId }])).toEqual(completed)
      expect(dispatches).toBe(1)
    } finally {
      releaseProvider(); releaseReply(); await chat.shutdown(); runtime.chat = originalChat
      await closeCoreServer(server); await runtime.shutdown(); rmSync(configDir, { recursive: true, force: true })
    }
  }, 20000)
}


/** 测试用临时目录字节快照；不宣称stat/并发/OS隔离保证。 */
function treeBytes(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  const visit = (directory: string): void => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, item.name)
      if (item.isDirectory()) visit(path)
      else result[path.slice(root.length + 1)] = readFileSync(path).toString('base64')
    }
  }
  visit(root); return result
}

for (const paired of [false, true]) {
  test(`真实Chat HTTP owner/paired=${paired}: 查询不恢复/不写盘，missing/损坏/删除/重启中断相区别`, async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'chat-request-status-http-'))
    const runtime = createCoreAgentRuntime({ configDir, host: '127.0.0.1', port: 0, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true })
    const originalChat = runtime.chat
    const channels = [{ id: 'mock', name: 'Mock', provider: 'openai' as const, baseUrl: 'https://mock.invalid/v1', apiKey: 'PRIVATE_CREDENTIAL', models: [{ id: 'model', name: 'Model', enabled: true }] }]
    let crash = 'prepared', deleted = false, dispatches = 0
    const createChat = () => createCoreChat({ configDir, listChannels: () => channels, emit: () => {},
      requestCheckpoint: phase => { if (phase === crash) throw new Error('/private/crash API_KEY_SENTINEL') },
      conversationHooks: { isConversationDeleted: () => deleted },
      fetch: (async (_url: unknown, _init?: RequestInit): Promise<Response> => { dispatches++; throw new Error('PROVIDER_MUST_NOT_DISPATCH') }) as typeof globalThis.fetch,
    })
    let chat = createChat(); runtime.chat = chat
    const server = createCoreServer({ runtime, version: 'test', apiKey: 'owner-test',
      ...(paired ? { authorizeRequest: (request: { headers: { authorization?: string } }) => request.headers.authorization === 'Bearer paired-test' } : {}),
    })
    await listenCoreServer(server, '127.0.0.1', 0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const headers = { authorization: `Bearer ${paired ? 'paired-test' : 'owner-test'}`, 'content-type': 'application/json' }
    const call = async (operation: string, args: unknown[]) => {
      const response = await fetch(`${base}/chat/operations`, { method: 'POST', headers, body: JSON.stringify({ operation, args }) })
      return { status: response.status, body: await response.json() as { result?: unknown; error?: unknown } }
    }
    const unknown = { status: 400, body: { error: { version: 1, code: 'CHAT_REQUEST_UNAVAILABLE', message: 'Core Chat请求状态未知，请查询原请求', disposition: 'unknown' } } }
    try {
      const created = await call(C.CREATE_CONVERSATION, ['fixture', 'model', 'mock'])
      const meta = created.body.result as { id: string }
      const input = { conversationId: meta.id, runId: 'historical-run', userMessage: 'question', messageHistory: [], channelId: 'mock', modelId: 'model' }
      const selector = { conversationId: meta.id, runId: input.runId }
      expect(await call(R.SUBMIT, [input])).toEqual(unknown)
      expect(chat.requestStatus(meta.id, input.runId)?.phase).toBe('prepared')
      const beforeQuery = treeBytes(configDir)
      for (let n = 0; n < 2; n++) {
        const query = await call(R.STATUS, [selector])
        expect(query.status).toBe(200)
        expect(query.body.result).toMatchObject({ version: 1, found: true, state: 'pending', live: false })
      }
      expect(treeBytes(configDir)).toEqual(beforeQuery)
      expect(chat.requestStatus(meta.id, input.runId)?.phase).toBe('prepared')
      expect(await call(R.STATUS, [{ ...selector, runId: 'not-found' }])).toEqual({ status: 200, body: { result: { version: 1, found: false, ...selector, runId: 'not-found' } } })
      for (const args of [[{ ...selector, path: '/private/path' }], [selector, {}], [{ conversationId: meta.id, runId: '' }]]) expect(await call(R.STATUS, args)).toEqual(unknown)
      expect(treeBytes(configDir)).toEqual(beforeQuery)
      const wal = join(configDir, 'chat-requests', meta.id, `${createHash('sha256').update(input.runId).digest('hex')}.json`)
      expect(existsSync(wal)).toBe(true)
      const walBytes = readFileSync(wal)
      writeFileSync(wal, 'PRIVATE_CORRUPTION /private/path API_KEY_SENTINEL')
      const corruptBefore = treeBytes(configDir)
      expect(await call(R.STATUS, [selector])).toEqual(unknown)
      expect(treeBytes(configDir)).toEqual(corruptBefore)
      writeFileSync(wal, walBytes)
      deleted = true
      const deletedBefore = treeBytes(configDir)
      expect(await call(R.STATUS, [selector])).toEqual(unknown)
      expect(treeBytes(configDir)).toEqual(deletedBefore)
      deleted = false
      expect(await call('listRequestRecords', [])).toMatchObject({ status: 400 })
      expect(await call('retireRequestAdmission', [meta.id, input.runId])).toMatchObject({ status: 400 })
      await chat.shutdown(); crash = ''; chat = createChat(); runtime.chat = chat
      const recovered = await call(R.STATUS, [selector])
      expect(recovered.status).toBe(200)
      expect(recovered.body.result).toMatchObject({ found: true, state: 'interrupted', live: false, errorCode: 'chat_request_interrupted' })
      const stable = treeBytes(configDir)
      expect((await call(R.SUBMIT, [input])).body.result).toMatchObject({ version: 1, accepted: true, ...selector })
      expect((await call(R.STATUS, [selector])).body.result).toEqual(recovered.body.result)
      expect(treeBytes(configDir)).toEqual(stable)
      expect(dispatches).toBe(0)
    } finally {
      await chat.shutdown(); runtime.chat = originalChat; await closeCoreServer(server); await runtime.shutdown()
      rmSync(configDir, { recursive: true, force: true })
    }
  })
}

for (const paired of [false, true]) {
  test(`Chat解析边界owner/paired=${paired}: malformed JSON固定错误不反射正文，零operation`, async () => {
    const f = await fixture(paired)
    try {
      // 未解析的JSON不能靠operation子串决定typed/legacy协议；两者都不反射parser错误。
      for (const body of [
        '{"operation":"chat:submit-request","args":[],"bad": PRIVATE_CLIENT_SECRET_1234567890}',
        '{"operation":"chat:request-status","args":[],"bad": PRIVATE_CLIENT_SECRET_1234567890}',
        '{"operation":"legacy-error","args":[],"bad": PRIVATE_CLIENT_SECRET_1234567890}',
        'PRIVATE_CLIENT_SECRET_1234567890', '[]', 'null',
      ]) {
        const response = await f.callRaw(body)
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Core Chat请求正文无效' })
      }
      expect(f.calls()).toBe(0)
      // 成功parse后的legacy协议不随解析防护改变。
      expect(await (await f.call({ operation: 'legacy-error', args: [] })).json()).toEqual({ error: 'LEGACY_ERROR' })
      expect(f.calls()).toBe(1)
    } finally { await f.close() }
  })
}
