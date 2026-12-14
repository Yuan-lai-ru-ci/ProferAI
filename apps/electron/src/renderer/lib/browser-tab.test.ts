import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { BrowserViewState } from '@profer/shared'
import { activeTabIdAtom, reorderTabs, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import { agentSidePanelOpenAtom, agentSidePanelWidthAtom, currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { tabGroupsAtom } from '@/atoms/tab-group-atoms'
import { panelVisibilityAtom, windowWidthAtom } from '@/atoms/panel-layout-atoms'
import { changeWorkSurface, rightWorkspaceSelectionAtom, selectRightWorkspace } from './right-workspace'
import { captureBrowserOpenIntent, publishBrowserState, openBrowserTabManually, planBrowserTabReconcile, selectAgentBrowserPageToReveal } from './browser-tab'

const agentTab = (id: string): TabItem => ({ id, type: 'agent', sessionId: id, title: id })

function state(partial: Partial<BrowserViewState> & Pick<BrowserViewState, 'sessionId' | 'activeTabId' | 'tabs'>): BrowserViewState {
  return {
    executionSource: null,
    url: '',
    title: '',
    localFile: null,
    loading: false,
    visible: true,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    trace: [],
    activity: null,
    translated: false,
    loadError: null,
    agentTabId: null,
    ...partial,
  } as BrowserViewState
}

const page = (tabId: string, title: string) => ({
  tabId,
  url: `https://example.com/${tabId}`,
  title,
  localFile: null,
  loading: false,
  zoomFactor: 1,
  openedByAgent: false,
})

const agentActivity = (tabId: string, action: 'navigate' | 'tab' = 'navigate') => ({
  id: 'trace-1',
  action,
  summary: '正在打开',
  at: 1,
  success: true,
  status: 'dispatched' as const,
  tabId,
  domain: 'example.com',
  executionSource: 'user' as const,
})

// 模拟主进程先发状态推送，再返回用户打开操作的 IPC 结果。
function openFromUser(store: ReturnType<typeof createStore>, snapshot: BrowserViewState): void {
  const intent = captureBrowserOpenIntent(store, snapshot.sessionId)
  publishBrowserState(store, snapshot)
  openBrowserTabManually(store, snapshot.sessionId, snapshot, undefined, intent)
}

test('首次推送：每个浏览器页只注册一次，默认归右侧工作区', () => {
  const tabs = [agentTab('s1')]
  const next = planBrowserTabReconcile(tabs, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  }))
  const browserTabs = next.filter((t) => t.type === 'browser')
  expect(browserTabs.map((t) => t.browserTabId)).toEqual(['t1', 't2'])
  expect(browserTabs[0]?.sessionId).toBe('s1')
  expect(browserTabs[0]?.title).toBe('页面一')
  expect(browserTabs.every(tab => tab.workSurface === 'right')).toBe(true)
})

test('页面被关闭时移除对应顶栏 Tab，保留其他页', () => {
  const tabs = [agentTab('s1')]
  let next = planBrowserTabReconcile(tabs, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  }))
  next = planBrowserTabReconcile(next, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一')],
  }))
  expect(next.filter((t) => t.type === 'browser').map((t) => t.browserTabId)).toEqual(['t1'])
})

test('会话销毁（tabs 为空）时移除全部浏览器 Tab', () => {
  const tabs = [agentTab('s1')]
  let next = planBrowserTabReconcile(tabs, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一')],
  }))
  next = planBrowserTabReconcile(next, 's1', state({
    sessionId: 's1',
    activeTabId: '',
    tabs: [],
  }))
  expect(next.some((t) => t.type === 'browser' && t.sessionId === 's1')).toBe(false)
  expect(next.some((t) => t.id === 's1')).toBe(true)
})

test('同一状态推送新增真实网页，同时同步标题并移除已关闭网页', () => {
  const tabs = [agentTab('s1')]
  let next = planBrowserTabReconcile(tabs, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '旧标题'), page('closed', '已关闭')],
  }))
  next = planBrowserTabReconcile(next, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '新标题'), page('t2', '页面二')],
  }))
  const browserTabs = next.filter((t) => t.type === 'browser')
  expect(browserTabs.map((t) => t.browserTabId)).toEqual(['t1', 't2'])
  expect(browserTabs[0]?.title).toBe('新标题')
})

test('无变化时返回引用相同的数组', () => {
  const tabs = [agentTab('s1')]
  const next = planBrowserTabReconcile(tabs, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一')],
  }))
  const again = planBrowserTabReconcile(next, 's1', state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一')],
  }))
  expect(again).toBe(next)
})

test('自动展示只认 Agent 工作页的 navigate/tab 活动', () => {
  const base = state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
  })
  expect(selectAgentBrowserPageToReveal({ ...base, activity: agentActivity('t1') })).toBe('t1')
  expect(selectAgentBrowserPageToReveal({ ...base, activity: agentActivity('t2') })).toBeNull()
  expect(selectAgentBrowserPageToReveal({ ...base, activity: agentActivity('t1', 'tab') })).toBe('t1')
  expect(selectAgentBrowserPageToReveal({ ...base, activity: { ...agentActivity('t1'), action: 'observe' } })).toBeNull()
  expect(selectAgentBrowserPageToReveal({ ...base, activity: null })).toBeNull()
  expect(selectAgentBrowserPageToReveal({ ...base, agentTabId: null, activity: agentActivity('t1') })).toBeNull()
  expect(selectAgentBrowserPageToReveal({
    ...base,
    activity: agentActivity('t1'),
    tabs: [page('t1', '用户页')],
  })).toBeNull()
})

test('Given Agent 首次推送 When 用户未打开浏览器 Then 右栏打开工作页且主区焦点不变', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  store.set(windowWidthAtom, 1600)
  store.set(panelVisibilityAtom, { filePanel: false })
  const initial = state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
  })
  // 初始建页广播本身不展示；真正的 navigate 推送才把右栏顶出来。
  publishBrowserState(store, initial)
  expect(store.get(agentSidePanelOpenAtom)).toBe(false)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  publishBrowserState(store, { ...initial, activity: agentActivity('t1'), loading: true })
  expect(store.get(tabsAtom).filter(tab => tab.type === 'browser').map(tab => tab.browserTabId)).toEqual(['t1'])
  expect(store.get(activeTabIdAtom)).toBe('s1')
  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(agentSidePanelOpenAtom)).toBe(true)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe('__browser__:s1:t1')
  // 自动打开浏览器时右栏扩到与对话区等宽（1600 − 左栏 300 − 12 留白 − 1 分隔线 → 644）
  expect(store.get(agentSidePanelWidthAtom)).toBe(644)
  // 接管/交还也会推送状态；用户收起后同一工作页不能借旧 activity 再次展开。
  store.set(agentSidePanelOpenAtom, false)
  for (const manualControlTabId of ['t1', null]) {
    publishBrowserState(store, { ...initial, manualControlTabId, activity: agentActivity('t1') })
    expect(store.get(agentSidePanelOpenAtom)).toBe(false)
    expect(store.get(activeTabIdAtom)).toBe('s1')
  }
})

test('右栏拖宽只影响当前会话，切回后恢复各自宽度', () => {
  const store = createStore()
  store.set(currentAgentSessionIdAtom, 'width-a')
  const initial = store.get(agentSidePanelWidthAtom)
  store.set(agentSidePanelWidthAtom, 820)
  store.set(currentAgentSessionIdAtom, 'width-b')
  expect(store.get(agentSidePanelWidthAtom)).toBe(initial)
  store.set(agentSidePanelWidthAtom, 460)
  store.set(currentAgentSessionIdAtom, 'width-a')
  expect(store.get(agentSidePanelWidthAtom)).toBe(820)
  store.set(currentAgentSessionIdAtom, 'width-b')
  expect(store.get(agentSidePanelWidthAtom)).toBe(460)
})

test('Given 用户已把右栏拖得更宽 When Agent 自动展示网页 Then 不缩回等宽', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  store.set(agentSidePanelWidthAtom, 900)
  store.set(windowWidthAtom, 1600)
  store.set(panelVisibilityAtom, { filePanel: false })
  publishBrowserState(store, state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
    activity: agentActivity('t1'),
  }))
  expect(store.get(agentSidePanelOpenAtom)).toBe(true)
  expect(store.get(agentSidePanelWidthAtom)).toBe(900)
})

test('同一 Agent 页后续推送不抢回用户主动选回的文件视图', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  store.set(windowWidthAtom, 1600)
  store.set(panelVisibilityAtom, { filePanel: false })
  const initial = state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
  })
  publishBrowserState(store, { ...initial, activity: agentActivity('t1') })
  expect(store.get(agentSidePanelOpenAtom)).toBe(true)
  selectRightWorkspace(store, null)
  // 同一页后续导航不再反复顶右栏；用户已经主动退回文件视图。
  publishBrowserState(store, { ...initial, activity: agentActivity('t1', 'tab'), tabs: [{ ...initial.tabs[0]!, title: '刷新后的标题' }] })
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(store.get(agentSidePanelOpenAtom)).toBe(true)
})

test('恢复快照（非实时推送）不自动打开右栏', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  publishBrowserState(store, state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
    activity: agentActivity('t1'),
  }), false)
  expect(store.get(tabsAtom).filter(tab => tab.type === 'browser').map(tab => tab.browserTabId)).toEqual(['t1'])
  expect(store.get(agentSidePanelOpenAtom)).toBe(false)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})

test('只读活动不自动打开侧栏', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  publishBrowserState(store, state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '工作页'), openedByAgent: true }],
    activity: { ...agentActivity('t1'), action: 'observe' },
  }))
  expect(store.get(agentSidePanelOpenAtom)).toBe(false)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})

test('已有浏览器页重排后再次同步状态不会重新建立已解散的组合', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [])
  const browserState = state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一')],
  })

  openFromUser(store, browserState)
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [{ leftTabId: 's1', rightTabId: '__browser__:s1:t1', focusedTabId: 's1' }])

  store.set(tabGroupsAtom, [])
  const tabs = store.get(tabsAtom)
  const reordered = reorderTabs(tabs, tabs.findIndex((tab) => tab.id === 's1'), tabs.findIndex((tab) => tab.browserTabId === 't1'))
  store.set(tabsAtom, reordered)
  publishBrowserState(store, browserState)

  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(tabsAtom)).toBe(reordered)
  expect(reordered.filter((tab) => tab.sessionId === 's1').map((tab) => tab.id)).toEqual(['__browser__:s1:t1', 's1'])
  expect(store.get(activeTabIdAtom)).toBe('s1')

  // 后续登记新页，不挪动已有页签或重新建组。
  publishBrowserState(store, state({
    sessionId: 's1',
    activeTabId: 't1',
    agentTabId: 't2',
    tabs: [page('t1', '更新标题'), page('t2', '页面二')],
  }))
  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(tabsAtom).find((tab) => tab.browserTabId === 't1')?.title).toBe('更新标题')
  expect(store.get(tabsAtom).filter(tab => tab.sessionId === 's1').map(tab => tab.id)).toEqual(['__browser__:s1:t1', 's1', '__browser__:s1:t2'])
})

test('切回会话恢复真实页签，重复推送不重复创建或改变布局', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const browserState = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '页面一')] })

  publishBrowserState(store, browserState)
  const restored = store.get(tabsAtom)
  expect(restored.filter((tab) => tab.sessionId === 's1').map((tab) => tab.id)).toEqual(['s1', '__browser__:s1:t1'])
  expect(store.get(tabGroupsAtom)).toEqual([])
  publishBrowserState(store, browserState)
  expect(store.get(tabsAtom)).toBe(restored)
  expect(store.get(tabGroupsAtom)).toEqual([])
})

test('页面内新开并激活的页接管原分屏栏，不抢正在看的会话', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [])

  const first = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '页面一')] })
openFromUser(store, first)
  changeWorkSurface(store, '__browser__:s1:t1', 'main')
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t1',
    focusedTabId: 's1',
  }])

  const next = state({
    sessionId: 's1',
    activeTabId: 't2',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  })
  publishBrowserState(store, next)

  expect(store.get(tabGroupsAtom)).toEqual([{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t2',
    focusedTabId: 's1',
  }])
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('页面内新页接管时，如果原浏览器页是焦点成员，焦点跟到新页', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, '__browser__:s1:t1')
  store.set(tabGroupsAtom, [{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t1',
    focusedTabId: '__browser__:s1:t1',
  }])

  const first = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '页面一')] })
openFromUser(store, first)
  changeWorkSurface(store, '__browser__:s1:t1', 'main')
  // 用户显式打开补齐 t1 顶栏 Tab；组合与激活状态保持不变
  store.set(tabGroupsAtom, [{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t1',
    focusedTabId: '__browser__:s1:t1',
  }])
  store.set(activeTabIdAtom, '__browser__:s1:t1')

  const next = state({
    sessionId: 's1',
    activeTabId: 't2',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  })
  publishBrowserState(store, next)

  expect(store.get(tabGroupsAtom)).toEqual([{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t2',
    focusedTabId: '__browser__:s1:t2',
  }])
  expect(store.get(activeTabIdAtom)).toBe('__browser__:s1:t2')
})

test('切到已有页不接管分屏栏，保留用户主动选择的页', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t1',
    focusedTabId: 's1',
  }])

  const first = state({
    sessionId: 's1',
    activeTabId: 't1',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  })
  openFromUser(store, first)
  store.set(activeTabIdAtom, 's1')
  const next = state({
    sessionId: 's1',
    activeTabId: 't2',
    tabs: [page('t1', '页面一'), page('t2', '页面二')],
  })
  publishBrowserState(store, next)

  expect(store.get(tabGroupsAtom)).toEqual([{
    leftTabId: 's1',
    rightTabId: '__browser__:s1:t1',
    focusedTabId: 's1',
  }])
})

test('Given 用户从可见分屏选择后台页 When 异步结果返回 Then 替换原栏并保留对话焦点', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const first = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '用户页'), page('t2', '后台页')] })
  openFromUser(store, first)
  store.set(activeTabIdAtom, 's1')
  store.set(tabGroupsAtom, [{ leftTabId: 's1', rightTabId: '__browser__:s1:t1', focusedTabId: 's1' }])
  const intent = captureBrowserOpenIntent(store, 's1', 't1')
  openBrowserTabManually(store, 's1', { ...first, activeTabId: 't2' }, 't2', intent)
  expect(store.get(activeTabIdAtom)).toBe('s1')
  expect(store.get(tabGroupsAtom)).toEqual([{ leftTabId: 's1', rightTabId: '__browser__:s1:t2', focusedTabId: 's1' }])
})

test('Given 用户发起打开后切到另一页 When 旧结果返回 Then 不重新激活或创建旧会话页签', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1'), { id: 'preview', type: 'preview', sessionId: 's1', title: '文件' }])
  store.set(activeTabIdAtom, 's1')
  const intent = captureBrowserOpenIntent(store, 's1')
  store.set(activeTabIdAtom, 'preview')
  const before = store.get(tabsAtom)
  openBrowserTabManually(store, 's1', state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '迟到页面')] }), undefined, intent)
  expect(store.get(activeTabIdAtom)).toBe('preview')
  expect(store.get(tabsAtom)).toBe(before)
})

test('Given 主进程推送先接管了新建页 When 手动打开结果稍后返回 Then 不因旧面板卸载丢失正常操作', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const first = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '原页')] })
  openFromUser(store, first)
  const intent = captureBrowserOpenIntent(store, 's1', 't1')
  const next = state({ sessionId: 's1', activeTabId: 't2', tabs: [page('t1', '原页'), page('t2', '新页')] })
publishBrowserState(store, next)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe('__browser__:s1:t2')
  expect(store.get(activeTabIdAtom)).toBe('s1')
  openBrowserTabManually(store, 's1', next, 't2', intent)
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe('__browser__:s1:t2')
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('Given 用户已切换到其他会话或模式 When 旧打开结果返回 Then 不抢回浏览器', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1'), agentTab('s2')])
  store.set(activeTabIdAtom, 's1')
  const intent = captureBrowserOpenIntent(store, 's1')
  store.set(currentAgentSessionIdAtom, 's2')
  store.set(activeTabIdAtom, 's2')
  openBrowserTabManually(store, 's1', state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '旧页')] }), 't1', intent)
  expect(store.get(activeTabIdAtom)).toBe('s2')
  expect(store.get(tabsAtom).some(tab => tab.type === 'browser')).toBe(false)
})

test('Given 用户从浏览器切到规划中心 When 旧手动结果不抢焦点，实时推送仍登记实际网页', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const intent = captureBrowserOpenIntent(store, 's1')
  store.set(activeViewAtom, 'planning')
  const before = store.get(tabsAtom)
  const next = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '后台页')] })
  openBrowserTabManually(store, 's1', next, 't1', intent)
  expect(store.get(tabsAtom)).toBe(before)
  publishBrowserState(store, next)
  expect(store.get(tabsAtom).some(tab => tab.browserTabId === 't1')).toBe(true)
  expect(store.get(activeViewAtom)).toBe('planning')
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('用户手动分屏后 Agent 新建或切换工作页保留原组合；解散后导航或刷新也不重建', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const first = state({ sessionId: 's1', activeTabId: 't1', agentTabId: 't1', tabs: [page('t1', '一')] })
  publishBrowserState(store, first)
  const groups = [{ leftTabId: 's1', rightTabId: '__browser__:s1:t1', focusedTabId: 's1' }]
  store.set(tabGroupsAtom, groups)
  const next = { ...first, agentTabId: 't2', tabs: [...first.tabs, { ...page('t2', '二'), openedByAgent: true }] }
  publishBrowserState(store, next)
  expect(store.get(tabGroupsAtom)).toBe(groups)
  expect(store.get(tabsAtom).filter(tab => tab.type === 'browser').map(tab => tab.browserTabId)).toEqual(['t1', 't2'])
  store.set(tabGroupsAtom, [])
  publishBrowserState(store, { ...next, tabs: [first.tabs[0]!, { ...next.tabs[1]!, title: '刷新后的网页' }] })
  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('非当前会话新增工作页也登记到它自己的顶栏，不切走用户正在看的会话', () => {
  const store = createStore()
  store.set(tabsAtom, [agentTab('s1'), agentTab('s2')])
  store.set(activeTabIdAtom, 's1')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(agentSidePanelOpenAtom, false)
  publishBrowserState(store, state({
    sessionId: 's2',
    activeTabId: 't1',
    agentTabId: 't1',
    tabs: [{ ...page('t1', '二'), openedByAgent: true }],
    activity: agentActivity('t1'),
  }))
  expect(store.get(tabsAtom).find(tab => tab.browserTabId === 't1')?.sessionId).toBe('s2')
  expect(store.get(currentAgentSessionIdAtom)).toBe('s1')
  expect(store.get(activeTabIdAtom)).toBe('s1')
  expect(store.get(agentSidePanelOpenAtom)).toBe(false)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(store.get(tabGroupsAtom)).toEqual([])
})

test('正在看的页被关闭时回到会话，不留下空白内容区', () => {
  const store = createStore()
  store.set(tabsAtom, [agentTab('s1')])
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
store.set(windowWidthAtom, 600)
  store.set(panelVisibilityAtom, { filePanel: false })
  openFromUser(store, state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '一')] }))
  expect(store.get(activeTabIdAtom)).toBe('__browser__:s1:t1')
  publishBrowserState(store, state({ sessionId: 's1', activeTabId: '', tabs: [] }))
  expect(store.get(activeTabIdAtom)).toBe('s1')
  expect(store.get(tabsAtom).some(tab => tab.type === 'browser')).toBe(false)
})

test('用户打开网页的回包晚于关页推送时，不重建页签或抢焦点', () => {
  const store = createStore()
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  const intent = captureBrowserOpenIntent(store, 's1')
  const first = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '网页')] })
  publishBrowserState(store, first)
  publishBrowserState(store, { ...first, activeTabId: '', tabs: [] })
  openBrowserTabManually(store, 's1', first, 't1', intent)
  expect(store.get(tabsAtom).some(tab => tab.type === 'browser')).toBe(false)
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('交接时源窗口的清空推送不影响目标窗口已恢复的同会话页签或焦点', () => {
  const source = createStore(), destination = createStore()
  const snapshot = state({ sessionId: 's1', activeTabId: 'a', tabs: [page('a', '原网页')] })
  for (const store of [source, destination]) {
    store.set(tabsAtom, [agentTab('s1')])
    store.set(activeTabIdAtom, 's1')
    store.set(currentAgentSessionIdAtom, 's1')
    store.set(appModeAtom, 'agent')
    openFromUser(store, snapshot)
  }
  const destinationTabs = destination.get(tabsAtom)
  publishBrowserState(source, { ...snapshot, activeTabId: '', tabs: [] })
  expect(source.get(activeTabIdAtom)).toBe('s1')
  expect(source.get(browserStateMapAtom).size).toBe(0)
  // 合并后的右栏模型：手动打开的浏览器页落在右栏选中，不改动顶栏激活页。
  expect(destination.get(rightWorkspaceSelectionAtom)?.id).toBe('__browser__:s1:a')
  expect(destination.get(tabsAtom)).toBe(destinationTabs)
  expect(destination.get(browserStateMapAtom).get('s1')).toBe(snapshot)
})

test('用户收起右栏或 Core generation 变化后，旧手动打开结果不能重新展开', () => {
  const store = createStore()
  store.set(tabsAtom, [agentTab('s1')])
  store.set(activeTabIdAtom, 's1')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 1200)
  store.set(panelVisibilityAtom, { filePanel: true })
  // 预挂载持久 atom：首次订阅会触发 hydration 回写，避免它混入意图代次或在断言前抹掉测试值。
  const unmountPanel = store.sub(agentSidePanelOpenAtom, () => {})
  store.set(agentSidePanelOpenAtom, true)
  const initialCore = store.get(coreTargetsAtom)
  const snapshot = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '网页')] })
  const intent = captureBrowserOpenIntent(store, 's1')
  try {
    store.set(agentSidePanelOpenAtom, false)
    publishBrowserState(store, snapshot)
    openBrowserTabManually(store, 's1', snapshot, undefined, intent)
    expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
    expect(store.get(agentSidePanelOpenAtom)).toBe(false)
    store.set(agentSidePanelOpenAtom, true)
    store.set(coreTargetsAtom, { ...initialCore, generation: initialCore.generation + 1 })
    openBrowserTabManually(store, 's1', snapshot, undefined, intent)
    expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
    expect(store.get(activeTabIdAtom)).toBe('s1')
  } finally {
    store.set(coreTargetsAtom, initialCore)
    unmountPanel()
  }
})

test('异步打开期间切到别的会话再回来，也不应用旧打开意图', () => {
  const store = createStore()
  store.set(tabsAtom, [agentTab('s1'), agentTab('s2')])
  store.set(activeTabIdAtom, 's1')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  const snapshot = state({ sessionId: 's1', activeTabId: 't1', tabs: [page('t1', '网页')] })
  const intent = captureBrowserOpenIntent(store, 's1')
  store.set(currentAgentSessionIdAtom, 's2')
  store.set(currentAgentSessionIdAtom, 's1')
  publishBrowserState(store, snapshot)
  openBrowserTabManually(store, 's1', snapshot, undefined, intent)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
})
