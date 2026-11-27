import { expect, test } from 'bun:test'
import { createCoreChatHostHandler } from './core-chat-host-handler'
import { registerChatHostWindow, resolveChatHostWindowId, resolveChatHostWindowSignal } from './core-chat-host-window-bindings'
import type { CoreClient, CoreConnectionStatus } from './core-client'

for (const scenario of ['refuse', 'window-close', 'core-switch', 'disconnect', 'grant'] as const) test(`Chat desktop confirmation: ${scenario}`, async () => {
  let active = true, destroyed = false, writes = 0
  const statuses = new Set<(status: CoreConnectionStatus) => void>()
  const client: Pick<CoreClient, 'addStatusListener'> = { addStatusListener(listener) { statuses.add(listener); return () => { statuses.delete(listener) } } }
  const close = new AbortController()
  const request = { coreId: 'core-a', sessionId: 'chat-a', runId: 'run-a', requestId: 'request-a', operation: 'chat.clipboard.write', payload: { text: 'fixture' } }
  const release = registerChatHostWindow(client, { windowId: 7, coreId: request.coreId, conversationId: request.sessionId, runId: request.runId, isCurrent: () => active }, close.signal)
  const win = { isDestroyed: () => destroyed } as never
  const isBound = (req: typeof request) => resolveChatHostWindowId(client, req) === 7
  const handler = createCoreChatHostHandler({
    isBound: req => isBound(req as typeof request), getWindow: () => win, signal: req => resolveChatHostWindowSignal(client, req),
    contentStore: { async stage() { throw new Error('should not stage') } },
    desktop: {
      async confirm(_win, _options, signal) {
        if (scenario === 'window-close') { destroyed = true; close.abort() }
        if (scenario === 'core-switch') { active = false; close.abort() }
        if (scenario === 'disconnect') for (const change of statuses) change('closed')
        if (scenario !== 'grant' && scenario !== 'refuse') expect(signal.aborted).toBe(true)
        return scenario !== 'refuse'
      },
      copy: () => { writes++ }, preview: () => { throw new Error('should not preview') },
    },
  })
  try {
    expect(resolveChatHostWindowId(client, { ...request, coreId: 'core-b' })).toBeUndefined()
    expect(resolveChatHostWindowId(client, { ...request, runId: 'run-b' })).toBeUndefined()
    const result = await handler(request)
    expect(result.ok).toBe(scenario === 'grant')
    expect(writes).toBe(scenario === 'grant' ? 1 : 0)
    expect((await handler(request)).ok).toBe(false)
  } finally { release() }
  expect(statuses.size).toBe(0)
  expect(resolveChatHostWindowId(client, request)).toBeUndefined()
})

test('Chat preview receives staged bytes, but cancellation during staging does not open a window', async () => {
  const lifecycle = new AbortController()
  const staged: string[] = [], opened: string[] = []
  const host = createCoreChatHostHandler({ signal: () => lifecycle.signal, isBound: () => !lifecycle.signal.aborted,
    getWindow: () => fakeWindow,
    contentStore: { async stage(_core, space, content) { staged.push(`${space}/${content.name}`); lifecycle.abort(); return { filePath: '/fixture/temp/report.pdf', sha256: content.sha256 } } },
    desktop: { confirm: async () => true, copy: () => {}, preview: input => { opened.push(input.filePath); return 'fixture' } },
  })
  const fakeWindow = { isDestroyed: () => false } as never
  const response = await host({ coreId: 'core-a', sessionId: 'chat-a', runId: 'run-a', requestId: 'preview-a', operation: 'chat.preview.open', payload: { content: { name: 'report.pdf', base64: 'Zg==', byteLength: 1, sha256: 'fixture' } } })
  expect(response.ok).toBe(false)
  expect(staged).toEqual(['chat:chat-a/report.pdf'])
  expect(opened).toEqual([])
})
