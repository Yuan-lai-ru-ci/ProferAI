/**
 * MigrateToAgentButton — 切换到 Agent 模式按钮
 *
 * 常驻在助手消息 Action Bar 中，点击后：
 * 1. 创建 Agent 会话（绑定默认工作区）
 * 2. 迁移当前 Chat 对话历史到新 Agent 会话
 * 3. 打开 Agent 会话 Tab 并自动激活
 * 4. 通过 Sonner 通知用户已完成切换
 */

import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import { toast } from 'sonner'
import { Bot, Loader2 } from 'lucide-react'
import { MessageAction } from '@/components/ai-elements/message'
import {
  agentChannelIdAtom,
  agentWorkspacesAtom,
  agentSessionsAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { resolvePreferredAgentWorkspaceId } from '@/lib/agent-workspace-selection'
import { tabsAtom, activeTabIdAtom, openTab } from '@/atoms/tab-atoms'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { appModeAtom } from '@/atoms/app-mode'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'

interface MigrateToAgentButtonProps {
  /** 当前对话 ID */
  conversationId: string
}

/** 独立会话窗口没有 Tab 栏，跨模式迁移只能在主窗口完成。 */
const isSessionWindow = typeof window !== 'undefined' && window.location?.search?.includes('window=session')

export function MigrateToAgentButton({ conversationId }: MigrateToAgentButtonProps): React.ReactElement | null {
  const store = useStore()
  const [migrating, setMigrating] = React.useState(false)
  // 首次引导的欢迎对话：首条回复是产品写好的文案，不是模型产物，也不是用户的工作内容。
  // 允许迁移会把这段引导文字拖进一个 Agent 会话，用户看到的是一个假装在工作、实则空跑的会话。
  const isWelcomeConversation = useAtomValue(conversationsAtom)
    .find((conversation) => conversation.id === conversationId)?.isWelcome === true

  const handleMigrate = async (): Promise<void> => {
    if (migrating) return

    // 独立会话窗口没有 Tab 栏，跨模式迁移必须在主窗口完成。
    if (typeof window !== 'undefined' && window.location?.search?.includes('window=session')) {
      toast.info('独立窗口暂不支持切换到 Agent 模式，请在主窗口操作')
      return
    }

    const agentChannelId = store.get(agentChannelIdAtom)
    if (!agentChannelId) {
      toast.error('请先在设置中配置 Agent 渠道')
      return
    }

    setMigrating(true)
    let createdSessionId: string | undefined
    let migrated = false
    try {
      const workspaces = store.get(agentWorkspacesAtom)
      // 不能用 workspaces[0]：索引首项可能是已收纳工作区，会话建完会因不可见而打不开。
      const defaultWorkspaceId = resolvePreferredAgentWorkspaceId(
        workspaces,
        store.get(currentAgentWorkspaceIdAtom),
      ) ?? null

      // 1. 创建 Agent 会话
      const session = await window.electronAPI.createAgentSession(
        undefined,
        agentChannelId,
        defaultWorkspaceId ?? undefined,
      )
      createdSessionId = session.id

      // 2. 迁移 Chat 对话记录到新 Agent 会话
      await window.electronAPI.migrateChatToAgent(conversationId, session.id)
      migrated = true

      // 3. 刷新会话列表
      const sessions = await window.electronAPI.listAgentSessions()
      store.set(agentSessionsAtom, sessions)

      // 4. 切换到默认工作区
      if (defaultWorkspaceId) {
        store.set(currentAgentWorkspaceIdAtom, defaultWorkspaceId)
        window.electronAPI.updateSettings({
          agentWorkspaceId: defaultWorkspaceId,
        }).catch(console.error)
      }

      // 5. 切换到 Agent 模式
      store.set(appModeAtom, 'agent')
      store.set(activeViewAtom, 'conversations')

      // 6. 打开 Agent 会话 Tab 并激活
      const sessionTitle = session.title ?? '新 Agent 会话'
      const tabs = store.get(tabsAtom)
      const result = openTab(tabs, {
        type: 'agent',
        sessionId: session.id,
        title: sessionTitle,
      })
      store.set(tabsAtom, result.tabs)
      store.set(activeTabIdAtom, result.activeTabId)
      store.set(currentAgentSessionIdAtom, session.id)

      // 7. 通知用户
      toast.success('已切换到 Agent 模式', {
        description: '对话历史已迁移到新的 Agent 会话',
      })
    } catch (error) {
      console.error('[MigrateToAgentButton] 迁移失败:', error)
      // 迁移没成功时回滚刚建的空会话，避免目标 Core 上留下孤儿。
      if (createdSessionId && !migrated) {
        const target = store.get(coreTargetsAtom)
        void window.electronAPI.deleteAgentSession(createdSessionId, { targetId: target.currentId, generation: target.generation })
          .catch((rollbackError: unknown) => console.warn('[MigrateToAgentButton] 回滚空会话失败:', rollbackError))
      }
      toast.error('切换到 Agent 模式失败')
    } finally {
      setMigrating(false)
    }
  }

  return (
    isSessionWindow || isWelcomeConversation ? null : (
    <MessageAction
      tooltip={migrating ? '切换中...' : '切换到 Agent 模式'}
      onClick={() => { void handleMigrate() }}
      disabled={migrating}
    >
      {migrating ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <Bot className="size-3.5" />
      )}
    </MessageAction>
    )
  )
}
