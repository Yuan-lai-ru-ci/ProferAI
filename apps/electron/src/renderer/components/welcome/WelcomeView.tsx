/**
 * WelcomeView — 主区域空状态启动器
 *
 * 当没有打开任何标签页时：
 * 1. 优先复用现有会话（打开最近的一个）
 * 2. 没有现有会话时，创建一个 draft 会话（不在侧边栏显示）
 *
 * 这样用户直接看到完整的 ChatView/AgentView（含全功能输入框），
 * 发送第一条消息后 draft 标记自动移除，会话出现在侧边栏。
 */

import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { appModeAtom } from '@/atoms/app-mode'
import { currentAgentWorkspaceIdAtom, agentSettingsReadyAtom } from '@/atoms/agent-atoms'
import { tabsAtom, activeTabIdAtom, openTab } from '@/atoms/tab-atoms'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { navigateWindowSession } from '@/lib/app-windows'
import { useCoreTargetReady } from '@/lib/core-readiness'
import { useCreateSession } from '@/hooks/useCreateSession'

export function WelcomeView(): React.ReactElement {
  const mode = useAtomValue(appModeAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const agentSettingsReady = useAtomValue(agentSettingsReadyAtom)
  const coreReady = useCoreTargetReady()
  const draftSessionIds = useAtomValue(draftSessionIdsAtom)
  const store = useStore()
  const { createChat, createAgent } = useCreateSession()
  const initRef = React.useRef<string | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const [retryToken, setRetryToken] = React.useState(0)

  // 将高频变化的值收集到 ref 中，避免污染 useEffect 依赖数组（否则 tabs/draftSessionIds
  // 引用变化会导致重复触发，而 createChat/createAgent 每次渲染都是新引用）
  const latestRef = React.useRef({
    draftSessionIds,
    currentWorkspaceId,
    createChat,
    createAgent,
  })
  latestRef.current = {
    draftSessionIds,
    currentWorkspaceId,
    createChat,
    createAgent,
  }

  React.useEffect(() => {
    // 如果已经为当前模式初始化过，则跳过
    if (initRef.current === mode) return
    // Core 未就绪时不拉取/不创建会话；就绪后本 effect 重新执行。
    if (!coreReady) return
    // Agent 模式需等待 settings 就绪（workspaceId 等异步加载完成）
    if (mode === 'agent' && !agentSettingsReady) return

    // 标记当前 mode 的请求，用于取消过期的异步回调
    const currentMode = mode
    let cancelled = false
    initRef.current = mode
    setLoadError(false)

    const restore = (type: 'chat' | 'agent', item: { id: string; title: string }) =>
      navigateWindowSession(store, { type, sessionId: item.id }, () => {
        if (cancelled || initRef.current !== currentMode) return
        const result = openTab(store.get(tabsAtom), { type, sessionId: item.id, title: item.title })
        store.set(tabsAtom, result.tabs)
        store.set(activeTabIdAtom, result.activeTabId)
      }, false)

    const handleFailure = (error: unknown): void => {
      console.error('[WelcomeView] 初始化会话列表失败:', error)
      if (!cancelled && initRef.current === currentMode) setLoadError(true)
    }

    // 从后端 IPC 拿最新数据，避免 HMR 导致 atoms 重置为空时重复创建会话
    if (currentMode === 'chat') {
      window.electronAPI.listConversations().then(async (freshConversations) => {
        if (cancelled || initRef.current !== currentMode) return
        const {
          draftSessionIds: currentDrafts,
          createChat: currentCreateChat,
        } = latestRef.current

        const existing = freshConversations.find(
          (c) => !c.archived && !currentDrafts.has(c.id),
        )
        if (existing && await restore('chat', existing) !== 'other') return
        if (cancelled || initRef.current !== currentMode) return
        currentCreateChat({ draft: true })
      }).catch(handleFailure)
    } else {
      window.electronAPI.listAgentSessions().then(async (freshSessions) => {
        if (cancelled || initRef.current !== currentMode) return
        const {
          draftSessionIds: currentDrafts,
          currentWorkspaceId: currentWs,
          createAgent: currentCreateAgent,
        } = latestRef.current

        const existing = freshSessions.find(
          (s) => !s.archived && !s.draft && s.workspaceId === currentWs && !currentDrafts.has(s.id),
        )
        if (existing && await restore('agent', existing) !== 'other') return
        if (cancelled || initRef.current !== currentMode) return
        currentCreateAgent({ draft: true })
      }).catch(handleFailure)
    }
    return () => { cancelled = true; initRef.current = null }
  }, [mode, agentSettingsReady, coreReady, store, retryToken])

  if (loadError) {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <AlertCircle className="size-6 text-destructive-text" aria-hidden="true" />
        <p className="text-sm text-foreground">无法加载会话列表</p>
        <p className="max-w-xs text-xs text-muted-foreground">请检查当前内核或本地存储状态后重试。</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            initRef.current = null
            setRetryToken((prev) => prev + 1)
          }}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />重试
        </Button>
      </div>
    )
  }

  // 短暂的过渡状态（通常几十毫秒内就会被 TabContent 替换）
  return (
    <div role="status" aria-label="正在准备会话" className="flex h-full items-center justify-center">
      <Loader2 className="size-5 animate-spin text-muted-foreground/60 motion-reduce:animate-none" aria-hidden="true" />
    </div>
  )
}
