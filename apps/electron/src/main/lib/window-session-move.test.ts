import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { BrowserWindow, type WebContents } from 'electron'
import { IPC_CHANNELS as C, type WindowSessionNavigation, type MainWindowTabPayload, type PrepareWindowSessionMove, type AcceptWindowSessionMove, type WindowTabHandoffEvent } from '@profer/shared'
import { createStore } from 'jotai/vanilla'
import { handleWindowSessionNavigation, navigateWindowSession } from '../../renderer/lib/app-windows'
import { tabsAtom, activeTabIdAtom } from '../../renderer/atoms/tab-atoms'
import { coreTargetsAtom, coreSessionNavigationPhaseAtom } from '../../renderer/atoms/core-target-atoms'
import { currentCoreWindow } from './core-window-scope'

const generation = new Map<number, number>()
const target = new Map<number, string>()
mock.module('./core-target-service', () => ({
  initializeWindowCore: async () => {}, disposeWindowCore: () => {},
  listCoreTargets: () => ({ currentId: target.get(currentCoreWindow()!) ?? 'local', generation: generation.get(currentCoreWindow()!) ?? 0,
    targets: [{ id: 'local', status: 'connected', coreId: 'l' }, { id: 'remote', status: 'connected', coreId: 'r' }] }),
}))
const { registerMainAppWindow, focusWindowForSession, replyToWindowMove, moveSessionToThisWindow, reportWindowSessions, getMainWindowBootstrap, setLocalHandoffRestore, isWindowTabHandoffPending } = await import('./main-app-windows')
const allWindows = BrowserWindow.getAllWindows
let id = 7000
const windows: BrowserWindow[] = []
beforeEach(() => { BrowserWindow.getAllWindows = () => windows })
afterEach(() => {
  setLocalHandoffRestore(undefined)
  for (const w of windows.splice(0)) w.emit('closed')
  BrowserWindow.getAllWindows = allWindows
})
function makeWindow(primary: boolean) {
  let focused = 0
  const wc = Object.assign(new EventEmitter(), { id: ++id, isDestroyed: () => false, send: (channel: string, value: unknown) => { wc.emit(channel, value) } })
  const win = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false, isMinimized: () => false, show: () => {}, focus: () => { focused++ } }) as unknown as BrowserWindow
  windows.push(win)
  registerMainAppWindow(win, { isPrimary: primary })
  const session = { type: 'agent' as const, sessionId: 's' }
  const tab: MainWindowTabPayload = { ...session, id: 'tab', title: 'Title', draft: 'live text', draftHtml: '<p>live text</p>' }
  const commits: WindowTabHandoffEvent[] = []
  wc.on(C.WINDOW_TAB_HANDOFF, (event: WindowTabHandoffEvent) => commits.push(event))
  const navigation: WindowSessionNavigation['action'][] = []
  let present = false
  wc.on(C.WINDOW_SESSION_NAVIGATION, (req: WindowSessionNavigation) => {
    navigation.push(req.action)
    if (req.action === 'open-local') present = true
    replyToWindowMove(win.webContents, req.handoffId, present)
  })
  return { navigation, setPresent: (value: boolean) => { present = value }, wc: win.webContents, events: wc, commits, session, tab, focused: () => focused }
}
function pair(sourcePrimary = true) {
  const source = makeWindow(sourcePrimary), dest = makeWindow(!sourcePrimary)
  reportWindowSessions(source.wc, [source.session])
  reportWindowSessions(dest.wc, [])
  const prepare = (snapshot: unknown = { tab: source.tab }) => source.events.once(C.WINDOW_MOVE_PREPARE, ({ handoffId }: PrepareWindowSessionMove) => replyToWindowMove(source.wc, handoffId, snapshot))
  const move = () => moveSessionToThisWindow(dest.wc, source.session, () => false)
  return { source, dest, prepare, move }
}
for (const sourcePrimary of [true, false]) {
  test(`primary=${sourcePrimary}: focus and move to another existing window preserve latest source draft`, async () => {
    const {source,dest,prepare,move} = pair(sourcePrimary)
    source.setPresent(true)
    reportWindowSessions(source.wc, []) // stale negative in main's directory too
    expect(await focusWindowForSession(dest.wc, source.session, 'click', true)).toBe('other')
    expect(source.navigation).toEqual(['probe', 'activate'])
    expect(dest.navigation).toEqual([])
    reportWindowSessions(source.wc, [source.session])
    expect(source.focused()).toBe(1)
    let restored: WebContents | undefined
    setLocalHandoffRestore(wc => { restored = wc })
    prepare()
    dest.events.once(C.WINDOW_MOVE_ACCEPT, (request: AcceptWindowSessionMove) => {
      expect(request.tab).toEqual(source.tab)
      expect(request.core).toEqual({targetId:'local',coreId:'l',generation:0})
      expect(isWindowTabHandoffPending(dest.wc,'s')).toBe(true)
      expect(source.commits).toHaveLength(0)
      reportWindowSessions(dest.wc, [source.session])
      replyToWindowMove(dest.wc,request.handoffId,{ok:true})
    })
    source.events.once(C.WINDOW_TAB_HANDOFF, () => reportWindowSessions(source.wc, []))
    expect(await move()).toEqual({ok:true})
    expect(source.commits).toHaveLength(1)
    expect(source.commits[0]).toMatchObject({existingWindowMove:true, status:'committed',sourceGeneration:0,tab:source.tab})
    expect(isWindowTabHandoffPending(dest.wc,'s')).toBe(false)
    expect(restored).toBe(dest.wc)
  })
}

test('拒绝异窗回复与重复请求；目标否认或未实际注册不提交', async () => {
  const {source,dest,move,prepare} = pair()
  let ready!: (req: PrepareWindowSessionMove) => void
  const requested = new Promise<PrepareWindowSessionMove>(resolve => { ready = resolve })
  source.events.once(C.WINDOW_MOVE_PREPARE, ready)
  const moving = move(), {handoffId} = await requested
  expect(await focusWindowForSession(dest.wc,source.session,'during-move',true)).toBe('blocked')
  replyToWindowMove(dest.wc,handoffId,{tab:source.tab})
  expect(await move()).toMatchObject({ok:false,error:'会话正在移窗'})
  dest.events.once(C.WINDOW_MOVE_ACCEPT, ({handoffId}: AcceptWindowSessionMove) => replyToWindowMove(dest.wc,handoffId,{ok:false,error:'本地草稿冲突'}))
  replyToWindowMove(source.wc,handoffId,{tab:source.tab})
  expect(await moving).toEqual({ok:false,error:'本地草稿冲突'})
  prepare()
  dest.events.once(C.WINDOW_MOVE_ACCEPT, ({handoffId}: AcceptWindowSessionMove) => replyToWindowMove(dest.wc,handoffId,{ok:true}))
  expect(await move()).toMatchObject({ok:false,error:'目标窗口未确认会话归属'})
  expect(source.commits).toHaveLength(0)
})

test('单移子会话：保留父 ID，不传输或移除父标签', async () => {
  const {source,dest,move,prepare} = pair()
  const parent = {type:'agent' as const,sessionId:'parent'}
  reportWindowSessions(source.wc,[parent,source.session])
  prepare({tab:{...source.tab,parentSessionId:'parent'}})
  dest.events.once(C.WINDOW_MOVE_ACCEPT, (request: AcceptWindowSessionMove) => {
    expect(request.tab.parentSessionId).toBe('parent')
    reportWindowSessions(dest.wc,[source.session]); replyToWindowMove(dest.wc,request.handoffId,{ok:true})
  })
  source.events.once(C.WINDOW_TAB_HANDOFF, () => reportWindowSessions(source.wc, [parent]))
  expect(await move()).toEqual({ok:true}); expect(source.commits[0]?.tab.sessionId).toBe(source.session.sessionId)
})

test('无效父 ID、会话替换、超限草稿、生成中的 Chat 不发送到目标', async () => {
  const {source,dest,move,prepare} = pair()
  let accepts = 0
  dest.events.on(C.WINDOW_MOVE_ACCEPT, () => { accepts++ })
  for (const tab of [{...source.tab,parentSessionId:'x'.repeat(201)},{...source.tab,sessionId:'replaced'},{...source.tab,draft:'x'.repeat(100_001)}]) {
    prepare({tab}); expect((await move()).ok).toBe(false)
  }
  const chat = {type:'chat',sessionId:'c'}
  reportWindowSessions(source.wc,[chat])
  expect(await moveSessionToThisWindow(dest.wc,chat,()=>true)).toMatchObject({ok:false,error:'生成中的 Chat 暂不支持移窗'})
  expect(accepts).toBe(0)
  expect(source.commits).toHaveLength(0)
})

test('目标刷新或跨 generation 不提交；源退出后托管已取得的草稿', async () => {
  const {source,dest,move,prepare} = pair()
  prepare()
  dest.events.once(C.WINDOW_MOVE_ACCEPT, () => dest.events.emit('did-start-loading'))
  expect((await move()).ok).toBe(false)
  prepare()
  dest.events.once(C.WINDOW_MOVE_ACCEPT, ({handoffId}: AcceptWindowSessionMove) => {
    generation.set(dest.wc.id,17)
    replyToWindowMove(dest.wc,handoffId,{ok:true})
  })
  expect((await move()).ok).toBe(false)
  prepare()
  dest.events.once(C.WINDOW_MOVE_ACCEPT, () => source.events.emit('destroyed'))
  expect((await move()).ok).toBe(false)
  expect(source.commits).toHaveLength(0)
  expect(getMainWindowBootstrap(source.wc)?.recoverableHandoffs?.at(-1)?.tab).toEqual(source.tab)
})

test('路由不匹配、来源消失及多重归属时不猜测、不自动切换 Core', async () => {
  const {source,dest,move} = pair()
  target.set(dest.wc.id,'remote')
  expect((await move()).ok).toBe(false)
  await expect(focusWindowForSession(dest.wc,source.session,'cross-core',true)).rejects.toThrow()
  expect(source.navigation).toEqual([])
  target.delete(dest.wc.id)
  const another = makeWindow(false)
  reportWindowSessions(another.wc,[source.session])
  expect((await move()).ok).toBe(false)
  reportWindowSessions(another.wc,[])
  reportWindowSessions(source.wc,[])
  expect((await move()).ok).toBe(false)
  expect(source.commits).toHaveLength(0)
})

test('stale positive report cannot choose a closed tab; simultaneous navigations cannot both open locally', async () => {
  const a = makeWindow(true), b = makeWindow(false)
  reportWindowSessions(b.wc, [a.session])
  const first = focusWindowForSession(a.wc, a.session, 'first', true)
  expect(await focusWindowForSession(b.wc, b.session, 'second', true)).toBe('blocked')
  expect(await first).toBe('local')
  expect(b.navigation).toEqual(['probe'])
  expect(await focusWindowForSession(b.wc, b.session, 'retry', true)).toBe('other')
  expect(a.navigation).toEqual(['open-local', 'probe', 'activate'])
})

test('unconfirmed probe, including a crashed target, never authorizes local creation', async () => {
  const a = makeWindow(true), b = makeWindow(false)
  b.events.removeAllListeners(C.WINDOW_SESSION_NAVIGATION)
  b.events.once(C.WINDOW_SESSION_NAVIGATION, () => b.events.emit('render-process-gone'))
  await expect(focusWindowForSession(a.wc, a.session, 'click', true)).rejects.toThrow()
  expect(a.navigation).toEqual([])
})

test('two real renderer stores + registered main windows: owner-only click, then single local open after actual close', async () => {
  const sender = makeWindow(true), owner = makeWindow(false)
  const sourceStore = createStore(), ownerStore = createStore()
  const session = sender.session
  for (const [renderer, store] of [[sender, sourceStore], [owner, ownerStore]] as const) {
    store.set(coreSessionNavigationPhaseAtom,'ready')
    store.set(coreTargetsAtom,{ currentId:'local',generation:0,targets:[{id:'local',name:'Local',kind:'local',coreId:'l',status:'connected'}] })
    renderer.events.removeAllListeners(C.WINDOW_SESSION_NAVIGATION)
    renderer.events.on(C.WINDOW_SESSION_NAVIGATION,(request: WindowSessionNavigation) => {
      replyToWindowMove(renderer.wc,request.handoffId,handleWindowSessionNavigation(store,request,()=>{}))
    })
  }
  ownerStore.set(tabsAtom,[{...session,id:'inactive-owner-tab',title:'Owner'}, {type:'chat',id:'different',sessionId:'different',title:'Different'}])
  ownerStore.set(activeTabIdAtom,'different')
  const previous = globalThis.window
  globalThis.window = {electronAPI:{focusSessionWindow:(s: unknown,id: string,focusOther: boolean)=>focusWindowForSession(sender.wc,s,id,focusOther)}} as unknown as Window & typeof globalThis
  let localOpens = 0
  try {
    const click = () => navigateWindowSession(sourceStore,session,() => {
      localOpens++
      sourceStore.set(tabsAtom,[{...session,id:'local-tab',title:'Local'}])
    })
    expect(await click()).toBe('other')
    expect(ownerStore.get(activeTabIdAtom)).toBe('inactive-owner-tab')
    expect(owner.focused()).toBe(1)
    expect(sourceStore.get(tabsAtom).filter(tab=>tab.sessionId===session.sessionId)).toHaveLength(0)
    expect(localOpens).toBe(0)
    ownerStore.set(tabsAtom,[])
    expect(await click()).toBe('local')
    expect(localOpens).toBe(1)
  } finally { globalThis.window = previous }
})

test('stale/in-flight owner response after a Core generation change is not permission to open', async () => {
  const a = makeWindow(true), b = makeWindow(false)
  b.events.removeAllListeners(C.WINDOW_SESSION_NAVIGATION)
  b.events.once(C.WINDOW_SESSION_NAVIGATION,(request: WindowSessionNavigation) => {
    generation.set(b.wc.id,1)
    replyToWindowMove(b.wc,request.handoffId,false)
  })
  await expect(focusWindowForSession(a.wc,a.session,'click',true)).rejects.toThrow()
  expect(a.navigation).toEqual([])
})
