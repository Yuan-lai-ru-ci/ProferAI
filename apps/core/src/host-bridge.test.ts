import { expect, test } from 'bun:test'
import { CoreDesktopHostBridge, type DesktopHostRequest } from './host-bridge'

const basePolicy = { isRunActive: () => true, authorize: async () => true }

test('取消桌面宿主调用时向同一连接发送绑定原请求的取消通知', async () => {
  let runActive = true
  const bridge = new CoreDesktopHostBridge('core-a', {
    ...basePolicy,
    isRunActive: () => runActive,
  }, 5000)
  const sent: DesktopHostRequest[] = []
  let delivered!: () => void
  const firstRequestDelivered = new Promise<void>(resolve => { delivered = resolve })
  bridge.attach('connection-a', request => { sent.push(request); delivered() })
  const controller = new AbortController()
  const pending = bridge.request({
    connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a',
    operation: 'computer.invoke', payload: { tool: 'ComputerAct', input: { steps: [{}] } }, signal: controller.signal,
  })
  await firstRequestDelivered
  runActive = false
  controller.abort()
  await expect(pending).rejects.toThrow('宿主请求已中止')
  expect(sent).toHaveLength(2)
  expect(sent[1]).toMatchObject({
    operation: 'computer.cancel', sessionId: 'session-a', runId: 'run-a',
    payload: { targetRequestId: sent[0]?.requestId },
  })
})


test('browser.invoke 可经桌面宿主桥接往返，并保留运行身份', async () => {
  const bridge = new CoreDesktopHostBridge('core-a', basePolicy)
  let sent!: DesktopHostRequest
  const delivered = new Promise<DesktopHostRequest>(resolve => bridge.attach('connection-a', request => { sent = request; resolve(request) }))
  const pending = bridge.request({
    connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a',
    operation: 'browser.invoke', payload: { tool: 'BrowserObserve', input: { tabId: 'tab-a' } },
    signal: new AbortController().signal,
  })
  await delivered
  expect(sent.operation).toBe('browser.invoke')
  expect(sent.payload).toEqual({ tool: 'BrowserObserve', input: { tabId: 'tab-a' } })
  bridge.respond('connection-a', {
    coreId: 'core-a', sessionId: 'session-a', runId: 'run-a', requestId: sent.requestId,
    ok: true, value: { tabId: 'tab-a', url: 'https://example.com' },
  })
  expect(await pending).toEqual({ tabId: 'tab-a', url: 'https://example.com' })
})

test('未授权的 browser.invoke 不会到达桌面浏览器', async () => {
  const bridge = new CoreDesktopHostBridge('core-a', { ...basePolicy, authorize: async () => false })
  let sent = 0
  bridge.attach('connection-a', () => { sent++ })
  await expect(bridge.request({
    connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a',
    operation: 'browser.invoke', payload: { tool: 'BrowserNavigate', input: { url: 'https://example.com' } },
    signal: new AbortController().signal,
  })).rejects.toThrow('Core 拒绝了桌面宿主操作')
  expect(sent).toBe(0)
})

test('browser.invoke 支持调用方给出的更长超时上限', async () => {
  const bridge = new CoreDesktopHostBridge('core-a', basePolicy, 1000)
  bridge.attach('connection-a', request => {
    setTimeout(() => bridge.respond('connection-a', {
      coreId: 'core-a', sessionId: 'session-a', runId: 'run-a', requestId: request.requestId,
      ok: true, value: 'late-but-within-deadline',
    }), 40)
  })
  expect(await bridge.request({
    connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a',
    operation: 'browser.invoke', payload: { tool: 'BrowserWaitFor', input: {} },
    signal: new AbortController().signal, timeoutMs: 5000,
  })).toBe('late-but-within-deadline')
})
