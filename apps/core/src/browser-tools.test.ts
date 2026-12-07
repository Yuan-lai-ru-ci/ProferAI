import { expect, test } from 'bun:test'
import { CoreBrowserTools } from './browser-tools'
import type { CoreBrowserHost } from './browser-host'

function hostStub() {
  const calls: string[] = []
  const host = {
    run: <T>(operation: () => Promise<T>) => { calls.push('run'); return operation() },
    listTabs: () => ({ exists: false, agentTabId: null, tabs: [] }),
  } as unknown as CoreBrowserHost
  return { host, calls }
}

test('存在外壳宿主时浏览器工具转交桌面，不创建 Core 本机浏览器', async () => {
  const { host, calls } = hostStub()
  const invoked: Array<{ tool: string; input: Record<string, unknown> }> = []
  const tools = new CoreBrowserTools(host, {
    target: () => ({ connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a' }),
    invoke: async (_target, tool, input) => { invoked.push({ tool, input }); return { tabId: 'desktop-tab' } },
    preview: async () => ({ previewed: true }),
  })
  const result = await tools.execute('BrowserNavigate', { url: 'https://example.com', tabId: 'desktop-tab' })
  expect(result).toEqual({ tabId: 'desktop-tab' })
  expect(invoked).toEqual([{ tool: 'BrowserNavigate', input: { url: 'https://example.com', tabId: 'desktop-tab' } }])
  expect(calls).toEqual([])
})

test('独立 Core 拒绝 Extract 等待参数而不启动页面读取', async () => {
  const { host, calls } = hostStub()
  await expect(new CoreBrowserTools(host).execute('BrowserExtract', { waitForCount: 3 })).rejects.toThrow('不支持 BrowserExtract')
  expect(calls).toEqual([])
})

test('独立 Core 拒绝 submit 而不先填字段', async () => {
  const { host, calls } = hostStub()
  await expect(new CoreBrowserTools(host).execute('BrowserFill', { ref: 'a', text: 'query', submit: true })).rejects.toThrow('不支持 BrowserFill submit=true')
  await expect(new CoreBrowserTools(host).execute('BrowserFill', { ref: 'a', text: 'query', submitRef: 'b' })).rejects.toThrow('不支持 submitRef')
  expect(calls).toEqual([])
})

test('没有外壳宿主时保持 Core 本机浏览器链路', async () => {
  const { host, calls } = hostStub()
  const tools = new CoreBrowserTools(host, {
    target: () => undefined,
    invoke: async () => { throw new Error('不应调用桌面') },
    preview: async () => { throw new Error('不应调用桌面') },
  })
  const result = await tools.execute('BrowserListTabs')
  expect(result).toEqual({ exists: false, agentTabId: null, tabs: [], activeTabId: null })
  expect(calls).toEqual(['run'])
})

test('本地文件预览在有外壳时交由桌面内置浏览器打开', async () => {
  const { host, calls } = hostStub()
  const previews: Array<{ path: string; tabId?: string }> = []
  const tools = new CoreBrowserTools(host, {
    target: () => ({ connectionId: 'connection-a', sessionId: 'session-a', runId: 'run-a' }),
    invoke: async () => { throw new Error('预览不应走普通工具通道') },
    preview: async (_target, path, tabId) => { previews.push({ path, tabId }); return { tabId: tabId ?? 'new' } },
  })
  expect(await tools.execute('BrowserPreviewOpen', { path: 'index.html', tabId: 'tab-a' })).toEqual({ tabId: 'tab-a' })
  expect(previews).toEqual([{ path: 'index.html', tabId: 'tab-a' }])
  expect(calls).toEqual([])
})

test('未知工具在路由前即被拒绝', async () => {
  const { host } = hostStub()
  const tools = new CoreBrowserTools(host)
  await expect(tools.execute('BrowserDeleteEverything')).rejects.toThrow('Core 浏览器不支持工具')
})
