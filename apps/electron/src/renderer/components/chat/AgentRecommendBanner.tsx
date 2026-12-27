/**
 * AgentRecommendBanner — Agent 模式推荐横幅
 *
 * 当 AI 通过 suggest_agent_mode 工具推荐切换到 Agent 模式时，
 * 在 ChatInput 上方展示推荐横幅（与 AskUserBanner 同风格同位置）。
 * 用户可点击"切换到 Agent 模式"按钮迁移，或点击 × 关闭。
 *
 * 迁移流程：
 * 1. 清除推荐状态（先清再切换，避免 ChatView 副作用）
 * 2. 创建 Agent 会话（绑定默认工作区）
 * 3. 将 Chat 对话历史复制到新 Agent 会话
 * 4. 切换到默认工作区 + Agent 模式
 * 5. 在 Agent 输入区显示建议提示（prompt suggestion）
 */

import * as React from 'react'
import { useAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { Sparkles, X, ArrowRight } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { pendingAgentRecommendationAtom } from '@/atoms/chat-atoms'
import {
  agentChannelIdAtom,
  agentWorkspacesAtom,
  agentSessionsAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
  agentPromptSuggestionsAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { appModeAtom } from '@/atoms/app-mode'
import { tabsAtom, activeTabIdAtom, openTab } from '@/atoms/tab-atoms'
import { resolvePreferredAgentWorkspaceId } from '@/lib/agent-workspace-selection'

export function AgentRecommendBanner(): React.ReactElement | null {
  const [recommendation, setRecommendation] = useAtom(pendingAgentRecommendationAtom)
  const store = useStore()
  const [migrating, setMigrating] = React.useState(false)

  if (!recommendation) return null

  const handleDismiss = (): void => {
    setRecommendation(null)
  }

  const handleMigrate = async (): Promise<void> => {
    if (migrating) return

    // 不在这里用 atom 判「有没有渠道」：atom 只在设置页挂载时才被赋值，
    // 首次启动直接迁移会误报「请先在设置中配置 Agent 渠道」。
    // 后端 createAgentSession 会按 会话值 → 设置 agentChannelId → 首个可用渠道 解析绑定，
    // 真的没有可用渠道时，会话界面会给出可操作的配置提示。
    const agentChannelId = store.get(agentChannelIdAtom) ?? undefined

    // 保存推荐数据后立即清除，避免模式切换时 ChatView 副作用
    const savedRecommendation = recommendation
    const { conversationId, suggestedPrompt } = savedRecommendation
    setRecommendation(null)

    setMigrating(true)
    let createdSessionId: string | undefined
    let migrated = false
    try {
      // 同一个 Chat 已经迁移过：直接打开那个 Agent 会话，不再新建、不再搬一遍历史
      // （迁移是复制而不是移动，Chat 对话仍在，重复点击会产出两份相同历史）。
      const knownSessions = await window.electronAPI.listAgentSessions()
      const alreadyMigrated = knownSessions
        .find((item) => item.sourceConversationId === conversationId && !item.archived)
      if (alreadyMigrated) {
        store.set(agentSessionsAtom, knownSessions)
        store.set(appModeAtom, 'agent')
        store.set(activeViewAtom, 'conversations')
        const tabs = store.get(tabsAtom)
        const result = openTab(tabs, {
          type: 'agent',
          sessionId: alreadyMigrated.id,
          title: alreadyMigrated.title ?? 'Agent 会话',
        })
        store.set(tabsAtom, result.tabs)
        store.set(activeTabIdAtom, result.activeTabId)
        store.set(currentAgentSessionIdAtom, alreadyMigrated.id)
        toast.success('该对话已在 Agent 模式中', { description: '已为你打开之前的会话' })
        return
      }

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

      // 4. 切换到默认工作区（确保 AgentView 能正确显示新会话）
      if (defaultWorkspaceId) {
        store.set(currentAgentWorkspaceIdAtom, defaultWorkspaceId)
        window.electronAPI.updateSettings({
          agentWorkspaceId: defaultWorkspaceId,
        }).catch(console.error)
      }

      // 5. 切换模式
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

      // 7. 在 Agent 输入区显示建议提示（用户点击后发送，而非自动发送）
      store.set(agentPromptSuggestionsAtom, (prev) => {
        const map = new Map(prev)
        map.set(session.id, suggestedPrompt)
        return map
      })

      // 8. 通知用户
      toast.success('已切换到 Agent 模式', {
        description: '对话历史已迁移到新的 Agent 会话',
      })
    } catch (error) {
      console.error('[AgentRecommendBanner] 迁移失败:', error)
      // 迁移没成功时回滚刚建的空会话，避免目标 Core 上留下孤儿。
      if (createdSessionId && !migrated) {
        const target = store.get(coreTargetsAtom)
        void window.electronAPI.deleteAgentSession(createdSessionId, { targetId: target.currentId, generation: target.generation })
          .catch((rollbackError: unknown) => console.warn('[AgentRecommendBanner] 回滚空会话失败:', rollbackError))
      }
      toast.error('切换到 Agent 模式失败')
      setRecommendation((prev) => prev ?? savedRecommendation)
    } finally {
      setMigrating(false)
    }
  }

  return (
    <div className="mx-4 mb-3 rounded-md bg-muted/40 overflow-hidden animate-in slide-in-from-bottom-2 duration-200">
      {/* 头部 */}
      <div className="px-4 pt-3 pb-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" />
            <span className="text-sm font-medium text-foreground">推荐使用 Agent 模式</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="关闭 Agent 模式推荐"
            className="text-muted-foreground"
            onClick={handleDismiss}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* 推荐理由 */}
      <div className="px-4 pb-3">
        <p className="text-sm text-foreground/80 leading-relaxed">
          {recommendation.reason}
        </p>
      </div>

      {/* 操作按钮 */}
      <div className="flex items-center justify-end px-4 pb-3">
        <Button
          variant="default"
          size="sm"
          onClick={handleMigrate}
          disabled={migrating}
          className="h-7 px-3 text-xs"
        >
          {migrating ? '切换中...' : '切换到 Agent 模式'}
          {!migrating && <ArrowRight className="size-3 ml-1" />}
        </Button>
      </div>
    </div>
  )
}
