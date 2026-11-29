/**
 * closed-tab-resources — 释放「已经从 Tab 列表里消失」的 Tab 所持有的运行期资源
 *
 * 关闭（×/⌘W/关闭其他）和归档是两条入口，但资源归属是同一件事：
 *
 * - 插件**原生 View** 挂在 renderer DOM 之上，宿主 Tab 一消失就必须通知主进程销毁，
 *   否则它不可见却继续盖住新激活的内容；
 * - 终端 PTY 是进程级资源，Tab 不见了就要回收，不能等窗口关闭；
 * - 右栏工作页 MRU 按 Tab id 记账，残留记录会让后台重现的文件抢占右栏选中项。
 *
 * 这些原本只写在 `useCloseTab.commitClose` 里，归档路径自写关闭逻辑时全部漏掉。
 * 抽成一处，避免两条路径再次漂移。
 */

import type { TabItem } from '@/atoms/tab-atoms'
import { forgetRightWorkTabs, type WorkspaceStore } from '@/lib/right-workspace'
import { killRemovedTerminalPtys } from '@/lib/terminal-tab'

/** 工作页类型：参与右栏 MRU 清理（与 `forgetRightWorkTabs` 的记账口径一致）。 */
function isRightWorkTab(tab: TabItem): boolean {
  return tab.type === 'preview' || tab.type === 'browser' || tab.type === 'terminal'
}

/**
 * 对比前后两份 Tab 列表，释放被移除 Tab 的资源。
 *
 * 必须在提交新的 tabs 状态**之前**调用：原生 View 要先销毁，再切换激活 Tab。
 */
export function releaseRemovedTabResources(
  store: WorkspaceStore,
  previousTabs: readonly TabItem[],
  nextTabs: readonly TabItem[],
): void {
  const alive = new Set(nextTabs.map((tab) => tab.id))
  const removedTabs = previousTabs.filter((tab) => !alive.has(tab.id))
  if (!removedTabs.length) return

  for (const removed of removedTabs) {
    if (removed.type !== 'plugin') continue
    if (!removed.pluginId || !removed.pluginPageId) continue
    void window.electronAPI
      .closePluginView(
        removed.pluginId,
        removed.pluginPageId,
        removed.pluginScope === 'session' ? { kind: 'tab', sessionId: removed.sessionId } : { kind: 'tab' },
      )
      .catch(() => undefined)
  }

  forgetRightWorkTabs(store, removedTabs.filter(isRightWorkTab).map((tab) => tab.id))
  killRemovedTerminalPtys(previousTabs, nextTabs)
}
