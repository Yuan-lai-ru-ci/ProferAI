import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_IPC_CHANNELS } from '@profer/shared'
import { CoreClient } from './core-client'
import * as targets from './core-target-service'
import * as native from './core-native-routing'
import { captureCorePayloadRoute, readCorePayloadPage } from './core-payload-routing'

/** 执行实际Main回调；IPC注册和route选择是double，HTTP client/guard是真实实现。 */
function handlers() {
  const source = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  const start = source.indexOf('  // 获取 Agent 会话 SDKMessage（Phase 4 新格式）')
  const end = source.indexOf('\n  ipcMain.handle(AGENT_IPC_CHANNELS.GET_CONTEXT_USAGE_SNAPSHOT,', start)
  if (start < 0 || end < start) throw new Error('payload Main fixture boundary changed')
  const callbacks = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const legacy: unknown[][] = []
  const deps = {
    ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => callbacks.set(channel, fn) },
    AGENT_IPC_CHANNELS, captureCorePayloadRoute, readCorePayloadPage, captureCoreNativeRoute: native.captureCoreNativeRoute,
    getAgentSessionSDKMessages: (...args: unknown[]) => { legacy.push(args); return args[1] ? { messages: [], total: 0, startIndex: 0, endIndex: 0, hasMore: false } : [] },
  }
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end))
  new Function(...Object.keys(deps), script)(...Object.values(deps))
  return { legacy, invoke: (channel: string, ...args: unknown[]) => {
    const callback = callbacks.get(channel)
    if (!callback) throw new Error(`未注册 ${channel}`)
    return callback({}, ...args)
  } }
}
const scope = (generation = 3, targetId = 'remote-a') => ({ __proferCoreResourceScope: { targetId, generation } })
const page = { messages: [], total: 4, startIndex: 2, endIndex: 4, hasMore: true, revision: 'a'.repeat(64), issues: [{ index: 2, path: '', code: 'INVALID_UTF8' }] }
function fixture() {
  let generation = 3, targetId = 'remote-a', legacyMode = false
  const requests: Array<{ path: string; body?: string }> = []
  let response: (url: URL) => Promise<Response> = async () => Response.json(page)
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async (url, init) => {
    requests.push({ path: new URL(url).pathname + new URL(url).search, body: init?.body as string | undefined })
    return response(new URL(url))
  } })
  const spies = [
    spyOn(targets, 'getCurrentCoreTargetId').mockImplementation(() => targetId),
    spyOn(targets, 'getCoreTargetGeneration').mockImplementation(() => generation),
    spyOn(native, 'captureCoreNativeRoute').mockImplementation(() => legacyMode ? null : {
      client, coreId: 'fixture-core', sessionId: 'raw-id', generation, assertCurrent() {}, projectSessionId: id => id,
    }),
  ]
  return { ...handlers(), requests, setLegacy: () => { legacyMode = true; targetId = 'local' },
    change: () => { generation += 1 }, response: (fn: typeof response) => { response = fn },
    dispose: () => { spies.forEach(spy => spy.mockRestore()); client.close() } }
}

test('Main Core有opts调用page而非全量slice；无opts保留legacy messages endpoint', async () => {
  const f = fixture()
  try {
    expect(await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 'projected-id', { tail: 2, before: 4 }, scope())).toEqual(page)
    expect(f.requests[0]?.path).toBe('/sessions/raw-id/messages/page?tail=2&before=4')
    f.response(async () => Response.json([]))
    expect(await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 'projected-id', scope())).toEqual([])
    expect(f.requests[1]?.path).toBe('/sessions/raw-id/messages')
    expect(f.legacy).toEqual([])
  } finally { f.dispose() }
})

test('Main全文只将语义identity交CoreClient，保revision/issues，legacy不假装hydrate成功', async () => {
  const f = fixture()
  try {
    const input = { messageUuid: 'message-id', expectedRevision: 'b'.repeat(64), hash: 'untrusted', sessionId: 'forged' }
    const payload = { message: { type: 'user', uuid: 'message-id', message: { role: 'user', content: 'full' } }, revision: input.expectedRevision, issues: [] }
    f.response(async () => Response.json(payload))
    expect(await f.invoke(AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD, 'projected-id', input, scope())).toEqual(payload)
    expect(f.requests).toEqual([{ path: '/sessions/raw-id/messages/payload', body: JSON.stringify({ messageUuid: input.messageUuid, expectedRevision: input.expectedRevision }) }])
    f.setLegacy()
    await expect(f.invoke(AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD, 's', input, scope(3, 'local'))).rejects.toThrow('legacy')
    expect(f.legacy).toEqual([])
  } finally { f.dispose() }
})

test('Main拒绝stale/malformed/missing Core scope，不HTTP、不落legacy', async () => {
  const f = fixture()
  try {
    for (const envelope of [scope(2), { __proferCoreResourceScope: { targetId: 'remote-a', generation: -1 } }, undefined]) {
      await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 2 }, envelope)).rejects.toThrow('scope')
    }
    f.setLegacy()
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', scope())).rejects.toThrow('scope')
    expect(f.requests).toEqual([]); expect(f.legacy).toEqual([])
  } finally { f.dispose() }
})

test('Main legacy无opts/opts形状原样；迟到Core响应拒绝且不重放', async () => {
  const f = fixture()
  try {
    f.response(async () => { f.change(); return Response.json(page) })
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 2 }, scope())).rejects.toThrow('Core')
    expect(f.requests).toHaveLength(1)
    f.setLegacy()
    expect(await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's')).toEqual([])
    const opts = { tail: 2, before: 5 }
    await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', opts, scope(4, 'local'))
    expect(f.legacy).toEqual([['s'], ['s', opts]])
  } finally { f.dispose() }
})

test('Main兼容Renderer大tail和before-only：真实Core页最多200、同revision连续拼接', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      const total = 450, endIndex = Math.min(Number(url.searchParams.get('before') ?? total), total)
      const startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
      const messages = Array.from({ length: endIndex - startIndex }, (_, i) => ({ type: 'user', uuid: `m-${startIndex + i}`, message: { role: 'user', content: 'x' } }))
      return Response.json({ messages, total, startIndex, endIndex, hasMore: startIndex > 0, revision: 'c'.repeat(64), issues: [] })
    })
    const large = await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 320 }, scope()) as typeof page
    expect(large).toMatchObject({ startIndex: 130, endIndex: 450, total: 450, hasMore: true, revision: 'c'.repeat(64) })
    expect(large.messages).toHaveLength(320)
    expect(f.requests.map(item => item.path)).toEqual(['/sessions/raw-id/messages/page?tail=200', '/sessions/raw-id/messages/page?tail=120&before=250'])
    f.requests.length = 0
    const allBefore = await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { before: 330 }, scope()) as typeof page
    expect(allBefore).toMatchObject({ startIndex: 0, endIndex: 330, total: 450, hasMore: false })
    expect(allBefore.messages).toHaveLength(330)
    expect(f.requests.map(item => item.path)).toEqual(['/sessions/raw-id/messages/page?tail=200&before=330', '/sessions/raw-id/messages/page?tail=130&before=130'])
  } finally { f.dispose() }
})

test('Main多页revision改变拒绝整次读取，不拼接、不重启读取；非法页参数零fetch', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      const endIndex = Number(url.searchParams.get('before') ?? 450), startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
      return Response.json({ messages: [], total: 450, startIndex, endIndex, hasMore: startIndex > 0, revision: (f.requests.length === 1 ? 'a' : 'b').repeat(64), issues: [] })
    })
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 320 }, scope())).rejects.toThrow('PAYLOAD_REVISION_CONFLICT')
    expect(f.requests).toHaveLength(2)
    f.requests.length = 0
    for (const opts of [{ tail: 0 }, { before: -1 }, { tail: 1.5 }, { tail: 3, unknown: true }]) {
      await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', opts, scope())).rejects.toThrow('INVALID_PAYLOAD_REQUEST')
    }
    expect(f.requests).toEqual([])
  } finally { f.dispose() }
})

test('Main按raw槽位合并坏行issues，不按messages数量推游标；断裂页拒绝不循环', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      const endIndex = Number(url.searchParams.get('before') ?? 230), startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
      return Response.json({ messages: [{ uuid: `good-${startIndex}` }], total: 230, startIndex, endIndex, hasMore: startIndex > 0,
        revision: 'd'.repeat(64), issues: [{ index: startIndex + 1, path: '', code: 'INVALID_UTF8' }] })
    })
    const value = await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', {}, scope()) as typeof page
    expect(value).toMatchObject({ total: 230, startIndex: 0, endIndex: 230, hasMore: false,
      messages: [{ uuid: 'good-0' }, { uuid: 'good-30' }], issues: [{ index: 1, path: '', code: 'INVALID_UTF8' }, { index: 31, path: '', code: 'INVALID_UTF8' }] })
    expect(f.requests).toHaveLength(2)
    f.requests.length = 0
    f.response(async () => Response.json({ ...page, startIndex: 4 }))
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 2 }, scope())).rejects.toThrow('INVALID_PAYLOAD_PAGE')
    expect(f.requests).toHaveLength(1)
  } finally { f.dispose() }
})

test('Main显式mapping与messages同步按raw槽位多页聚合，多issues仍保留消息槽位', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      const endIndex = Number(url.searchParams.get('before') ?? 330), startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
      return Response.json({ messages: [{ uuid: `good-${startIndex}` }], messageIndexes: [startIndex], total: 330, startIndex, endIndex,
        hasMore: startIndex > 0, revision: 'e'.repeat(64), issues: [{ index: startIndex, path: '', code: 'INVALID_REF' }, { index: startIndex, path: '', code: 'INVALID_REF' }] })
    })
    const value = await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 320 }, scope())
    expect(value).toMatchObject({ messageIndexes: [10, 130], messages: [{ uuid: 'good-10' }, { uuid: 'good-130' }] })
    expect((value as typeof page).issues).toHaveLength(4)
    expect(f.requests).toHaveLength(2)
  } finally { f.dispose() }
})

for (const missingChunk of [1, 2, 0]) {
  test(`Main旧/混合Core页chunk=${missingChunk}无mapping时整体省略，不泄漏首块mapping`, async () => {
    const f = fixture()
    try {
      f.response(async url => {
        const endIndex = Number(url.searchParams.get('before') ?? 330), startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
        return Response.json({ messages: [{ uuid: `good-${startIndex}` }], ...(missingChunk !== 0 && f.requests.length !== missingChunk ? { messageIndexes: [startIndex] } : {}),
          total: 330, startIndex, endIndex, hasMore: startIndex > 0, revision: 'e'.repeat(64), issues: [] })
      })
      const value = await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 320 }, scope()) as object
      expect(Object.hasOwn(value, 'messageIndexes')).toBe(false)
      expect(value).toMatchObject({ messages: [{ uuid: 'good-10' }, { uuid: 'good-130' }] })
      expect(f.legacy).toEqual([])
    } finally { f.dispose() }
  })
}

for (const invalid of [null, 'bad', [], [1], [4], [2.5], [Number.MAX_SAFE_INTEGER + 1], [2, 2], [3, 2], [2, 3, 4], [-1, 3], [2, 4], [2.5, 3], [2, Number.MAX_SAFE_INTEGER + 1]]) {
  test(`Main malformed advertised mapping=${JSON.stringify(invalid)}拒绝，不重试/不fallback`, async () => {
    const f = fixture()
    try {
      f.response(async () => Response.json({ ...page, messages: [{ uuid: 'one' }, { uuid: 'two' }], messageIndexes: invalid }))
      await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 2 }, scope())).rejects.toThrow('INVALID_PAYLOAD_PAGE')
      expect(f.requests).toHaveLength(1)
      expect(f.legacy).toEqual([])
    } finally { f.dispose() }
  })
}

test('Main第二块畸形mapping终止整次读取，不返回首块/重试/legacy', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      const endIndex = Number(url.searchParams.get('before') ?? 330), startIndex = Math.max(0, endIndex - Number(url.searchParams.get('tail')))
      return Response.json({ messages: [{ uuid: `good-${startIndex}` }], messageIndexes: [f.requests.length === 1 ? startIndex : endIndex],
        total: 330, startIndex, endIndex, hasMore: startIndex > 0, revision: 'e'.repeat(64), issues: [] })
    })
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { tail: 320 }, scope())).rejects.toThrow('INVALID_PAYLOAD_PAGE')
    expect(f.requests).toHaveLength(2)
    expect(f.legacy).toEqual([])
  } finally { f.dispose() }
})

test('Main空页显式空mapping保持，不把[]当作缺协议', async () => {
  const f = fixture()
  try {
    f.response(async () => Response.json({ messages: [], messageIndexes: [], total: 4, startIndex: 0, endIndex: 0, hasMore: false, revision: 'f'.repeat(64), issues: [] }))
    expect(await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { before: 0 }, scope())).toMatchObject({ messages: [], messageIndexes: [], startIndex: 0, endIndex: 0 })
    expect(f.requests).toHaveLength(1)
    expect(f.legacy).toEqual([])
  } finally { f.dispose() }
})

test('Main对话组页直接透传 turns，不做 tail 二次切页', async () => {
  const f = fixture()
  try {
    f.response(async url => {
      expect(url.searchParams.get('turns')).toBe('2')
      expect(url.searchParams.get('tail')).toBeNull()
      return Response.json({
        messages: [{ type: 'user', uuid: 'u2' }, { type: 'user', uuid: 'u3' }], messageIndexes: [2, 3],
        total: 4, startIndex: 2, endIndex: 4, hasMore: true, revision: 'a'.repeat(64), issues: [],
      })
    })
    expect(await f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { turns: 2 }, scope())).toMatchObject({ startIndex: 2, endIndex: 4, hasMore: true })
    expect(f.requests[0]?.path).toBe('/sessions/raw-id/messages/page?turns=2')
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { turns: 2, tail: 5 }, scope())).rejects.toThrow('INVALID_PAYLOAD_REQUEST')
    await expect(f.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, 's', { turns: 21 }, scope())).rejects.toThrow('INVALID_PAYLOAD_REQUEST')
  } finally { f.dispose() }
})
