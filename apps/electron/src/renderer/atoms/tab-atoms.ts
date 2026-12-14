/**
 * Tab Atoms — 当前工作区入口状态管理
 *
 * 顶部保留 Scratch Pad 与用户打开的会话入口；会话恢复与导航交给左侧列表。
 * 通过桥接 atom 与现有 currentConversationIdAtom / currentAgentSessionIdAtom 同步，
 * 确保所有现有派生 atoms 无需修改。
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import { createWindowSidebarCollapsedAtom } from './window-sidebar-layout'
import {
  streamingConversationIdsAtom,
} from './chat-atoms'
import {
  agentRunningSessionIdsAtom,
  agentSessionIndicatorMapAtom,
  unviewedCompletedSessionIdsAtom,
} from './agent-atoms'
import type { SessionIndicatorStatus } from './agent-atoms'
import { getFileBaseName } from '@/lib/file-utils'
import { removeMruId, selectMruFallbackId } from '@profer/shared'

// basename 提取统一走 renderer/lib 公共实现（R1），此处转发以保持既有导入路径兼容
export { getFileBaseName }

// ===== 类型定义 =====

/** 标签页类型（Settings 不作为 Tab，保留独立视图） */
export type TabType = 'chat' | 'agent' | 'scratch' | 'preview' | 'browser' | 'terminal' | 'side-chat' | 'tutorial' | 'frp-guide' | 'plugin'

/** Scratch Pad 专用的固定 sessionId */
export const SCRATCH_PAD_ID = '__scratch-pad__'

/** 教程 Tab 固定 ID */
export const TUTORIAL_TAB_ID = '__tutorial__'
export const TUTORIAL_TAB_TITLE = 'Profer 使用教程'

/** 自建 FRP 服务器教程 Tab 固定 ID（与教程同属单例文档 Tab，不参与分组） */
export const FRP_GUIDE_TAB_ID = '__frp-guide__'
export const FRP_GUIDE_TAB_TITLE = '自建 FRP 服务器教程'

/** 会话文件预览 Tab 的 ID 前缀（每文件一个 Tab）：运行时临时入口，不参与持久化 */
const PREVIEW_TAB_PREFIX = '__preview__:'

/** 会话浏览器 Tab 的 ID 前缀（每网页一个，对应主进程浏览器内部标签）：运行时临时入口，不参与持久化 */
const BROWSER_TAB_PREFIX = '__browser__:'

/** 本地终端 Tab 的 ID 前缀（每终端一个，对应主进程 PTY）：运行时临时入口，不参与持久化 */
const TERMINAL_TAB_PREFIX = '__terminal__:'

/** Scratch Pad 标签默认标题 */
export const SCRATCH_PAD_TITLE = 'Scratch Pad'

export const PLUGIN_GLOBAL_SESSION_ID = '__plugin-global__'

/** 标签页数据 */
export interface TabItem {
  /** 唯一标签 ID（直接使用 sessionId） */
  id: string
  /** 标签页类型 */
  type: TabType
  /** Chat conversationId 或 Agent sessionId；插件页使用稳定 page key */
  sessionId: string
  /** 标签页显示标题 */
  title: string
  /** 插件页归属，仅 type=plugin 时存在。 */
  pluginId?: string
  pluginPageId?: string
  /** 插件页是否绑定宿主会话；global 用于设置页和桌宠等全局例外。 */
  pluginScope?: 'session' | 'global'
  /** 预览文件路径，仅 type=preview 时存在（每文件一个 Tab 的身份依据） */
  filePath?: string
  /** 浏览器内部标签 id，仅 type=browser 时存在（对应主进程 BrowserViewState.tabs[].tabId） */
  browserTabId?: string
  /** 终端 id，仅 type=terminal 时存在（对应主进程 PTY，由 Renderer 生成） */
  terminalId?: string
  conversationId?: string
  /** 运行时展示归属；普通 Tab 和旧数据默认归主区。 */
  workSurface?: 'main' | 'right'
  /**
   * 子会话血缘：探索分支（explorationParentSessionId）或委派子会话（parentSessionId）。
   * 存在时该 Tab 在顶栏归入根会话的上下文（与父会话的预览/浏览器工作 Tab 并列），
   * id 仍是子会话自身的 sessionId。
   */
  parentSessionId?: string
}

/** Tab 持久化数据（保存到 settings.json） */
export interface PersistedTabState {
  tabs: TabItem[]
  activeTabId: string | null
}

// ===== 核心 Atoms =====

/** 顶部入口列表：Scratch Pad + 当前会话 */
export const tabsAtom = atom<TabItem[]>([])

/** 当前激活的标签 ID */
export const activeTabIdAtom = atom<string | null>(null)

/** 标签页 MRU（最近使用）顺序，最近使用的 ID 排在前面 */
export const tabMruAtom = atom<string[]>([])

export const sidebarCollapsedAtom = createWindowSidebarCollapsedAtom(globalThis.location?.search ?? '')

/** Tab 迷你地图缓存（每个 Tab 的消息预览列表，在消息组件中填充） */
export interface TabMinimapItem {
  /** 滚动锚点 id（消息 uuid）；无 uuid 时为 null，需用 matchKey 回退匹配 */
  id: string | null
  role: 'user' | 'assistant' | 'status'
  preview: string
  avatar?: string
  model?: string
  /** 无 id 时的稳定匹配键（`${role}:${subtype}:${createdAt}`） */
  matchKey?: string
}
export const tabMinimapCacheAtom = atom<Map<string, TabMinimapItem[]>>(new Map())

/**
 * 迷你地图缓存上限。
 *
 * 这份缓存只服务 Tab hover 预览与侧栏迷你地图：内容可以从消息数组重建，
 * 不属于真源。但它按 sessionId 常驻，若不设上限，长时间不重启的进程里
 * 每打开过一个会话就多留一份预览文本，只增不减。
 * 上限按「同时可见的 Tab 量级」取值，超出淘汰最久未写入的那份。
 */
export const TAB_MINIMAP_CACHE_LIMIT = 48

/** 写入一条会话的迷你地图缓存：重复写入视为最近使用，超出上限淘汰最旧。 */
export function writeTabMinimapCache(
  previous: Map<string, TabMinimapItem[]>,
  key: string,
  items: TabMinimapItem[],
): Map<string, TabMinimapItem[]> {
  if (previous.get(key) === items) return previous
  const next = new Map(previous)
  next.delete(key)
  next.set(key, items)
  while (next.size > TAB_MINIMAP_CACHE_LIMIT) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

/** 关闭 Tab 时释放该会话的迷你地图缓存；未命中时返回原引用，避免无谓重渲染。 */
export function deleteTabMinimapCacheEntry(
  previous: Map<string, TabMinimapItem[]>,
  key: string,
): Map<string, TabMinimapItem[]> {
  if (!previous.has(key)) return previous
  const next = new Map(previous)
  next.delete(key)
  return next
}

const EMPTY_TAB_MINIMAP: TabMinimapItem[] = []

/**
 * 单个 Tab 的迷你地图切片。
 *
 * TabBarItem 直接订阅整张 Map 时，流式输出每写一次缓存都会让顶栏全部条目重渲染；
 * 这里按 Tab 切片，未变化的条目拿到同一引用，不会跟着刷新。
 */
export const tabMinimapItemsAtomFamily = atomFamily((tabKey: string) =>
  atom((get) => get(tabMinimapCacheAtom).get(tabKey) ?? EMPTY_TAB_MINIMAP),
)

/** Scratch Pad 编辑内容（HTML 字符串，供 TipTap 编辑器使用） */
export const scratchPadContentAtom = atom<string>('')
/** Scratch Pad 内容是否已从磁盘加载 */
export const scratchPadLoadedAtom = atom<boolean>(false)

/** 从会话进入草稿时记录来源 Tab，使草稿可回到同一条会话 rail。 */
export const scratchPadOriginTabIdAtom = atom<string | null>(null)

// ===== 派生 Atoms =====

/** 当前活跃标签 */
export const activeTabAtom = atom<TabItem | null>((get) => {
  const activeId = get(activeTabIdAtom)
  if (!activeId) return null
  return get(tabsAtom).find((t) => t.id === activeId) ?? null
})

/**
 * 当前活跃标签所属的会话 ID。
 * 预览 Tab 归一化为其 owner 会话的 sessionId，草稿沿用来源 Tab 的会话，
 * 使"会话高亮"与"Ctrl+Tab 定位"都保持当前上下文。
 */
export const activeSessionIdAtom = atom<string | null>((get) => {
  const activeTab = get(activeTabAtom)
  const contextTab = activeTab?.type === 'scratch'
    ? get(tabsAtom).find(tab => tab.id === get(scratchPadOriginTabIdAtom))
    : activeTab
  if (!contextTab || contextTab.type === 'scratch') return null
  if (contextTab.type === 'plugin' && contextTab.pluginScope !== 'session') return null
  return contextTab.sessionId
})

/** 标签是否在流式输出中（派生，从现有流式 atoms 计算） */
export const tabStreamingMapAtom = atom<Map<string, boolean>>((get) => {
  const tabs = get(tabsAtom)
  const chatStreaming = get(streamingConversationIdsAtom)
  const agentRunning = get(agentRunningSessionIdsAtom)
  const map = new Map<string, boolean>()
  for (const tab of tabs) {
    if (tab.type === 'scratch') continue
    if (tab.type === 'chat') {
      map.set(tab.id, chatStreaming.has(tab.sessionId))
    } else if (tab.type === 'agent') {
      map.set(tab.id, agentRunning.has(tab.sessionId))
    }
  }
  return map
})

/** 标签页指示点状态（chat 用 running/idle，agent 用完整 SessionIndicatorStatus） */
export const tabIndicatorMapAtom = atom<Map<string, SessionIndicatorStatus>>((get) => {
  const tabs = get(tabsAtom)
  const chatStreaming = get(streamingConversationIdsAtom)
  const agentIndicator = get(agentSessionIndicatorMapAtom)
  const unviewedCompletedIds = get(unviewedCompletedSessionIdsAtom)
  const map = new Map<string, SessionIndicatorStatus>()
  for (const tab of tabs) {
    if (tab.type === 'scratch') continue
    if (tab.type === 'chat') {
      map.set(tab.id, chatStreaming.has(tab.sessionId) ? 'running' : 'idle')
    } else if (tab.type === 'agent') {
      const status = agentIndicator.get(tab.sessionId)
        ?? (unviewedCompletedIds.has(tab.sessionId) ? 'completed' : 'idle')
      map.set(tab.id, status)
    }
  }
  return map
})

// ===== 操作函数 =====

function createScratchPadTab(): TabItem {
  return {
    id: SCRATCH_PAD_ID,
    type: 'scratch',
    sessionId: SCRATCH_PAD_ID,
    title: SCRATCH_PAD_TITLE,
  }
}

/** 每文件一个预览 Tab：id 携带文件路径，同一文件重复打开时命中同一个 Tab。 */
export function createPreviewTabId(sessionId: string, filePath: string): string {
  return `${PREVIEW_TAB_PREFIX}${sessionId}:${encodeURIComponent(filePath)}`
}

export function createBrowserTabId(sessionId: string, browserTabId: string): string {
  return `${BROWSER_TAB_PREFIX}${sessionId}:${browserTabId}`
}

export function createTerminalTabId(sessionId: string, terminalId: string): string {
  return `${TERMINAL_TAB_PREFIX}${sessionId}:${terminalId}`
}

export function getPreviewTabTitle(filePath: string): string {
  return `预览：${getFileBaseName(filePath)}`
}

export function isPreviewTab(tab: TabItem): boolean {
  return tab.type === 'preview' || tab.id.startsWith(PREVIEW_TAB_PREFIX)
}

export function isBrowserTab(tab: TabItem): boolean {
  return tab.type === 'browser' || tab.id.startsWith(BROWSER_TAB_PREFIX)
}

export function isTerminalTab(tab: TabItem): boolean {
  return tab.type === 'terminal' || tab.id.startsWith(TERMINAL_TAB_PREFIX)
}

/**
 * 会话绑定的工作 Tab：文件预览、浏览器与插件页面。
 * 它们属于某个 Agent 会话，跟随会话上下文展示，不参与持久化。
 */
export function isSessionWorkTab(tab: TabItem): boolean {
  return tab.type === 'side-chat' || isPreviewTab(tab) || isBrowserTab(tab) || isTerminalTab(tab) || (isPluginTab(tab) && tab.pluginScope === 'session')
}

function isSessionTab(tab: TabItem): boolean {
  return tab.type === 'chat' || tab.type === 'agent'
}

/**
 * 同一窗口里，一个会话视图（Chat / Agent）只能占一个渲染位。
 *
 * 分屏组合两栏、主区与右栏由不同机制各自挑 Tab；迁移会话、切换工作区、恢复持久化标签
 * 会同时改写 tabs 与组合，异常写入可能让两个位置挑到同一会话。两个 ChatView 同时挂载
 * 的后果不只是画面重复：顶栏动作会被 portal 两份（4 个按钮变 8 个）、composer 各渲染
 * 一份，外层高度约束一破就整页可滚动、上下垒成两块。
 *
 * 这里按 pane 顺序收口（左栏/主区优先），后面的 pane 返回 null，由调用方渲染占位。
 * 只处理会话视图；预览/浏览器/终端本来就是同会话多实例。
 */
export function dedupeSessionViewPanes(
  paneTabIds: readonly (string | null)[],
  tabs: readonly TabItem[],
): { paneTabIds: (string | null)[]; deduped: string[] } {
  const claimedSessionIds = new Set<string>()
  const deduped: string[] = []
  const next = paneTabIds.map((tabId) => {
    if (!tabId) return tabId
    const tab = tabs.find((item) => item.id === tabId)
    if (!tab || !isSessionTab(tab)) return tabId
    if (claimedSessionIds.has(tab.sessionId)) {
      deduped.push(tabId)
      return null
    }
    claimedSessionIds.add(tab.sessionId)
    return tabId
  })
  return { paneTabIds: next, deduped }
}

export function isPluginTab(tab: TabItem): boolean {
  return tab.type === 'plugin' && !!tab.pluginId && !!tab.pluginPageId
}

/**
 * 解析 Tab 在顶栏上下文中的归属会话：沿 parentSessionId 血缘走到根会话。
 * 探索分支/委派子会话与父会话及其工作 Tab 同上下文显示；
 * 血缘成环或父 Tab 缺失时安全回退到自身 sessionId。
 */
export function tabContextSessionId(tabs: readonly TabItem[], tab: TabItem): string {
  const byId = new Map(tabs.map((item) => [item.sessionId, item]))
  const visited = new Set<string>([tab.sessionId])
  let current = tab
  while (current.parentSessionId) {
    const parent = byId.get(current.parentSessionId)
    if (!parent || visited.has(parent.sessionId)) break
    visited.add(parent.sessionId)
    current = parent
  }
  return current.sessionId
}

export function createPluginTabId(pluginId: string, pageId: string, sessionId?: string): string {
  return sessionId
    ? `__plugin__:${pluginId}:${pageId}:${encodeURIComponent(sessionId)}`
    : `__plugin__:${pluginId}:${pageId}`
}

function insertSessionWorkTab(tabs: TabItem[], workTab: TabItem): TabItem[] {
  const scratchTab = tabs.find((tab) => tab.id === SCRATCH_PAD_ID) ?? createScratchPadTab()
  const baseTabs = tabs.some((tab) => tab.id === SCRATCH_PAD_ID) ? [...tabs] : [scratchTab, ...tabs]
  const ownerIndex = baseTabs.findIndex((tab) => (tab.type === 'agent' || tab.type === 'chat') && tab.sessionId === workTab.sessionId)
  if (ownerIndex < 0) return [...baseTabs, workTab]
  let insertIndex = ownerIndex + 1
  while (insertIndex < baseTabs.length && isSessionWorkTab(baseTabs[insertIndex]!) && baseTabs[insertIndex]!.sessionId === workTab.sessionId) insertIndex += 1
  return [...baseTabs.slice(0, insertIndex), workTab, ...baseTabs.slice(insertIndex)]
}

export function openPluginTab(
  tabs: TabItem[],
  input: { pluginId: string; pageId: string; title: string; sessionId?: string; scope?: 'session' | 'global' },
): { tabs: TabItem[]; activeTabId: string } {
  const scope = input.scope ?? (input.sessionId ? 'session' : 'global')
  const sessionId = scope === 'session' ? input.sessionId : undefined
  if (scope === 'session' && !sessionId) return { tabs, activeTabId: tabs.find((tab) => tab.id === SCRATCH_PAD_ID)?.id ?? SCRATCH_PAD_ID }
  const id = createPluginTabId(input.pluginId, input.pageId, sessionId)
  const existing = tabs.find((tab) => tab.id === id)
  if (existing) return { tabs, activeTabId: id }
  const pluginTab: TabItem = {
    id,
    type: 'plugin',
    sessionId: sessionId ?? PLUGIN_GLOBAL_SESSION_ID,
    title: input.title,
    pluginId: input.pluginId,
    pluginPageId: input.pageId,
    pluginScope: scope,
  }
  return {
    tabs: scope === 'session' ? insertSessionWorkTab(tabs, pluginTab) : [...(tabs.some((tab) => tab.id === SCRATCH_PAD_ID) ? tabs : [createScratchPadTab(), ...tabs]), pluginTab],
    activeTabId: id,
  }
}

function getPersistentTabs(tabs: TabItem[]): TabItem[] {
  return tabs.filter((tab) => isSessionTab(tab))
}

export function getPersistableTabState(
  tabs: TabItem[],
  activeTabId: string | null,
): PersistedTabState {
  const persistentTabs = getPersistentTabs(tabs)
  const activeTab = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : null
  const persistentActiveTabId = activeTab && isSessionWorkTab(activeTab)
    ? persistentTabs.find((tab) => tab.sessionId === activeTab.sessionId && tab.type === 'agent')?.id
      ?? persistentTabs.at(-1)?.id
      ?? null
    : activeTab && isSessionTab(activeTab)
      ? activeTab.id
      : persistentTabs.at(-1)?.id ?? null

  return {
    tabs: persistentTabs,
    activeTabId: persistentActiveTabId,
  }
}

/** openTab 的入参：文件预览 Tab 必须携带 filePath（id 与单例判定的身份依据）。 */
export type OpenTabInput = {
  type: TabType
  sessionId: string
  title: string
  pluginId?: string
  pluginPageId?: string
  /** 仅 type=preview 时必须提供 */
  filePath?: string
  /** 仅 type=browser 时必须提供（对应主进程浏览器内部标签） */
  browserTabId?: string
  /** 仅 type=terminal 时必须提供（对应主进程 PTY） */
  terminalId?: string
  conversationId?: string
  /** 运行时展示归属；普通 Tab 和旧数据默认归主区。 */
  workSurface?: 'main' | 'right'
  /** 子会话 Tab：传入父会话 sessionId（探索分支 / 委派子会话） */
  parentSessionId?: string
}

/** 打开或聚焦会话入口：保留已打开的 Tab，新会话追加到末尾。 */
export function openTab(
  tabs: TabItem[],
  item: OpenTabInput,
): { tabs: TabItem[]; activeTabId: string } {
  const scratchTab = tabs.find((t) => t.id === SCRATCH_PAD_ID) ?? createScratchPadTab()

  if (item.type === 'plugin') {
    if (item.pluginId && item.pluginPageId) return openPluginTab(tabs, { pluginId: item.pluginId, pageId: item.pluginPageId, title: item.title })
    return { tabs, activeTabId: SCRATCH_PAD_ID }
  }

  if (item.type === 'scratch') {
    return {
      tabs: tabs.some((tab) => tab.id === SCRATCH_PAD_ID) ? tabs : [scratchTab, ...tabs],
      activeTabId: SCRATCH_PAD_ID,
    }
  }

  if (item.type === 'tutorial' || item.type === 'frp-guide') {
    const docTabId = item.type === 'tutorial' ? TUTORIAL_TAB_ID : FRP_GUIDE_TAB_ID
    const docTab: TabItem = tabs.find((t) => t.id === docTabId) ?? {
      id: docTabId,
      type: item.type,
      sessionId: docTabId,
      title: item.type === 'tutorial' ? TUTORIAL_TAB_TITLE : FRP_GUIDE_TAB_TITLE,
    }
    return {
      tabs: tabs.some((tab) => tab.id === docTabId) ? tabs : [...tabs, docTab],
      activeTabId: docTabId,
    }
  }

  // 会话绑定的工作 Tab（文件预览 / 浏览器 / 终端）：挂在 owner 会话 Tab 之后。
  // - preview：每文件一个实例（id 含 filePath），重复打开同一文件 = 聚焦既有 Tab；
  // - browser：每个网页一个实例；
  // - terminal：每个终端一个实例（id 含 terminalId），terminalId 由调用方生成，不复用。
  if (item.type === 'preview' || item.type === 'browser' || item.type === 'terminal' || item.type === 'side-chat') {
    if (item.type === 'side-chat' && !item.conversationId) throw new Error('侧聊缺少对话 ID')
    const workTab: TabItem = item.type === 'side-chat'
      ? {
          id: `__side-chat__:${item.sessionId}:${item.conversationId}`,
          type: 'side-chat', sessionId: item.sessionId, conversationId: item.conversationId,
          title: item.title, workSurface: 'right',
        }
      : item.type === 'preview'
      ? {
        id: createPreviewTabId(item.sessionId, item.filePath ?? item.title),
        type: 'preview',
        sessionId: item.sessionId,
        title: item.title,
        filePath: item.filePath,
        workSurface: item.workSurface,
      }
      : item.type === 'browser'
        ? {
          id: createBrowserTabId(item.sessionId, item.browserTabId ?? ''),
          type: 'browser',
          sessionId: item.sessionId,
          title: item.title,
          ...(item.browserTabId ? { browserTabId: item.browserTabId } : {}),
          workSurface: item.workSurface,
        }
        : {
          id: createTerminalTabId(item.sessionId, item.terminalId ?? ''),
          type: 'terminal',
          sessionId: item.sessionId,
          title: item.title,
          ...(item.terminalId ? { terminalId: item.terminalId } : {}),
          workSurface: item.workSurface,
        }
    const existing = tabs.find((tab) => tab.id === workTab.id)
    if (existing) {
      return {
        tabs: tabs.some((tab) => tab.id === SCRATCH_PAD_ID) ? tabs : [scratchTab, ...tabs],
        activeTabId: existing.id,
      }
    }
    // owner 会话 Tab：优先复用同会话的 agent/chat 入口（chat 会话的文件预览不应造出幻影 agent Tab）
    const ownerAgentTab = tabs.find((t) => (t.type === 'agent' || t.type === 'chat') && t.sessionId === item.sessionId) ?? {
      id: item.sessionId,
      type: 'agent' as const,
      sessionId: item.sessionId,
      title: 'Agent 会话',
    }
    const ownerIndex = tabs.findIndex((tab) => tab.id === ownerAgentTab.id)
    // 追加到该会话工作 Tab 簇末尾（而非紧跟 owner），保证多个工作 Tab 按创建顺序排列
    let insertIndex = ownerIndex + 1
    if (ownerIndex !== -1) {
      while (insertIndex < tabs.length
        && isSessionWorkTab(tabs[insertIndex]!)
        && tabs[insertIndex]!.sessionId === item.sessionId) {
        insertIndex += 1
      }
    }
    const nextTabs = ownerIndex === -1
      ? [...tabs, ownerAgentTab, workTab]
      : [...tabs.slice(0, insertIndex), workTab, ...tabs.slice(insertIndex)]

    return {
      tabs: nextTabs.some((tab) => tab.id === SCRATCH_PAD_ID) ? nextTabs : [scratchTab, ...nextTabs],
      activeTabId: workTab.id,
    }
  }

  const existingTab = tabs.find((t) => t.sessionId === item.sessionId && t.type === item.type)
  const sessionTab: TabItem = existingTab
    ? (item.parentSessionId && !existingTab.parentSessionId
        ? { ...existingTab, parentSessionId: item.parentSessionId }
        : existingTab)
    : {
      id: item.sessionId,
      type: item.type,
      sessionId: item.sessionId,
      title: item.title,
      ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
    }

  const existingIndex = tabs.findIndex((tab) => tab.id === sessionTab.id)
  const tabsWithSession = existingIndex === -1
    ? [...tabs, sessionTab]
    : tabs.map((tab) => tab.id === sessionTab.id ? sessionTab : tab)
  const tabsWithScratch = tabsWithSession.some((tab) => tab.id === SCRATCH_PAD_ID)
    ? tabsWithSession
    : [scratchTab, ...tabsWithSession]

  return {
    tabs: tabsWithScratch,
    activeTabId: sessionTab.id,
  }
}

/**
 * 关闭会话入口后选择回退 Tab：优先同模式会话（按 MRU），同类关完则回 Scratch Pad。
 * 返回 null 表示不需要覆盖 closeTab 引擎选出的结果（如关闭工作 Tab、回退目标已是同类）。
 * 关键约束：绝不跨模式自动跳转（关 Agent 不跳 Chat，关 Chat 不跳 Agent）。
 */
export function selectSameModeCloseFallback(
  remainingTabs: TabItem[],
  closingTab: TabItem | undefined,
  activationChanges: boolean,
  mru: readonly string[],
  fallbackTabId: string | null,
): string | null {
  if (!closingTab || !activationChanges) return null
  if (closingTab.type !== 'agent' && closingTab.type !== 'chat') return null
  const fallbackTab = fallbackTabId ? remainingTabs.find((tab) => tab.id === fallbackTabId) : undefined
  if (fallbackTab?.type === closingTab.type) return null
  const sameKind = mru
    .map((sessionId) => remainingTabs.find((tab) => tab.type === closingTab.type && tab.sessionId === sessionId))
    .find((tab): tab is TabItem => !!tab)
    ?? remainingTabs.find((tab) => tab.type === closingTab.type)
    ?? remainingTabs.find((tab) => tab.type === 'scratch')
  return sameKind?.id ?? null
}

/** 会话 Tab 是否可以被拆到独立窗口。
 * 浏览器 / 插件页依赖主窗口的原生 View；文件预览属于会话工作 Tab。
 * 这些暂不参与多窗口迁移。 */
export function isMovableSessionTab(tab: TabItem | null | undefined): tab is TabItem & { type: 'chat' | 'agent' } {
  return !!tab && (tab.type === 'chat' || tab.type === 'agent')
}

/**
 * 把 Tab 从当前窗口摘除（移动到新窗口时使用）。
 *
 * 与 closeTab 的区别：
 * - 不连带关闭同会话的工作 Tab（浏览器/预览留在原窗口，仍可独立使用）；
 * - 不触发未读清除、消息缓存释放等“用户关闭”语义。
 */
export function detachTab(
  tabs: TabItem[],
  activeTabId: string | null,
  tabId: string,
  mru: readonly string[] = [],
): { tabs: TabItem[]; activeTabId: string | null; mru: string[] } {
  const tab = tabs.find((item) => item.id === tabId)
  if (!isMovableSessionTab(tab)) return { tabs, activeTabId, mru: [...mru] }

  const tabIndex = tabs.findIndex((item) => item.id === tabId)
  const nextTabs = tabs.filter((item) => item.id !== tabId)
  const nextMru = removeMruId(mru, tab.sessionId)
  let nextActiveTabId = activeTabId
  const activeTabWasRemoved = activeTabId !== null && !nextTabs.some((item) => item.id === activeTabId)
  if (activeTabId === tabId || activeTabWasRemoved) {
    const mruTarget = selectMruFallbackId(nextMru, tab.sessionId, nextTabs.flatMap((item) => [item.id, item.sessionId]))
    const targetTab = mruTarget
      ? nextTabs.find((item) => item.id === mruTarget || item.sessionId === mruTarget)
      : undefined
    // MRU 为空时按原位置就近回退，避免把用户直接丢回 Scratch Pad。
    nextActiveTabId = targetTab?.id ?? nextTabs[Math.min(tabIndex, nextTabs.length - 1)]?.id ?? null
  }

  if (activeTabId === tabId) {
    // 拆窗与关闭一样优先同模式，但最后会话移走时保留原模式空态，不跳 Chat/Scratch。
    const sameMode = nextMru.map(id => nextTabs.find(item => item.type === tab.type && (item.id === id || item.sessionId === id)))
      .find(Boolean) ?? nextTabs.find(item => item.type === tab.type)
    const workFallback = tab.type === 'agent' ? nextTabs.find(item => item.id === nextActiveTabId && (item.type === 'preview' || item.type === 'browser' || item.type === 'terminal')) : undefined
    nextActiveTabId = sameMode?.id ?? workFallback?.id ?? null
  }
  return { tabs: nextTabs, activeTabId: nextActiveTabId, mru: nextMru }
}

/** 关闭标签页（scratch tab 不可关闭） */
export function closeTab(
  tabs: TabItem[],
  activeTabId: string | null,
  tabId: string,
  mru: readonly string[] = [],
): { tabs: TabItem[]; activeTabId: string | null; mru: string[] } {
  // Scratch Pad 不可关闭
  if (tabId === SCRATCH_PAD_ID) return { tabs, activeTabId, mru: [...mru] }

  const tabIndex = tabs.findIndex((t) => t.id === tabId)
  if (tabIndex === -1) return { tabs, activeTabId, mru: [...mru] }
  const closingTab = tabs[tabIndex]!
  // 关闭会话 Tab 时连带关闭其全部工作 Tab（文件预览×N + 浏览器单例）
  const boundWorkTabIds = isSessionTab(closingTab)
    ? new Set(tabs.filter((t) => t.sessionId === closingTab.sessionId && isSessionWorkTab(t)).map((t) => t.id))
    : null

  const newTabs = tabs.filter((t) => t.id !== tabId && !boundWorkTabIds?.has(t.id))

  const nextMru = isSessionWorkTab(closingTab)
    ? removeMruId(mru, tabId)
    : removeMruId(mru, closingTab.sessionId)
  // 关闭当前标签时按最近访问顺序回退；关闭非当前标签保持活动标签不变。
  let newActiveTabId = activeTabId
  const activeTabWasRemoved = newActiveTabId !== null && !newTabs.some((t) => t.id === newActiveTabId)
  if (activeTabId === tabId || activeTabWasRemoved) {
    // MRU 以会话 ID 记账，工作 Tab 需要映射回其实际 Tab ID。
    // 关闭工作 Tab 时保留 owner 会话作为回退目标，避免关闭后悬空在其他会话。
    const mruTarget = selectMruFallbackId(
      nextMru,
      isSessionWorkTab(closingTab) ? tabId : closingTab.sessionId,
      newTabs.filter(tab => tab.workSurface !== 'right').flatMap((tab) => [tab.id, tab.sessionId]),
    )
    const targetTab = mruTarget
      ? newTabs.find((tab) => tab.workSurface !== 'right' && (tab.id === mruTarget || tab.sessionId === mruTarget))
      : undefined
    if (targetTab) {
      newActiveTabId = targetTab.id
    } else if (newTabs.length > 0) {
      const mainTabs = newTabs.filter(tab => tab.workSurface !== 'right')
      const nextIndex = Math.min(tabIndex, mainTabs.length - 1)
      newActiveTabId = mainTabs[nextIndex]?.id ?? null
    } else {
      newActiveTabId = null
    }
  }

  return { tabs: newTabs, activeTabId: newActiveTabId, mru: nextMru }
}

/**
 * 批量关闭标签页（「关闭其他 / 关闭所有」）。
 *
 * 逐次调用 `closeTab` 必须在前一步的结果上继续，否则每次都会拿到同一份过期快照、
 * 最后一次覆盖前面全部结果。这里在同一份工作副本上按传入顺序串行推进，
 * 并对每一步应用与单 Tab 关闭一致的同类回退，返回最终状态与真正被关闭的 Tab。
 */
export function closeTabs(
  tabs: TabItem[],
  activeTabId: string | null,
  tabIds: readonly string[],
  mru: readonly string[] = [],
): { tabs: TabItem[]; activeTabId: string | null; mru: string[]; closedTabs: TabItem[] } {
  let workingTabs = tabs
  let workingActiveTabId = activeTabId
  let workingMru = [...mru]
  const closedTabs: TabItem[] = []

  for (const tabId of tabIds) {
    const closingTab = workingTabs.find((t) => t.id === tabId)
    // 已被前一步连带关闭（如作为会话的工作 Tab）的 id 直接跳过。
    if (!closingTab) continue
    const result = closeTab(workingTabs, workingActiveTabId, tabId, workingMru)
    // Scratch Pad 不可关闭：closeTab 原样返回同一份 tabs 引用，不当作「已关闭」。
    if (result.tabs === workingTabs) continue
    const fallbackTabId = selectSameModeCloseFallback(
      result.tabs,
      closingTab,
      result.activeTabId !== workingActiveTabId,
      workingMru,
      result.activeTabId,
    )
    workingTabs = result.tabs
    workingActiveTabId = fallbackTabId ?? result.activeTabId
    workingMru = result.mru
    closedTabs.push(closingTab)
  }

  return { tabs: workingTabs, activeTabId: workingActiveTabId, mru: workingMru, closedTabs }
}

/**
 * Tab 是否属于 Agent 模式表面（与 `appModeForTab` 的 Agent 分支同集合）。
 *
 * 这里不能直接 import `appModeForTab`：`app-mode.ts` 依赖本模块，反向依赖会成环。
 */
function isAgentSurfaceTab(tab: TabItem): boolean {
  return tab.type === 'agent' || tab.type === 'preview' || tab.type === 'browser' || tab.type === 'terminal'
}

/**
 * 关闭会话后选择回退 Tab：优先同模式会话（按 MRU）→ 其它同模式 Tab → 保持空态。
 *
 * 与 `selectSameModeCloseFallback` 的差别只在「同类关完之后」：那边回 Scratch Pad，
 * 这边返回 `null` 让 activeTabId 悬空。`appModeAtom` 是从活动 Tab 派生的，空态时
 * 回落到模式意图 —— 于是「归档最后一个 Agent 会话」仍停在 Agent 模式，不会掉进
 * 草稿本（模式变 scratch，侧栏会只剩归档列表）或对话列表。与 `detachTab` 的
 * 「最后会话移走时保留原模式空态」同一条策略。
 *
 * 返回 `undefined` 表示不覆盖引擎选出的结果。
 */
function selectKeepModeCloseFallback(
  remainingTabs: TabItem[],
  closingTab: TabItem,
  activationChanges: boolean,
  mru: readonly string[],
  fallbackTabId: string | null,
): string | null | undefined {
  if (!activationChanges) return undefined
  const closingIsAgent = isAgentSurfaceTab(closingTab)
  if (!closingIsAgent && closingTab.type !== 'chat') return undefined
  const sameMode = (tab: TabItem): boolean => (closingIsAgent ? isAgentSurfaceTab(tab) : tab.type === 'chat')

  const fallbackTab = fallbackTabId ? remainingTabs.find((tab) => tab.id === fallbackTabId) : undefined
  if (fallbackTab && sameMode(fallbackTab)) return undefined

  const byMru = mru
    .map((sessionId) => remainingTabs.find((tab) => sameMode(tab) && tab.sessionId === sessionId))
    .find((tab): tab is TabItem => !!tab)
  const sameKindTab = byMru ?? remainingTabs.find(sameMode)
  return sameKindTab?.id ?? null
}

/**
 * 关闭一组会话（归档路径）持有的全部 Tab，并决定关闭后的活动 Tab。
 *
 * 归档不是「用户关标签」：语义是把这个会话从工作现场收起来，所以
 *
 * - 会话入口连同它的工作 Tab（预览/浏览器/终端/会话级插件页）一起收掉，
 *   否则归档后终端 PTY 与右栏工作页会悬空；
 * - 每一步都走 `closeTab` 引擎，串行推进并回写 MRU，避免拿到过期快照
 *   或把已归档会话留在 MRU 首位；
 * - 回退按 `selectKeepModeCloseFallback`，绝不跨模式跳转。
 */
export function closeArchivedSessionTabs(
  tabs: TabItem[],
  activeTabId: string | null,
  mru: readonly string[],
  sessionIds: Iterable<string>,
): { tabs: TabItem[]; activeTabId: string | null; mru: string[]; closedTabs: TabItem[] } {
  const ids = new Set(sessionIds)
  if (ids.size === 0) return { tabs, activeTabId, mru: [...mru], closedTabs: [] }

  // 先解析出目标 Tab：会话入口 + 该会话的工作 Tab（工作 Tab 在入口已关闭的情况下
  // 也可能单独存在，例如只保留了预览页）。
  const targetTabIds = tabs
    .filter((tab) => ids.has(tab.sessionId) && (tab.type === 'agent' || tab.type === 'chat' || isSessionWorkTab(tab)))
    .map((tab) => tab.id)

  let workingTabs = tabs
  let workingActiveTabId = activeTabId
  let workingMru = [...mru]
  const closedTabs: TabItem[] = []

  for (const tabId of targetTabIds) {
    // 已被前一步连带关闭（会话入口会带着工作 Tab 一起走）的 id 直接跳过。
    const closingTab = workingTabs.find((tab) => tab.id === tabId)
    if (!closingTab) continue
    const result = closeTab(workingTabs, workingActiveTabId, tabId, workingMru)
    if (result.tabs === workingTabs) continue
    const fallbackTabId = selectKeepModeCloseFallback(
      result.tabs,
      closingTab,
      result.activeTabId !== workingActiveTabId,
      workingMru,
      result.activeTabId,
    )
    workingTabs = result.tabs
    workingActiveTabId = fallbackTabId === undefined ? result.activeTabId : fallbackTabId
    workingMru = result.mru
    closedTabs.push(closingTab)
  }

  return { tabs: workingTabs, activeTabId: workingActiveTabId, mru: workingMru, closedTabs }
}

/**
 * 关闭单个 Tab，但不跨模式跳转。
 *
 * 用于「会话还在，只是换了归属」这类场景（迁移到其他项目）。它和用户主动关标签
 * 不同：用户关掉 Agent 会话时想去看旁边的 Chat 是合理的，而迁移会话是把当前会话
 * 搬去别的项目，界面若无条件按 MRU 回退到 Chat 标签，用户会误以为迁移把会话变回
 * 了普通对话。回退规则复用归档：优先同模式，最后保持原模式空态。
 */
export function closeTabKeepingMode(
  tabs: TabItem[],
  activeTabId: string | null,
  tabId: string,
  mru: readonly string[] = [],
): { tabs: TabItem[]; activeTabId: string | null; mru: string[] } {
  const closingTab = tabs.find((tab) => tab.id === tabId)
  const result = closeTab(tabs, activeTabId, tabId, mru)
  if (!closingTab || result.tabs === tabs) return result
  const fallbackTabId = selectKeepModeCloseFallback(
    result.tabs,
    closingTab,
    result.activeTabId !== activeTabId,
    mru,
    result.activeTabId,
  )
  return fallbackTabId === undefined ? result : { ...result, activeTabId: fallbackTabId }
}

/** 重排标签顺序（Scratch Pad 固定在第 0 位） */
export function reorderTabs(
  tabs: TabItem[],
  fromIndex: number,
  toIndex: number,
): TabItem[] {
  if (fromIndex === toIndex) return tabs
  // Scratch 不可移出第 0 位
  if (tabs[0]?.id === SCRATCH_PAD_ID && (fromIndex === 0 || toIndex === 0)) return tabs
  const newTabs = [...tabs]
  const [moved] = newTabs.splice(fromIndex, 1)
  newTabs.splice(toIndex, 0, moved!)
  return newTabs
}

/** 更新标签标题；标题未变时保留原数组引用，避免会话投影回放触发整条 Tab 栏重渲染。 */
export function updateTabTitle(
  tabs: TabItem[],
  sessionId: string,
  title: string,
): TabItem[] {
  let changed = false
  const next = tabs.map((t) => {
    if (t.sessionId !== sessionId || isSessionWorkTab(t) || t.title === title) return t
    changed = true
    return { ...t, title }
  })
  return changed ? next : tabs
}

/**
 * 把 agent Tab 的标题对齐到会话 meta。
 *
 * `tab.title` 只是打开那一刻的快照，而左栏 / 切换器读的是会话列表（`session.title`）。
 * 任何没能走到 `updateTabTitle` 的标题变化（启动恢复的旧快照、标题事件丢失后的补发、
 * 其他窗口改名）都会让两边长期分叉，且切会话也不会自愈（openTab 复用旧 Tab）。
 * 这里把能在会话列表里找到的标题写回 Tab；找不到（不在当前视图 / 已删）保留原值。
 * 无差异时返回原数组引用，避免无意义的重渲染与 atom 写入。
 */
export function reconcileAgentTabTitles(
  tabs: TabItem[],
  sessions: readonly { id: string; title: string }[],
): TabItem[] {
  if (tabs.length === 0 || sessions.length === 0) return tabs
  const titleBySessionId = new Map(sessions.map((session) => [session.id, session.title]))
  let changed = false
  const next = tabs.map((tab) => {
    if (tab.type !== 'agent' || isSessionWorkTab(tab)) return tab
    const title = titleBySessionId.get(tab.sessionId)
    if (!title || title === tab.title) return tab
    changed = true
    return { ...tab, title }
  })
  return changed ? next : tabs
}

/** 确保 Scratch Pad 标签存在并位于首位，保留所有已打开标签。 */
export function ensureScratchPadTab(tabs: TabItem[]): TabItem[] {
  const scratchTab = tabs.find((t) => t.id === SCRATCH_PAD_ID) ?? createScratchPadTab()
  const withoutScratch = tabs.filter((tab) => tab.id !== SCRATCH_PAD_ID)
  return [scratchTab, ...withoutScratch]
}
