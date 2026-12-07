import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { BrowserController } from './browser-controller'

const ax = { nodes: [{ backendDOMNodeId: 17, role: { value: 'button' }, name: { value: '确认' } }] }
async function fixture(tabId: string) {
  const contents = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, setWindowOpenHandler() {},
    debugger: Object.assign(new EventEmitter(), { attach() {}, sendCommand: async () => ({}) }),
  })
  const tab = { tabId, contents, state: {}, generation: 0, refs: new Map(), frameIds: new Set(), pendingNetworkRequestIds: new Set() }
  const session = { sessionId: 's', tabs: new Map([[tabId, tab]]) }
  const ctrl = new BrowserController() as unknown as {
    sessions: Map<string, typeof session>; installTabContents(s: typeof session, t: typeof tab, c: typeof contents): Promise<void>
    trace(): void; updateNavigationState(): void; cdp(): Promise<typeof ax>
    observeInternal(s: typeof session, t: typeof tab): Promise<{elements: {ref: string}[]}>
    resolveRef(t: typeof tab, ref: string): {backendNodeId: number}
  }
  ctrl.sessions.set('s', session)
  ctrl.trace = ctrl.updateNavigationState = () => {}
  ctrl.cdp = async () => ax
  await ctrl.installTabContents(session, tab, contents)
  return { ctrl, contents, tab, observe: async () => (await ctrl.observeInternal(session, tab)).elements[0]!.ref, resolve: (ref: string) => ctrl.resolveRef(tab, ref) }
}

test('子框架加载与 fragment 不丢弃原节点；重新观察、跨标签和主框架跨文档导航拒绝旧 ref', async () => {
  const a = await fixture('a'), b = await fixture('b')
  const ref = await a.observe()
  await b.observe()
  expect(() => b.resolve(ref)).toThrow('失效')
  a.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  a.contents.emit('did-start-loading')
  a.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  a.contents.emit('did-navigate-in-page')
  expect(a.resolve(ref).backendNodeId).toBe(17)
  const fresh = await a.observe()
  expect(() => a.resolve(ref)).toThrow('失效')
  a.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  expect(() => a.resolve(fresh)).toThrow('失效')
})

test('同名新按钮不接替已断连节点，原生 click 也不发给旧节点', async () => {
  const { ctrl, tab } = await fixture('a')
  const doc = {}
  class Button { isConnected = true; ownerDocument = doc; name = '确认'; clicks = 0; click() { this.clicks++ } }
  const old = new Button(), replacement = new Button()
  const internals = ctrl as unknown as {
    cdp(t: typeof tab, method: string, args: { backendNodeId?: number; functionDeclaration?: string }): Promise<unknown>
    dispatchSyntheticClick(t: typeof tab, target: {backendNodeId: number}, generation: number): Promise<boolean>
  }
  internals.cdp = async (_, method, args) => {
    if (method === 'DOM.resolveNode') { expect(args.backendNodeId).toBe(17); return { object: { objectId: 'old' } } }
    const fn = runInNewContext(`(${args.functionDeclaration})`, { HTMLElement: Button, document: doc })
    return { result: { value: fn.call(old) } }
  }
  old.isConnected = false
  expect(await internals.dispatchSyntheticClick(tab, {backendNodeId: 17}, 0)).toBe(false)
  expect([old.clicks, replacement.clicks]).toEqual([0, 0])
})

test('主文档提交后迟到的旧 AX tree 不发布 ref', async () => {
  const a = await fixture('a')
  a.ctrl.cdp = async () => { a.contents.emit('did-navigate'); return ax }
  await expect(a.observe()).rejects.toThrow('页面已变化')
})
