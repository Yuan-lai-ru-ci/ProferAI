/**
 * useSyncActiveTabSideEffects — 将"新激活标签"的副作用同步到全局原子
 *
 * 标签页切换/关闭时，需要把 appMode、currentConversationId、
 * currentAgentSessionId、currentAgentWorkspaceId、unviewedCompletedSessionIds
 * 等全局状态同步到新激活的标签。该逻辑原本在 TabBar.handleClose 和
 * GlobalShortcuts.handleCloseTab 中各写一份，此 hook 统一封装，避免
 * 两处出现细节漂移（历史上 GlobalShortcuts 曾漏掉清除 unviewedCompleted
 * 与该条分支对齐）。
 */

import { useCallback } from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { windowBootstrapAtom } from '@/atoms/app-windows'
import { appModeAtom } from '@/atoms/app-mode'
import { currentConversationIdAtom } from '@/atoms/chat-atoms'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
  unviewedCompletedSessionIdsAtom,
} from '@/atoms/agent-atoms'
import type { TabItem } from '@/atoms/tab-atoms'

export type SyncActiveTabSideEffects = (newActiveTab: TabItem | null) => void

export function useSyncActiveTabSideEffects(): SyncActiveTabSideEffects {
  const store = useStore()
  const setAppMode = useSetAtom(appModeAtom)
  const setCurrentConversationId = useSetAtom(currentConversationIdAtom)
  const setCurrentAgentSessionId = useSetAtom(currentAgentSessionIdAtom)
  const setCurrentAgentWorkspaceId = useSetAtom(currentAgentWorkspaceIdAtom)
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const appMode = useAtomValue(appModeAtom)

  return useCallback<SyncActiveTabSideEffects>(
    (newActiveTab) => {
      if (!newActiveTab) {
        // 所有标签都已关闭
        setCurrentConversationId(null)
        setCurrentAgentSessionId(null)
        return
      }

      if (newActiveTab.type === 'plugin') {
        setAppMode('scratch')
        setCurrentConversationId(null)
        setCurrentAgentSessionId(null)
        setCurrentAgentWorkspaceId(null)
        return
      }

      if (newActiveTab.type === 'chat') {
        setAppMode('chat')
        setCurrentConversationId(newActiveTab.sessionId)
        setCurrentAgentSessionId(null)
        return
      }

      if (newActiveTab.type === 'scratch') return

      if (newActiveTab.type === 'tutorial' || newActiveTab.type === 'frp-guide') {
        // 文档页沿用 Agent 模式时保留右侧文件面板。
        setCurrentConversationId(null)
        if (appMode !== 'agent') {
          setCurrentAgentSessionId(null)
        }
        return
      }

      // Agent / 会话预览
      setAppMode('agent')
      setCurrentAgentSessionId(newActiveTab.sessionId)
      setCurrentConversationId(null)

      // 清除该会话的"已完成未查看"标记
      setUnviewedCompleted((prev) => {
        if (!prev.has(newActiveTab.sessionId)) return prev
        const next = new Set(prev)
        next.delete(newActiveTab.sessionId)
        return next
      })

      // 同步 workspace
      const session = agentSessions.find((s) => s.id === newActiveTab.sessionId)
      if (session?.workspaceId) {
        setCurrentAgentWorkspaceId(session.workspaceId)
        if (store.get(coreTargetsAtom).currentId === 'local' && store.get(windowBootstrapAtom)?.isPrimary !== false) window.electronAPI.updateSettings({
          agentWorkspaceId: session.workspaceId,
        }).catch(console.error)
      }
    },
    [
      store,
      appMode,
      setAppMode,
      setCurrentConversationId,
      setCurrentAgentSessionId,
      setCurrentAgentWorkspaceId,
      setUnviewedCompleted,
      agentSessions,
    ],
  )
}
