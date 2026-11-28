/**
 * useRestoreTerminalTabs — 渲染进程重载后把仍在运行的终端挂回工作页。
 *
 * Cmd+R / 刷新只重建渲染进程：PTY 存活在主进程，tabsAtom 却会清空。
 * 若不恢复，终端会「凭空消失」，而 shell 进程继续在后台跑（既看不到也关不掉）。
 * 这里以主进程的终端表为准补回 Tab，视图首次挂载时再用 snapshot 回放屏幕内容。
 */

import * as React from 'react'
import { useStore } from 'jotai'
import type { TerminalState } from '@profer/shared'
import { tabsAtom } from '@/atoms/tab-atoms'
import { planTerminalTabsRestore } from '@/lib/terminal-tab'

/** 持久化的 tabs 是异步加载的，给它一个短窗口做二次补挂。 */
const RECONCILE_WINDOW_MS = 5_000

export function useRestoreTerminalTabs(): void {
  const store = useStore()

  React.useEffect(() => {
    let cancelled = false
    let terminals: TerminalState[] = []
    const cleanups: Array<() => void> = []

    const apply = (): void => {
      if (cancelled || terminals.length === 0) return
      const current = store.get(tabsAtom)
      const next = planTerminalTabsRestore(current, terminals)
      // 只恢复 Tab，不抢当前激活项：用户刷新前在看什么，刷新后还应看什么。
      if (next !== current) store.set(tabsAtom, next as typeof current)
    }

    void (async () => {
      try {
        terminals = await window.electronAPI.listTerminals()
      } catch {
        return
      }
      if (cancelled || terminals.length === 0) return
      apply()
      const unsubscribe = store.sub(tabsAtom, apply)
      const timer = setTimeout(unsubscribe, RECONCILE_WINDOW_MS)
      cleanups.push(() => { clearTimeout(timer); unsubscribe() })
    })()

    return () => {
      cancelled = true
      for (const cleanup of cleanups) cleanup()
    }
  }, [store])
}