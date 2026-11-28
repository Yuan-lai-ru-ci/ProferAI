import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { session, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type Session, type WebContents } from 'electron'
import { AGENT_IPC_CHANNELS as C, type BrowserGuestRequest, type BrowserViewState } from '@profer/shared'
import { BrowserWindowRegistry } from './browser-controller'
import { registerBrowserWindowIpc } from './browser-window-ipc'

/** 仅替换 Electron 和网络边界；打开、状态、票据、布局、关闭都经过生产 IPC 和 controller。 */
function makeWindow(id: number) {
  let destroyed = false
  const sent: Array<{ channel: string; data: unknown }> = []
  const contents = Object.assign(new EventEmitter(), {
    id, mainFrame: {}, isDestroyed: () => destroyed,
    send: (channel: string, data: unknown) => sent.push({ channel, data }),
  })
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => destroyed })
  return {
    window: win as unknown as BrowserWindow, contents: contents as unknown as WebContents, sent,
    event: { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent,
    close() { destroyed = true; contents.emit('destroyed'); win.emit('closed') },
  }
}
function harness() {
  const partition = Object.assign(new EventEmitter(), {
    getUserAgent: () => 'Chromium', setUserAgent() {}, setPermissionRequestHandler() {}, setCertificateVerifyProc() {}, webRequest: { onBeforeRequest() {} }, protocol: { handle() {} },
  }) as unknown as Session
  spyOn(session, 'fromPartition').mockReturnValue(partition)
  // 不从测试访问在线证书列表。
  spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ spkiSha256: ['a'.repeat(64)] }))
  const windows = new BrowserWindowRegistry()
  const a = makeWindow(1), b = makeWindow(2), outsider = makeWindow(3)
  windows.register(a.window); windows.register(b.window)
  const owners = new Map([['a', a.contents], ['b', b.contents]])
  windows.sessionWindow = id => owners.get(id)
  windows.backgroundWindow = () => a.window.isDestroyed() ? b.contents : a.contents
  type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  const invokes = new Map<string, Handler>(), sends = new Map<string, (event: IpcMainEvent, ...args: unknown[]) => void>()
  const loadSession = mock(async (id: string) => { if (!owners.has(id)) throw new Error('Agent 会话不存在。'); return {} })
  registerBrowserWindowIpc({ handle: (key, cb) => invokes.set(key, cb), on: (key, cb) => { sends.set(key, cb); return undefined! } }, windows, {
    loadSession, assertCoreScope() {}, assertLocalWorkspaceFiles() {}, normalizeFileAccessOptions: value => value, getAllowedCandidateBasePaths: () => [],
  })
  const invoke = async <T>(key: string, event: IpcMainInvokeEvent, ...args: unknown[]): Promise<T> => await invokes.get(key)!(event, ...args) as T
  const send = (key: string, event: IpcMainInvokeEvent, ...args: unknown[]) => sends.get(key)!(event as unknown as IpcMainEvent, ...args)
  return { windows, a, b, outsider, owners, invoke, send, loadSession }
}
afterEach(() => { mock.restore() })

describe('受管浏览器的窗口与会话边界', () => {
  test('两个完整宿主各自收取 guest；旧主窗关闭不改变接任窗口的页、票据和工具路由', async () => {
    const { windows, a, b, owners, invoke, send } = harness()
    try {
      for (const win of [a, b]) await invoke(C.CONNECT_BROWSER_GUEST_HOST, win.event)
      const first = await invoke<BrowserViewState>(C.OPEN_BROWSER, a.event, 'a')
      const second = await invoke<BrowserViewState>(C.OPEN_BROWSER, b.event, 'b')
      const guestA = await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, a.event)
      const guestB = await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, b.event)
      expect(guestA.map(item => item.sessionId)).toEqual(['a'])
      expect(guestB.map(item => item.sessionId)).toEqual(['b'])
      expect(guestA[0]?.ticket).not.toBe(guestB[0]?.ticket)
      expect(windows.forTool('b').listTabs('b').activeTabId).toBe(second.activeTabId)
      send(C.SET_BROWSER_GUEST_VISIBILITY, a.event, [{ ...guestB[0], visible: true }])
      expect(windows.forTool('b').getState('b')?.visible).toBe(false)
      send(C.SET_BROWSER_GUEST_VISIBILITY, b.event, [{ ...guestB[0], visible: true }])
      expect(windows.forTool('b').getState('b')?.visible).toBe(true)
      send(C.SET_BROWSER_FOREGROUND, a.event, 'a'); send(C.SET_BROWSER_FOREGROUND, b.event, 'b')
      expect(windows.forTool('a').getState('a')?.activeTabId).toBe(first.activeTabId)
      expect(a.sent.filter(x => x.channel === C.BROWSER_STATE_CHANGED).every(x => (x.data as BrowserViewState).sessionId === 'a')).toBe(true)
      await expect(invoke(C.CLOSE_BROWSER, a.event, 'b')).rejects.toThrow('属于其他窗口')
      owners.delete('a'); a.close()
      expect(windows.forTool('background')).toBe(windows.forWindow(b.contents))
      expect(await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, b.event)).toEqual(guestB)
      expect((await invoke<BrowserViewState>(C.GET_BROWSER_STATE, b.event, 'b')).visible).toBe(true)
      await invoke(C.CLOSE_BROWSER, b.event, 'b')
      expect(await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, b.event)).toEqual([])
    } finally { windows.dispose() }
  })
  test('辅助窗、子 frame、已关闭宿主不能操作；会话异步查证期间移窗也不能借旧结果打开', async () => {
    const { windows, a, b, outsider, owners, invoke, loadSession } = harness()
    try {
      await expect(invoke(C.OPEN_BROWSER, outsider.event, 'a')).rejects.toThrow('完整应用窗口')
      await expect(invoke(C.OPEN_BROWSER, { ...a.event, senderFrame: b.event.senderFrame }, 'a')).rejects.toThrow('顶层 frame')
      expect(loadSession).not.toHaveBeenCalled()
      await expect(invoke(C.OPEN_BROWSER, a.event, 'missing')).rejects.toThrow('归属')
      owners.set('removed', a.contents)
      loadSession.mockRejectedValueOnce(new Error('会话不存在。'))
      await expect(invoke(C.OPEN_BROWSER, a.event, 'removed')).rejects.toThrow('不存在')
      const pending = invoke(C.OPEN_BROWSER, a.event, 'a')
      owners.set('a', b.contents)
      await expect(pending).rejects.toThrow('属于其他窗口')
      b.close(); await expect(invoke(C.CONNECT_BROWSER_GUEST_HOST, b.event)).rejects.toThrow('完整应用窗口')
    } finally { windows.dispose() }
  })
  test('窗口切 Core 撤销旧 guest 请求，但保留仍在原 Core 的另一个窗口', async () => {
    const { windows, a, b, invoke } = harness()
    try {
      await invoke(C.CONNECT_BROWSER_GUEST_HOST, a.event); await invoke(C.CONNECT_BROWSER_GUEST_HOST, b.event)
      await invoke(C.OPEN_BROWSER, a.event, 'a'); await invoke(C.OPEN_BROWSER, b.event, 'b')
      windows.acceptsSession = sender => sender !== a.contents
      windows.onWindowCoreChanged(a.contents)
      expect(await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, a.event)).toEqual([])
      expect(windows.forWindow(a.contents).getState('a')).toBeNull()
      expect(windows.forWindow(b.contents).getState('b')?.tabs).toHaveLength(1)
    } finally { windows.dispose() }
  })
  test('会话交接重建本会话 guest，旧票据不可用，目标已有页保持原样', async () => {
    const { windows, a, b, owners, invoke } = harness()
    try {
      await invoke(C.CONNECT_BROWSER_GUEST_HOST, a.event); await invoke(C.CONNECT_BROWSER_GUEST_HOST, b.event)
      const page = await invoke<BrowserViewState>(C.OPEN_BROWSER, a.event, 'a')
      await invoke(C.OPEN_BROWSER, b.event, 'b')
      const [old] = await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, a.event)
      const [existing] = await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, b.event)
      owners.set('a', b.contents); windows.reconcileSessions()
      expect(windows.forTool('a')).toBe(windows.forWindow(b.contents))
      expect(windows.forTool('a').getState('a')?.activeTabId).toBe(page.activeTabId)
      expect(await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, a.event)).toEqual([])
      const moved = await invoke<BrowserGuestRequest[]>(C.GET_BROWSER_GUESTS, b.event)
      expect(moved).toContainEqual(existing!)
      expect(moved.find(guest => guest.sessionId === 'a')?.ticket).not.toBe(old?.ticket)
      await expect(invoke(C.BIND_BROWSER_GUEST, b.event, { ...old, guestId: 111 })).rejects.toThrow('denied')
    } finally { windows.dispose() }
  })
})
