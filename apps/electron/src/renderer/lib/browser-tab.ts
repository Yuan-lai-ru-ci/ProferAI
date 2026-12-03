/**
 * Browser Tab — 受管浏览器的工作页登记与展示路由
 *
 * 浏览器内部标签（每个网页）与顶栏 Tab 一一对应：`__browser__:${sessionId}:${tabId}`。
 * - reconcile：以主进程推送的 BrowserViewState 为准，增删/改标题同步工作页；
 *   主进程会话销毁（state.tabs 为空）时该会话全部浏览器 Tab 消失。
 * - Agent 的真实网页始终有独立页签；页签同步与焦点、分屏互不绑定。
 * - 用户点击已有可见页的新窗口链接时，新页可沿用原栏；关闭页签关闭实际网页。
 */

import type { useStore } from 'jotai'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import {
  activeTabIdAtom,
  createBrowserTabId,
  closeTab,
  tabMruAtom,
  isBrowserTab,
  openTab,
  sidebarCollapsedAtom,
  tabsAtom,
  type TabItem,
} from '@/atoms/tab-atoms'
import { findTabGroup, groupPaneCount, groupTabIds, planReplaceGroupMember, tabGroupsAtom } from '@/atoms/tab-group-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { activeViewAtom } from '@/atoms/active-view'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { agentSidePanelOpenAtom, agentSidePanelWidthAtom, currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { windowWidthAtom } from '@/atoms/panel-layout-atoms'
import { leftSidebarWidthAtom, leftSidebarOccupiedWidth } from '@/atoms/sidebar-atoms'
import { equalSplitRightPanelWidth } from '@/lib/panel-layout'
import type { BrowserViewState } from '@profer/shared'

import { changeWorkSurface, forgetRightWorkTabs, isWorkTabVisible, rightWorkspaceSelectionAtom, selectRightWorkspace, showRightWorkTab, workSurfacesUncoveredAtom } from '@/lib/right-workspace'

/** Jotai store 类型（从 useStore 推导，避免直接 import 内部 Store 类型） */
type JotaiStore = ReturnType<typeof useStore>

/**
 * 浏览器 Tab 同步（纯函数）：按主进程状态增删顶栏 Tab、同步标题。
 *
 * @returns 同步后的 tabs（无变化时返回原数组引用）
 */
export function planBrowserTabReconcile(
  tabs: readonly TabItem[],
  sessionId: string,
  state: BrowserViewState,
): TabItem[] {
  const desired = new Map(state.tabs.map((tab) => [createBrowserTabId(sessionId, tab.tabId), tab]))
  let next = tabs.filter((tab) => {
    if (!isBrowserTab(tab) || tab.sessionId !== sessionId) return true
    return !!tab.browserTabId && desired.has(tab.id)
  })
  let changed = next.length !== tabs.length

  const existingIds = new Set(next.map((tab) => tab.id))
  for (const page of state.tabs) {
    const topId = createBrowserTabId(sessionId, page.tabId)
    const title = page.title || '新建标签页'
    if (existingIds.has(topId)) {
      const current = next.find((tab) => tab.id === topId)
      if (current && current.title !== title) {
        next = next.map((tab) => (tab.id === topId ? { ...tab, title } : tab))
        changed = true
      }
      continue
    }
    next = openTab(next, {
      type: 'browser',
      sessionId,
      title,
      browserTabId: page.tabId,
      workSurface: 'right',
    }).tabs
    changed = true
  }
  return changed ? next : (tabs as TabItem[])
}

function reconcileBrowserTabs(store: JotaiStore, state: BrowserViewState): void {
  const tabs = store.get(tabsAtom)
  const next = planBrowserTabReconcile(tabs, state.sessionId, state)
  if (next === tabs) return
  const live = new Set(next.map(tab => tab.id))
  forgetRightWorkTabs(store, tabs.filter(tab => tab.workSurface === 'right' && !live.has(tab.id)).map(tab => tab.id))
  store.set(tabsAtom, next)
  const activeId = store.get(activeTabIdAtom)
  const removed = tabs.find(tab => tab.id === activeId && isBrowserTab(tab) && tab.sessionId === state.sessionId)
  if (removed && !next.some(tab => tab.id === activeId)) {
    // 正在看的页被关闭时不能留一个悬空的 activeId；优先回到用户原本看到的另一栏。
    const otherPane = groupTabIds(findTabGroup(store.get(tabGroupsAtom), activeId)).find(id => next.some(tab => tab.id === id))
    const fallback = otherPane ?? next.find(tab => tab.id === state.sessionId)?.id
      ?? closeTab([...next, removed], activeId, removed.id, store.get(tabMruAtom)).activeTabId
    store.set(activeTabIdAtom, fallback)
  }
  // 手动打开的回包早于推送时：这一页刚登记完成，补上当初挂起的聚焦。
  const pending = pendingManualFocus.get(store)
  if (pending?.size) {
    for (const [tabId, entry] of [...pending]) {
      if (!store.get(tabsAtom).some(tab => tab.id === tabId)) continue
      pending.delete(tabId)
      if (Date.now() > entry.expiresAt) continue
      focusOpenedPage(store, tabId, entry.intent)
    }
  }
}

/**
 * 浏览器页内打开新页（target=_blank / 新建标签）时，让新页接管原来的分屏栏。
 *
 * 主进程会新建并激活内部页；顶栏对应会多出一个页签。如果不跟随，原顶栏页会变成
 * “激活此页面”占位，用户点了链接反而看不到新页面。这里只在“新页确实是旧状态里
 * 没有的页”时触发；用户切到已有页仍走顶栏 Tab 的正常语义。
 */
function followReplacedBrowserPage(
  store: JotaiStore,
  state: BrowserViewState,
  previousState: BrowserViewState | null,
): void {
  if (!previousState || previousState.sessionId !== state.sessionId) return
  if (!previousState.activeTabId || !state.activeTabId) return
  if (previousState.activeTabId === state.activeTabId) return
  if (previousState.tabs.some((tab) => tab.tabId === state.activeTabId)) return

  const previousTopTabId = createBrowserTabId(state.sessionId, previousState.activeTabId)
  const nextTopTabId = createBrowserTabId(state.sessionId, state.activeTabId)
  const tabs = store.get(tabsAtom)
  // 原页/新页任一不在顶栏（用户已关闭，或 reconcile 尚未落定）时不改布局。
  const previous = tabs.find(tab => tab.id === previousTopTabId)
  const next = tabs.find(tab => tab.id === nextTopTabId)
  if (!previous || !next) return
  if (previous.workSurface === 'right') {
    showRightWorkTab(store, next)
    return
  }
  changeWorkSurface(store, next.id, 'main')
  const groups = store.get(tabGroupsAtom)
  const activeTabId = store.get(activeTabIdAtom)
  const plan = planReplaceGroupMember({ groups, previousTabId: previousTopTabId, nextTabId: nextTopTabId, activeTabId })
  if (!plan) return
  if (plan.groups !== groups) store.set(tabGroupsAtom, plan.groups)
  if (plan.activeTabId !== activeTabId) store.set(activeTabIdAtom, plan.activeTabId)
}

/** 只有当前可见的用户页内新窗口链接可以接管原栏；Agent 新页只登记工作页。 */
function shouldFollowNewDisplayPage(store: JotaiStore, state: BrowserViewState, previousState: BrowserViewState | null): boolean {
  if (!previousState || previousState.sessionId !== state.sessionId) return false
  if (!previousState.activeTabId || previousState.activeTabId === state.activeTabId) return false
  if (previousState.tabs.some((tab) => tab.tabId === state.activeTabId)) return false
  const newPage = state.tabs.find((tab) => tab.tabId === state.activeTabId)
  if (!newPage || newPage.openedByAgent) return false
  const previousTopId = createBrowserTabId(state.sessionId, previousState.activeTabId)
  return isWorkTabVisible(store, previousTopId)
}

/**
 * 本次推送是否产生了「Agent 真的开始展示网页」的信号。
 * 只读动作（observe / wait / screenshot / script 等）不打开面板；
 * navigate / tab 才是用户需要看到的浏览器工作。
 */
export function selectAgentBrowserPageToReveal(
  state: Pick<BrowserViewState, 'agentTabId' | 'tabs' | 'activity'>,
): string | null {
  const agentTabId = state.agentTabId
  if (!agentTabId) return null
  const page = state.tabs.find((tab) => tab.tabId === agentTabId)
  if (!page?.openedByAgent) return null
  const action = state.activity?.action
  if (action !== 'navigate' && action !== 'tab') return null
  // 用户页的导航也可能排在最近活动里；只有活动就发生在 Agent 工作页上才展示。
  if (state.activity?.tabId !== agentTabId) return null
  return agentTabId
}

/** 已经展示过的 Agent 页：用户随后收起右栏后，同一页的后续导航不反复抢回来。 */
const revealedAgentBrowserTabs = new WeakMap<JotaiStore, Set<string>>()

function revealedTabsFor(store: JotaiStore): Set<string> {
  let set = revealedAgentBrowserTabs.get(store)
  if (!set) {
    set = new Set()
    revealedAgentBrowserTabs.set(store, set)
  }
  return set
}

/**
 * Agent 自动展示网页时，把右栏从“文件面板宽度”扩到与对话区等宽。
 *
 * 只放大不缩小：用户已经拖得更宽就保持；窗口不够（组合两栏 / 小窗口）时由
 * equalSplitRightPanelWidth 收回预算上限，仍优先保住主区最小宽。
 */
function widenRightPanelForBrowser(store: JotaiStore): void {
  const windowWidth = store.get(windowWidthAtom)
  if (!(windowWidth > 0)) return
  const sidebarWidth = leftSidebarOccupiedWidth(store.get(sidebarCollapsedAtom), store.get(leftSidebarWidthAtom))
  const group = findTabGroup(store.get(tabGroupsAtom), store.get(activeTabIdAtom))
  const target = equalSplitRightPanelWidth(windowWidth, sidebarWidth, groupPaneCount(group))
  if (store.get(agentSidePanelWidthAtom) < target) store.set(agentSidePanelWidthAtom, target)
}

/**
 * 把 Agent 正在操作的页落到右栏并打开侧栏，让用户能看到网页。
 *
 * 只改右栏可见性与选中项，不动主区 activeTab：用户仍在对话里，网页并排展示。
 * 窗口偏窄时 showRightWorkTab 会被可见性预算拒绝，但仍然记录展开意图，
 * 用户把窗口拉大后会显示这次打开的浏览器。
 */
function revealAgentBrowserPage(store: JotaiStore, sessionId: string, browserTabId: string): boolean {
  if (!store.get(workSurfacesUncoveredAtom)) return false
  if (store.get(currentAgentSessionIdAtom) !== sessionId) return false
  // 主区焦点必须仍属于这个 Agent 会话；在草稿/教程等无会话页面时不抢焦点顶右栏。
  const activeTab = store.get(tabsAtom).find((tab) => tab.id === store.get(activeTabIdAtom))
  if (!activeTab || activeTab.sessionId !== sessionId) return false
  const target = store.get(tabsAtom).find((tab) => tab.id === createBrowserTabId(sessionId, browserTabId))
  if (!target || target.workSurface !== 'right') return false
  // 用户已经把该页放到主区并正在看：不要为了“打开侧栏”再把可见页搬走。
  if (isWorkTabVisible(store, target.id)) return true
  store.set(agentSidePanelOpenAtom, true)
  widenRightPanelForBrowser(store)
  if (!showRightWorkTab(store, target)) selectRightWorkspace(store, target.id)
  return true
}

/** 主进程只向宿主窗口发送状态；在同一个窗口 store 发布页面快照、对账页签，后台页不抢焦点。
 *  所有实际页面（含后台会话的页面）独立登记；新页不等于选中或分屏。
 *  Agent 在当前会话真正开始展示网页（navigate/tab）时例外：右栏打开并选中该页，主区焦点保持不变。 */
export function publishBrowserState(store: JotaiStore, state: BrowserViewState, allowFollowUserLink = true): void {
  const states = new Map(store.get(browserStateMapAtom))
  const previousState = states.get(state.sessionId) ?? null
  if (state.tabs.length) states.set(state.sessionId, state)
  else states.delete(state.sessionId)
  store.set(browserStateMapAtom, states)
  const followUserLink = allowFollowUserLink && store.get(appModeAtom) === 'agent' && store.get(activeViewAtom) === 'conversations'
    && state.sessionId === store.get(currentAgentSessionIdAtom) && shouldFollowNewDisplayPage(store, state, previousState)
  const agentPageToReveal = allowFollowUserLink ? selectAgentBrowserPageToReveal(state) : null
  const revealed = agentPageToReveal && !revealedTabsFor(store).has(agentPageToReveal)
  reconcileBrowserTabs(store, state)
  if (agentPageToReveal && revealed && revealAgentBrowserPage(store, state.sessionId, agentPageToReveal)) {
    revealedTabsFor(store).add(agentPageToReveal)
  }
  if (followUserLink) followReplacedBrowserPage(store, state, previousState)
}

/** 记录位置的访问代次，用户切走再回来也不接受旧打开动作。 */
const intentRevisions = new WeakMap<JotaiStore, { value: number }>()
function browserIntentRevision(store: JotaiStore): number {
  let revision = intentRevisions.get(store)
  if (!revision) {
    const state = { value: 0 }
    const advance = () => { state.value += 1 }
    store.sub(activeTabIdAtom, advance)
    store.sub(currentAgentSessionIdAtom, advance)
    store.sub(workSurfacesUncoveredAtom, advance)
    store.sub(agentSidePanelOpenAtom, advance)
    // 标题更新不算导航；只有右栏选中身份变化才作废意图。
    let selected = store.get(rightWorkspaceSelectionAtom)?.id
    store.sub(rightWorkspaceSelectionAtom, () => {
      const next = store.get(rightWorkspaceSelectionAtom)?.id
      if (next !== selected) { selected = next; advance() }
    })
    let core = store.get(coreTargetsAtom)
    store.sub(coreTargetsAtom, () => {
      const next = store.get(coreTargetsAtom)
      if (next.currentId !== core.currentId || next.generation !== core.generation) advance()
      core = next
    })
    revision = state
    intentRevisions.set(store, state)
  }
  return revision.value
}

export interface BrowserOpenIntent {
  revision: number
  sourceTabId?: string
}

export function captureBrowserOpenIntent(store: JotaiStore, sessionId: string, sourcePageId?: string): BrowserOpenIntent {
  return {
    revision: browserIntentRevision(store),
    sourceTabId: sourcePageId ? createBrowserTabId(sessionId, sourcePageId) : undefined,
  }
}

/** 手动打开/聚焦页面，保留同栏分屏；必须校验发起意图，拒绝过期的异步唤起。 */
export function openBrowserTabManually(store: JotaiStore, sessionId: string, state: BrowserViewState, browserTabId: string | undefined, intent: BrowserOpenIntent): void {
  if (state.sessionId !== sessionId || !store.get(workSurfacesUncoveredAtom) || store.get(currentAgentSessionIdAtom) !== sessionId) return
  const targetPageId = browserTabId ?? state.activeTabId
  if (!state.tabs.some((page) => page.tabId === targetPageId)) return
  const topTabId = createBrowserTabId(sessionId, targetPageId)
  const target = store.get(tabsAtom).find(tab => tab.id === topTabId)
  if (!target) {
    // 主进程推送登记可能晚于打开回包：只挂起聚焦意图，等登记完成后聚焦；
    // 绝不在这里根据回包重建页签——用户可能已经手动关掉它。
    claimPendingManualFocus(store, topTabId, intent)
    return
  }
  focusOpenedPage(store, topTabId, intent)
}

/** 挂起的手动打开意图：推送晚到时，登记完成后仍要聚焦这一页。 */
interface PendingManualFocus {
  intent: BrowserOpenIntent
  expiresAt: number
}

const pendingManualFocus = new WeakMap<JotaiStore, Map<string, PendingManualFocus>>()

function pendingManualFocusFor(store: JotaiStore): Map<string, PendingManualFocus> {
  let map = pendingManualFocus.get(store)
  if (!map) {
    map = new Map()
    pendingManualFocus.set(store, map)
  }
  return map
}

const PENDING_MANUAL_FOCUS_TTL_MS = 1500

function claimPendingManualFocus(store: JotaiStore, topTabId: string, intent: BrowserOpenIntent): void {
  const map = pendingManualFocusFor(store)
  map.set(topTabId, { intent, expiresAt: Date.now() + PENDING_MANUAL_FOCUS_TTL_MS })
  setTimeout(() => {
    const entry = map.get(topTabId)
    if (entry && Date.now() >= entry.expiresAt) map.delete(topTabId)
  }, PENDING_MANUAL_FOCUS_TTL_MS + 100)
}

/** 页签已登记后执行一次聚焦：替换原栏、保持分屏，或落到右栏。 */
function focusOpenedPage(store: JotaiStore, topTabId: string, intent: BrowserOpenIntent): void {
  const target = store.get(tabsAtom).find(tab => tab.id === topTabId)
  if (!target || store.get(currentAgentSessionIdAtom) !== target.sessionId) return
  if (!store.get(workSurfacesUncoveredAtom)) return
  // 推送可能已接管这一页；回包不重新选中或移动已显示的页。
  if (isWorkTabVisible(store, topTabId)) return
  if (intent.revision !== browserIntentRevision(store)
    || (intent.sourceTabId && !isWorkTabVisible(store, intent.sourceTabId))) return
  const currentActiveId = store.get(activeTabIdAtom)
  const currentGroup = findTabGroup(store.get(tabGroupsAtom), currentActiveId)
  const visibleIds = new Set([currentActiveId, ...groupTabIds(currentGroup)])
  const source = store.get(tabsAtom).find(tab => tab.id === intent.sourceTabId)
  if ((!source || source.workSurface === 'right') && target.workSurface === 'right' && showRightWorkTab(store, target)) return
  changeWorkSurface(store, topTabId, 'main')
  if (intent.sourceTabId && intent.sourceTabId !== topTabId) {
    const groups = store.get(tabGroupsAtom)
    const plan = planReplaceGroupMember({ groups, previousTabId: intent.sourceTabId, nextTabId: topTabId, activeTabId: currentActiveId })
    if (plan) {
      if (plan.groups !== groups) store.set(tabGroupsAtom, plan.groups)
      if (plan.activeTabId !== currentActiveId) store.set(activeTabIdAtom, plan.activeTabId)
      return
    }
  }
  if (!visibleIds.has(topTabId)) store.set(activeTabIdAtom, topTabId)
}

/**
 * 用户显式新建浏览器页：已有浏览器会话就在其中新建一页；首次使用先建立会话
 * （open 会带出首页）。失败时抛出，由调用方 toast。
 */
export async function createBrowserPage(store: JotaiStore, sessionId: string): Promise<void> {
  const api = window.electronAPI as Partial<typeof window.electronAPI>
  const setForeground = api.setAgentBrowserForeground
  if (typeof setForeground === 'function') setForeground(sessionId)
  const intent = captureBrowserOpenIntent(store, sessionId)
  const create = api.createAgentBrowserTab
  if (typeof create === 'function' && store.get(browserStateMapAtom).has(sessionId)) {
    const state = await create({ sessionId })
    openBrowserTabManually(store, sessionId, state, state.activeTabId, intent)
    return
  }
  const open = api.openAgentBrowser
  if (typeof open !== 'function') return
  const state = await open(sessionId)
  openBrowserTabManually(store, sessionId, state, undefined, intent)
}
