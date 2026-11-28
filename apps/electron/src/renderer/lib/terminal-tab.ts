/**
 * Terminal Tab — 本地命令行工作页的登记与生命周期辅助。
 *
 * 与浏览器页同层：终端也是会话绑定的工作页，可停在右栏或移到主区。
 * 区别在于它对应的是真实 PTY 进程：
 * - terminalId 由 Renderer 生成，Tab 创建时就确定，PTY 在视图首次挂载时创建；
 * - 关闭 Tab（含关闭会话连带关闭）必须 kill PTY，由 useCloseTab 统一执行；
 * - 运行期资源不参与持久化，重启应用后不恢复。
 */

import type { TerminalState } from '@profer/shared'
import type { useStore } from 'jotai'
import {
  activeTabIdAtom,
  createTerminalTabId,
  openTab,
  tabsAtom,
  type TabItem,
} from '@/atoms/tab-atoms'
import { changeWorkSurface, showRightWorkTab } from '@/lib/right-workspace'

type JotaiStore = ReturnType<typeof useStore>

export interface OpenTerminalOptions {
  /** 默认在右栏打开；主区入口传 'main'。 */
  workSurface?: 'main' | 'right'
  title?: string
}

/**
 * 打开一个终端工作页，返回它的 Tab ID（= createTerminalTabId）。
 *
 * 右栏不可用时（面板收起、被对话框遮挡等）回落到主区，保证「点了新建终端」总有落点。
 */
export function openTerminalTab(store: JotaiStore, sessionId: string, options: OpenTerminalOptions = {}): string {
  const terminalId = crypto.randomUUID()
  const workSurface = options.workSurface ?? 'right'
  const result = openTab(store.get(tabsAtom), {
    type: 'terminal',
    sessionId,
    terminalId,
    title: options.title ?? '终端',
    workSurface,
  })
  store.set(tabsAtom, result.tabs)
  const tab = result.tabs.find(item => item.id === result.activeTabId)
  if (!tab) return createTerminalTabId(sessionId, terminalId)

  if (workSurface === 'right' && showRightWorkTab(store, tab)) return tab.id
  if (!changeWorkSurface(store, tab.id, 'main')) {
    store.set(activeTabIdAtom, tab.id)
    return tab.id
  }
  store.set(activeTabIdAtom, tab.id)
  return tab.id
}

/**
 * 回收「已从状态里移除」的终端 PTY。
 *
 * 关闭标签、归档会话、删除工作区都会让终端 Tab 从 tabsAtom 消失；它们不走
 * useCloseTab 的统一关闭路径，因此各自调用本函数，保证 shell 进程不残留。
 */
export function killRemovedTerminalPtys(previousTabs: readonly TabItem[], nextTabs: readonly TabItem[]): void {
  const alive = new Set(nextTabs.map(tab => tab.id))
  for (const tab of previousTabs) {
    if (tab.type !== 'terminal' || alive.has(tab.id) || !tab.terminalId) continue
    void window.electronAPI.killTerminal(tab.terminalId).catch(() => undefined)
  }
}

/**
 * 「渲染进程重载后恢复终端工作页」的纯规划函数。
 *
 * 以主进程终端表为准补回 Tab：已存在同 id 的跳过，缺失的按右栏工作页挂回所属会话。
 * 无变化时返回原数组引用，避免多余渲染。
 */
export function planTerminalTabsRestore(tabs: readonly TabItem[], terminals: readonly TerminalState[]): readonly TabItem[] {
  if (terminals.length === 0) return tabs
  const existing = new Set(tabs.map(tab => tab.id))
  let next: TabItem[] = tabs as TabItem[]
  let changed = false
  for (const terminal of terminals) {
    const tabId = createTerminalTabId(terminal.sessionId, terminal.terminalId)
    if (existing.has(tabId)) continue
    next = openTab(next, {
      type: 'terminal',
      sessionId: terminal.sessionId,
      terminalId: terminal.terminalId,
      title: '终端',
      workSurface: 'right',
    }).tabs
    existing.add(tabId)
    changed = true
  }
  return changed ? next : tabs
}

/** 该会话当前的终端工作页（按创建顺序）。 */
export function listSessionTerminalTabs(tabs: readonly TabItem[], sessionId: string): TabItem[] {
  return tabs.filter(tab => tab.type === 'terminal' && tab.sessionId === sessionId)
}