import { expect, test } from 'bun:test'
import { CoreClient, type CoreClientOptions } from './core-client'

const revision = 'a'.repeat(64)
const page = { messages: [], total: 11, startIndex: 3, endIndex: 5, hasMore: true, revision, issues: [] }
const full = { message: { type: 'user', uuid: 'message-id', message: { content: '原文😀' } }, revision, issues: [] }
function fixture(fetchImpl: NonNullable<CoreClientOptions['fetchImpl']>) { return new CoreClient({ baseUrl: 'http://127.0.0.1:7790', token: 'synthetic-payload-owner', reconnect: false, fetchImpl }) }

test('新增payload客户端合同：所属route/session/page query和message/revision body，不传blob身份', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const client = fixture(async (url, init) => { requests.push({ url: String(url), init }); return Response.json(requests.length === 1 ? page : full) })
  let guards = 0
  const guard = () => { guards++ }
  try {
    expect(await client.getMessagePage('session id', { tail: 2, before: 5 }, guard)).toEqual(page)
    expect(await client.resolveMessagePayload('session id', { messageUuid: 'message-id', expectedRevision: revision }, guard)).toEqual(full)
    expect(requests.map(request => request.url)).toEqual([
      'http://127.0.0.1:7790/sessions/session%20id/messages/page?tail=2&before=5',
      'http://127.0.0.1:7790/sessions/session%20id/messages/payload',
    ])
    expect(new Headers(requests[0]!.init?.headers).get('authorization')).toBe('Bearer synthetic-payload-owner')
    expect(requests[1]!.init?.method).toBe('POST')
    expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({ messageUuid: 'message-id', expectedRevision: revision })
    expect(guards).toBe(4)
  } finally { client.close() }
})

for (const operation of ['page', 'payload'] as const) {
  test(`新增${operation}客户端合同：已过期route在fetch前拒绝，零网络调用、不重试`, async () => {
    let calls = 0
    const client = fixture(async () => { calls++; return Response.json(operation === 'page' ? page : full) })
    const guard = () => { throw new Error('SYNTHETIC_STALE_PAYLOAD_ROUTE') }
    try {
      const pending = operation === 'page' ? client.getMessagePage('session', {}, guard)
        : client.resolveMessagePayload('session', { messageUuid: 'message-id', expectedRevision: revision }, guard)
      await expect(pending).rejects.toThrow('SYNTHETIC_STALE_PAYLOAD_ROUTE')
      expect(calls).toBe(0)
    } finally { client.close() }
  })

  test(`新增${operation}客户端合同：真实异步response body后重查，换代迟到数据不发布`, async () => {
    let release!: (response: Response) => void, generation = 4, calls = 0
    const client = fixture(async () => { calls++; return new Promise<Response>(resolve => { release = resolve }) })
    const guard = () => { if (generation !== 4) throw new Error('SYNTHETIC_STALE_PAYLOAD_ROUTE') }
    try {
      const pending = operation === 'page' ? client.getMessagePage('session', {}, guard)
        : client.resolveMessagePayload('session', { messageUuid: 'message-id', expectedRevision: revision }, guard)
      expect(calls).toBe(1)
      generation++
      release(Response.json(operation === 'page' ? page : full))
      await expect(pending).rejects.toThrow('SYNTHETIC_STALE_PAYLOAD_ROUTE')
      expect(calls).toBe(1)
    } finally { client.close() }
  })
}
