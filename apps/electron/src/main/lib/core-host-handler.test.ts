import { expect, test } from 'bun:test'
import { CoreHostHandler, type CoreHostHandlerPorts } from './core-host-handler'
import type { CoreHostContentStore } from './core-host-content'
import type { CoreBrowserHostPort } from './core-browser-host'

function handler(browser: CoreBrowserHostPort, overrides: Partial<CoreHostHandlerPorts> = {}) {
  const staged: unknown[] = []
  const contentStore = {
    async stage(coreId: string, sessionId: string, content: unknown) {
      staged.push({ coreId, sessionId, content })
      return { filePath: '/tmp/core-host/preview.html', sha256: 'a'.repeat(64) }
    },
  } as unknown as CoreHostContentStore
  const server = new CoreHostHandler({
    coreId: 'core-a',
    contentStore,
    isBoundRun: () => true,
    previewContext: () => ({}),
    browser,
    ...overrides,
  })
  return { server, staged }
}

const identity = { coreId: 'core-a', sessionId: 'session-a', runId: 'run-a' }

test('桌面宿主按工具名执行 Core 浏览器请求', async () => {
  const calls: unknown[][] = []
  const browser: CoreBrowserHostPort = {
    invoke: async (...args) => { calls.push(args); return { tabId: 'tab-a' } },
    preview: async () => undefined,
  }
  const { server } = handler(browser)
  const response = await server.handle({ ...identity, requestId: 'request-a', operation: 'browser.invoke', payload: { tool: 'BrowserObserve', input: { tabId: 'tab-a' } } })
  expect(response).toMatchObject({ ok: true, value: { tabId: 'tab-a' } })
  expect(calls[0]?.slice(0, 3)).toEqual(['session-a', 'BrowserObserve', { tabId: 'tab-a' }])
})

test('浏览器本地预览先暂存内容再交给内置浏览器', async () => {
  const previews: unknown[][] = []
  const browser: CoreBrowserHostPort = {
    invoke: async () => undefined,
    preview: async (...args) => { previews.push(args); return { tabId: 'tab-preview' } },
  }
  const { server, staged } = handler(browser)
  const content = { name: 'preview.html', base64: 'PGgxPkhlbGxvPC9oMT4=', sha256: 'b'.repeat(64), byteLength: 14 }
  const response = await server.handle({ ...identity, requestId: 'request-b', operation: 'browser.preview', payload: { content, tabId: 'tab-a' } })
  expect(response).toMatchObject({ ok: true, value: { tabId: 'tab-preview' } })
  expect(staged).toHaveLength(1)
  expect(previews[0]?.slice(0, 3)).toEqual(['session-a', '/tmp/core-host/preview.html', 'tab-a'])
})

test('未装配浏览器端口时明确失败，不伪造成功', async () => {
  const { server } = handler(undefined as unknown as CoreBrowserHostPort)
  const response = await server.handle({ ...identity, requestId: 'request-c', operation: 'browser.invoke', payload: { tool: 'BrowserObserve', input: {} } })
  expect(response).toMatchObject({ ok: false, error: '桌面内置浏览器宿主未连接' })
})
