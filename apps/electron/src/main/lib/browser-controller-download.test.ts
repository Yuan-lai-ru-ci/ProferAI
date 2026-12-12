import { expect, test } from 'bun:test'
import type { BrowserWindow, WebContents } from 'electron'
import { AGENT_IPC_CHANNELS, type BrowserDownloadEvent } from '@profer/shared'
import { BrowserController } from './browser-controller'

function fixture() {
  const controller = new BrowserController()
  const document = 'https://example.com/page'
  type Handler = (event: { preventDefault: () => void }, item: { cancel: () => void }, contents?: object) => void
  let willDownload: Handler | undefined
  let prevented = 0
  let cancelled = 0
  let fetched = 0
  const session = {
    on: (event: string, fn: Handler) => { if (event === 'will-download') willDownload = fn },
    fetch: () => { fetched++; throw Error('unexpected request') },
  }
  const guest = (id: number, sessionId: string) => {
    const contents = { id, isDestroyed: () => false, mainFrame: {}, getURL: () => document }
    const tab = { contents, tabId: `tab-${id}`, generation: 0, state: { visible: true } }
    const binding = { sessionId, tabId: tab.tabId, guest: contents }
    return { tab, contents, binding, record: { sessionId, tabs: new Map([[tab.tabId, tab]]), browserSession: session } }
  }
  const one = guest(1, 'first')
  const two = guest(2, 'second')
  const sent: BrowserDownloadEvent[] = []
  const owner = { isVisible: () => true, isFocused: () => true, isDestroyed: () => false, webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: BrowserDownloadEvent) => { if (channel === AGENT_IPC_CHANNELS.BROWSER_DOWNLOAD_STATUS) sent.push(payload) },
  } }
  const impl = controller as unknown as {
    owner: typeof owner
    sessions: Map<string, typeof one.record>
    guestManager: { getBinding: (id: number) => typeof one.binding | undefined }
    agentOperatingTabs: Map<string, number>
    installDownloadBlock: (value: typeof session) => void
    chooseLinkSavePath: () => Promise<string | null>
  }
  impl.owner = owner
  impl.sessions.set('first', one.record)
  impl.sessions.set('second', two.record)
  impl.guestManager = { getBinding: id => id === 1 ? one.binding : id === 2 ? two.binding : undefined }
  impl.installDownloadBlock(session)
  controller.setForegroundSession('second')
  const params = { pageURL: document, linkURL: 'https://example.com/file.txt', suggestedFilename: 'file.txt', menuSourceType: 'mouse' }
  const menu = (value = two, overrides: Record<string, unknown> = {}, window = owner) => controller.buildLinkSaveMenuItem(
    value.contents as unknown as WebContents, { ...params, frame: value.contents.mainFrame, ...overrides } as Electron.ContextMenuParams,
    window as unknown as BrowserWindow,
  )
  const blocked = (contents?: object, item: object = {}) => willDownload!({ preventDefault: () => { prevented++ } }, { cancel: () => { cancelled++ }, ...item }, contents)
  const counters = () => ({ prevented, cancelled, fetched })
  return { controller, impl, one, two, sent, menu, blocked, counters, owner }
}

function click(item: ReturnType<ReturnType<typeof fixture>['menu']>): void {
  if (!item?.click) throw new Error('Save Link menu entry was not offered')
  item.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('only the exact visible bound guest in the foreground window offers an HTTP(S) main-frame save', () => {
  const h = fixture()
  expect(h.menu()?.label).toBe('链接另存为…')
  expect(h.menu(h.one)).toBeUndefined()
  expect(h.menu(h.two, {}, { ...h.owner })).toBeUndefined()
  expect(h.menu(h.two, { frame: {} })).toBeUndefined()
  expect(h.menu(h.two, { menuSourceType: 'none' })).toBeUndefined()
  expect(h.menu(h.two, { linkURL: 'file:///tmp/secret' })).toBeUndefined()
  expect(h.menu(h.two, { linkURL: 'https://name:secret@example.com/report' })).toBeUndefined()
  expect(h.menu(h.two, { pageURL: 'https://example.com/other' })).toBeUndefined()
  h.impl.agentOperatingTabs.set('second:tab-2', 1)
  expect(h.menu()).toBeUndefined()
  h.impl.agentOperatingTabs.clear()
  h.two.tab.state.visible = false
  expect(h.menu()).toBeUndefined()
  h.two.tab.state.visible = true
  h.impl.guestManager.getBinding = () => h.one.binding
  expect(h.menu()).toBeUndefined()
})

test('没有可用地址的下载被拒绝；只有前台可见页会收到脱敏提示', () => {
  const h = fixture()
  h.blocked()
  h.blocked(h.one.contents)
  h.impl.agentOperatingTabs.set('second:tab-2', 1)
  h.blocked(h.two.contents)
  h.impl.agentOperatingTabs.clear()
  h.blocked(h.two.contents)
  h.blocked(h.two.contents)
  expect(h.counters()).toEqual({ prevented: 5, cancelled: 5, fetched: 0 })
  expect(h.sent).toEqual([{ sessionId: 'second', tabId: 'tab-2', id: expect.any(String), status: 'blocked' }])
})

test('前台可见页面的 HTTP(S) 下载会走保存对话框，而不是被静默拦截', async () => {
  const h = fixture()
  let prompts = 0
  h.impl.chooseLinkSavePath = async () => { prompts++; return null }
  h.blocked(h.two.contents, {
    getURL: () => 'https://example.com/file.zip',
    getURLChain: () => [],
    getFilename: () => 'file.zip',
  })
  await settle()
  await settle()
  expect(prompts).toBe(1)
  expect(h.counters()).toEqual({ prevented: 1, cancelled: 1, fetched: 0 })
  expect(h.sent.map(({ status, sessionId, tabId }) => ({ status, sessionId, tabId }))).toEqual([
    { status: 'cancelled', sessionId: 'second', tabId: 'tab-2' },
  ])
})

test('页面脚本生成的 blob 下载交给 Chromium 的保存对话框，不再被拦截', () => {
  const h = fixture()
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const item = {
    getURL: () => 'blob:https://example.com/6f0c9b1e',
    getURLChain: () => [],
    getFilename: () => 'report.csv',
    getTotalBytes: () => 128 * 1024 ** 3,
    getReceivedBytes: () => 0,
    getSavePath: () => '/Users/me/Downloads/report.csv',
    on: (event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, fn) },
    once: (event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, fn) },
  }
  h.blocked(h.two.contents, item)
  expect(h.counters()).toEqual({ prevented: 0, cancelled: 0, fetched: 0 })
  listeners.get('done')?.({}, 'completed')
  expect(h.sent.map(({ status }) => status)).toEqual(['started', 'saved'])
  expect(h.sent[1]).toMatchObject({ status: 'saved', sessionId: 'second', tabId: 'tab-2', path: '/Users/me/Downloads/report.csv' })
})

test('超出上限的 blob 下载在开始前就被取消', () => {
  const h = fixture()
  const item = {
    getURL: () => 'data:text/plain;charset=utf-8,hello',
    getURLChain: () => [],
    getFilename: () => 'big.bin',
    getTotalBytes: () => 128 * 1024 ** 3 + 1,
    getReceivedBytes: () => 0,
    getSavePath: () => '',
    on: () => undefined,
    once: () => undefined,
  }
  h.blocked(h.two.contents, item)
  expect(h.counters()).toEqual({ prevented: 0, cancelled: 1, fetched: 0 })
  expect(h.sent.map(({ status }) => status)).toEqual(['failed'])
  expect(h.sent[0]).toMatchObject({ status: 'failed', reason: 'too-large' })
})

test('a menu created in one session cannot open the save dialog after switching away or navigating', async () => {
  const h = fixture()
  let prompts = 0
  h.impl.chooseLinkSavePath = async () => { prompts++; return null }
  const stale = h.menu()
  h.controller.setForegroundSession('first')
  click(stale)
  h.controller.setForegroundSession('second')
  const staleNavigation = h.menu()
  h.two.tab.generation++
  click(staleNavigation)
  await settle()
  expect(prompts).toBe(0)
  expect(h.sent).toEqual([])
})

test('a native selection is one shot, cannot authorize a concurrent ordinary download, and cannot survive a tab/session switch in the dialog', async () => {
  const h = fixture()
  let prompts = 0
  let confirm!: (value: string) => void
  h.impl.chooseLinkSavePath = () => {
    prompts++
    return new Promise(resolve => { confirm = resolve })
  }
  const item = h.menu()
  const another = h.menu()
  click(item)
  click(item)
  click(another)
  h.blocked(h.two.contents)
  h.controller.setForegroundSession('first')
  confirm('/path/selected/by/system')
  await settle()
  expect(prompts).toBe(1)
  expect(h.counters()).toEqual({ prevented: 1, cancelled: 1, fetched: 0 })
  expect(h.sent.map(({ status, sessionId, tabId }) => ({ status, sessionId, tabId }))).toEqual([
    { status: 'blocked', sessionId: 'second', tabId: 'tab-2' },
    { status: 'cancelled', sessionId: 'second', tabId: 'tab-2' },
  ])
})
