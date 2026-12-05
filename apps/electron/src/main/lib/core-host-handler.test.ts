import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('取消通知会中止同一运行中的桌面调用', async () => {
  let activeSignal!: AbortSignal
  let resolveInvocation!: () => void
  const invocationDone = new Promise<void>(resolve => { resolveInvocation = resolve })
  let bound = true
  const { server } = handler(undefined as unknown as CoreBrowserHostPort, {
    isBoundRun: () => bound,
    computer: {
      invoke: async (_sessionId, _tool, _input, signal) => {
        activeSignal = signal
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { resolve(); resolveInvocation() }, { once: true }))
        throw new Error('桌面调用已取消')
      },
    },
  })
  const invocation = server.handle({ ...identity, requestId: 'computer-request', operation: 'computer.invoke', payload: { tool: 'ComputerAct', input: { steps: [{}] } } })
  while (!activeSignal) await Bun.sleep(1)
  bound = false
  const cancelled = await server.handle({ ...identity, requestId: 'computer-cancel', operation: 'computer.cancel', payload: { targetRequestId: 'computer-request' } })
  expect(cancelled).toMatchObject({ ok: true, value: { cancelled: true } })
  await invocationDone
  expect(activeSignal.aborted).toBe(true)
  await expect(invocation).resolves.toMatchObject({ ok: false, error: '桌面调用已取消' })
})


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

test('非 PPTX 的 preview.open 打开即返回，不建立 ready 等待', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-host-open-'))
  const filePath = join(dir, 'report.docx')
  writeFileSync(filePath, 'fake docx bytes')
  try {
    const emitted: Array<{ filePath: string; requestId: string }> = []
    let awaitReadyCalled = false
    const { server } = handler(undefined as unknown as CoreBrowserHostPort, {
      contentStore: {
        async stage() { return { filePath, sha256: 'c'.repeat(64) } },
      } as unknown as CoreHostContentStore,
      previewContext: () => ({
        // 走 onRequest 就会等到渲染层 ready；非 PPTX 绝不能走这里。
        onRequest: async () => { awaitReadyCalled = true; throw new Error('不应该等待回执') },
        onPreviewEvent: event => { emitted.push({ filePath: event.filePath, requestId: event.requestId }) },
      }),
    })
    const bytes = Buffer.from('fake docx bytes')
    const response = await server.handle({
      ...identity, requestId: 'request-open', operation: 'preview.open',
      payload: { content: { name: 'report.docx', base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.byteLength } },
    })
    expect(awaitReadyCalled).toBe(false)
    expect(emitted).toHaveLength(1)
    expect(response.ok).toBe(true)
    expect(response).toMatchObject({ value: { details: { opened: true, renderer: 'docx-silurus', fidelity: 'full' } } })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('无渲染器的格式在 preview.open 被拒绝，理由来自能力表', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-host-open-'))
  const filePath = join(dir, 'bundle.zip')
  writeFileSync(filePath, 'zip')
  try {
    const { server } = handler(undefined as unknown as CoreBrowserHostPort, {
      contentStore: { async stage() { return { filePath, sha256: 'd'.repeat(64) } } } as unknown as CoreHostContentStore,
      previewContext: () => ({ onPreviewEvent: () => {} }),
    })
    const bytes = Buffer.from('zip')
    const response = await server.handle({
      ...identity, requestId: 'request-zip', operation: 'preview.open',
      payload: { content: { name: 'bundle.zip', base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.byteLength } },
    })
    expect(response.ok).toBe(false)
    if (!response.ok) expect(response.error).toContain('渲染器')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
