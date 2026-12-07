import { expect, mock, test } from 'bun:test'
import { dirname, join } from 'node:path'

const calls: Array<{ method: string; args: unknown[] }> = []
const record = (method: string) => (...args: unknown[]) => { calls.push({ method, args }); return { ok: true } }
const browserController = {
  configureSession: record('configureSession'),
  navigate: record('navigate'),
  observe: record('observe'),
  extract: record('extract'),
  fill: record('fill'),
  waitFor: record('waitFor'),
  previewOpen: record('previewOpen'),
  screenshot: async () => ({ tabId: 'tab-a', url: 'https://example.com', base64: 'raw-image', mimeType: 'image/png' }),
}
mock.module('./browser-controller', () => ({ browserController }))
mock.module('./browser-profile-policy', () => ({ resolveBrowserProfileKey: () => 'global-browser-profile' }))
mock.module('./agent-image-compression', () => ({ compressToolImageForModel: () => ({ data: 'compressed-image', mimeType: 'image/jpeg' }) }))

const { createCoreBrowserHostPort } = await import('./core-browser-host')

test('Core 浏览器工具按既有 controller 方法映射，不新建第二套实现', async () => {
  calls.length = 0
  const port = createCoreBrowserHostPort()
  const signal = new AbortController().signal
  await port.invoke('local-session', 'BrowserNavigate', { url: 'https://example.com', tabId: 'tab-a' }, signal)
  expect(calls[0]).toEqual({ method: 'configureSession', args: ['local-session', { profileKey: 'global-browser-profile', executionSource: 'user' }] })
  expect(calls[1]).toEqual({ method: 'navigate', args: ['local-session', 'https://example.com', 'tab-a', signal] })
})

test('BrowserFill 允许清空字段，但没有 text 时明确拒绝', async () => {
  calls.length = 0
  const port = createCoreBrowserHostPort()
  const signal = new AbortController().signal
  await port.invoke('local-session', 'BrowserFill', { ref: 'ref-a', text: '' }, signal)
  expect(calls.at(-1)).toEqual({ method: 'fill', args: ['local-session', 'ref-a', '', undefined, signal, undefined, undefined] })
  await port.invoke('local-session', 'BrowserFill', { ref: 'ref-a', text: 'query', submit: true }, signal)
  expect(calls.at(-1)?.args).toEqual(['local-session', 'ref-a', 'query', undefined, signal, true, undefined])
  await port.invoke('local-session', 'BrowserFill', { ref: 'ref-a', text: 'query', submitRef: 'ref-b' }, signal)
  expect(calls.at(-1)?.args).toEqual(['local-session', 'ref-a', 'query', undefined, signal, undefined, 'ref-b'])
  await expect(port.invoke('local-session', 'BrowserFill', { ref: 'ref-a', text: '', submit: 'true' }, signal)).rejects.toThrow('submit')
  await expect(port.invoke('local-session', 'BrowserFill', { ref: 'ref-a' }, signal)).rejects.toThrow('text 不能为空')
})

test('桌面 Core 把等待和读取参数转交同一次 extract', async () => {
  const signal = new AbortController().signal
  const input = { mode: 'text', limit: 3, selector: 'li', waitForCount: 2, timeoutMs: 500 }
  await createCoreBrowserHostPort().invoke('s', 'BrowserExtract', input, signal)
  expect(calls.at(-1)).toEqual({ method: 'extract', args: ['s', input, undefined, signal] })
})

test('非法 tabId 在调用 controller 前被拒绝', async () => {
  calls.length = 0
  const port = createCoreBrowserHostPort()
  await expect(port.invoke('local-session', 'BrowserObserve', { tabId: 42 }, new AbortController().signal)).rejects.toThrow('tabId 参数无效')
  expect(calls.filter(call => call.method !== 'configureSession')).toEqual([])
})

test('BrowserPreviewOpen 只能走内容暂存通道，不能作为普通工具转发', async () => {
  const port = createCoreBrowserHostPort()
  await expect(port.invoke('local-session', 'BrowserPreviewOpen', { path: '/tmp/index.html' }, new AbortController().signal)).rejects.toThrow('不支持的浏览器工具')
})

test('暂存预览文件以自身目录为唯一授权根打开', async () => {
  calls.length = 0
  const port = createCoreBrowserHostPort()
  const signal = new AbortController().signal
  const filePath = join('/tmp', 'core-staged', 'preview.html')
  await port.preview('local-session', filePath, 'tab-a', signal)
  const call = calls.at(-1)!
  expect(call.method).toBe('previewOpen')
  expect(call.args).toEqual(['local-session', filePath, 'tab-a', [dirname(filePath)], dirname(filePath), signal])
})

test('浏览器截图复用桌面工具的压缩档位，避免原图跨宿主桥放大传输', async () => {
  const port = createCoreBrowserHostPort()
  const result = await port.invoke('local-session', 'BrowserScreenshot', {}, new AbortController().signal) as {
    base64: string
    mimeType: string
  }
  expect(result.base64).toBe('compressed-image')
  expect(result.mimeType).toBe('image/jpeg')
})
