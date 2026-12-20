/**
 * use-left-sidebar.ts — 侧边栏状态与业务逻辑 hook
 *
 * 从 LeftSidebar 主组件抽离的全部 state / handler / 派生数据。
 * 主组件只负责 props 透传与组装 rail / expanded-sidebar 两个视图；
 * rail.tsx 与 expanded-sidebar.tsx 通过解构本 hook 返回值读取状态。
 */

import * as React from 'react'
import { useAtom, useSetAtom, useAtomValue, useStore } from 'jotai'
import { toast } from 'sonner'
import { sessionDeletionFeedback } from '@/domains/session-deletion/feedback-instance'
import { toIpcErrorText } from '@/lib/ipc-error-text'
import { interfaceVariantAtom } from '@/atoms/theme'
import { activeViewAtom } from '@/atoms/active-view'
import { automationFormAtom, automationsAtom } from '@/atoms/automation-atoms'
import { appModeAtom, type AppMode } from '@/atoms/app-mode'
import { useSwitchAppMode } from '@/hooks/useSwitchAppMode'
import { settingsTabAtom, settingsOpenAtom } from '@/atoms/settings-tab'
import {
  conversationsAtom,
  currentConversationIdAtom,
  selectedModelAtom,
  streamingConversationIdsAtom,
  conversationModelsAtom,
  conversationContextLengthAtom,
  conversationThinkingEnabledAtom,
  conversationParallelModeAtom,
  conversationDraftsAtom,
} from '@/atoms/chat-atoms'
import {
  agentSessionsAtom,
  agentSDKMessagesCacheAtom,
  resolvedBlobMessagesAtom,
  currentAgentSessionIdAtom,
  agentSessionIndicatorMapAtom,
  unviewedCompletedSessionIdsAtom,
  agentChannelIdAtom,
  agentModelIdAtom,
  agentSessionChannelMapAtom,
  agentSessionModelMapAtom,
  agentSessionPathMapAtom,
  currentAgentWorkspaceIdAtom,
  agentWorkspacesAtom,
  workspaceCapabilitiesVersionAtom,
  agentDiffPanelTabAtom,
  agentSidePanelOpenAtom,
  agentDiffRefreshVersionAtom,
  agentDiffUnseenChangesAtom,
  agentDiffUnseenFilesAtom,
  agentDiffDataAtom,
  agentStreamingStatesAtom,
  liveMessagesMapAtom,
  liveMessagesAtomFamily,
  agentSessionPendingFilesAtom,
  agentSessionStreamingStateAtomFamily,
  agentSessionDraftAtomFamily,
  agentSessionDraftHtmlAtomFamily,
  agentSessionDraftsAtom,
  agentSessionDraftHtmlAtom,
  agentPendingFilesAtomFamily,
  backgroundTasksAtomFamily,
  sessionPersistedPermissionModeAtom,
  sessionExistsAtom,
  agentStreamErrorsAtom,
  agentPromptSuggestionsAtom,
  agentTurnSuggestionsAtom,
  allPendingPermissionRequestsAtom,
  allPendingAskUserRequestsAtom,
  askUserAnswersAtom,
  allPendingExitPlanRequestsAtom,
} from '@/atoms/agent-atoms'
import type { SessionIndicatorStatus } from '@/atoms/agent-atoms'
import { agentGoalsAtom, goalStatusBySessionAtom } from '@/atoms/goal-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { coreTargetReady, isCoreSwitchError } from '@/lib/core-readiness'
import { summarizeGoalRailCounts } from '@/domains/goal/goal-display-policy'
import { startVisibleInterval } from '@/lib/visible-interval'
import { previewFileMapAtom, previewFilesByTabAtom } from '@/atoms/preview-atoms'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
// 只从 preview-cache 取清缓存入口：直接 import DiffTabContent 会把整棵预览子树拖进入口 chunk
import { clearPreviewCacheForSession } from '@/components/diff/preview-cache'
import {
  tabsAtom,
  activeTabIdAtom,
  activeSessionIdAtom,
  sidebarCollapsedAtom,
  closeTabKeepingMode,
  closeArchivedSessionTabs,
  updateTabTitle,
  tabMruAtom,
} from '@/atoms/tab-atoms'
import { userProfileAtom } from '@/atoms/user-profile'
import { authStatusAtom } from '@/atoms/identity-atoms'
import { sidebarViewModeAtom, workspaceSortModeAtom } from '@/atoms/sidebar-atoms'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { hasUpdateAtom } from '@/atoms/updater'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { hasEnvironmentIssuesAtom } from '@/atoms/environment'
import { promptConfigAtom, selectedPromptIdAtom, conversationPromptIdAtom } from '@/atoms/system-prompt-atoms'
import { calendarEventsAtom, planningTabAtom, todosAtom, type PlanningTab } from '@/atoms/planning-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import {
  bindProjectFolderFromPicker,
  createProjectPickerDeps,
  openProjectFolderFromPicker,
  relocateProjectFromPicker,
  toProjectErrorMessage,
  type ProjectPickOutcome,
} from '@/hooks/useProjectActions'
import { useShortcut } from '@/hooks/useShortcut'
import { useSyncActiveTabSideEffects } from '@/hooks/useSyncActiveTabSideEffects'
import { detectIsMac } from '@profer/ui'
import { navigationController } from '@/lib/navigation-controller'
import type { NavigationAction } from '@/lib/navigation-actions'
import {
  mergeFetchedAgentSessions,
  replaceAgentSessionInFreshnessOrder,
  sortAgentSessionsByUpdatedAtDesc,
  syncDraftSessionId,
  upsertAgentSession,
} from '@/lib/agent-session-list'
import type { AgentSessionMeta, AgentWorkspace, WorkspaceCapabilities } from '@profer/shared'
import { getVisibleAgentWorkspaces } from '@/lib/product-feature-flags'
import { applySessionUnreadToMemoryIds, getSessionCompletionStateEntry } from '@/lib/session-unread-menu'
import { resolveTabsAfterWorkspaceDelete } from './workspace-delete-tabs'
import { killRemovedTerminalPtys } from '@/lib/terminal-tab'
import { releaseRemovedTabResources } from '@/lib/closed-tab-resources'
import { noteExplicitUnreadRead } from '@/lib/agent-unread-transition'

import {
  groupByDate,
  toggleSetEntry,
  deleteSetEntry,
  sliceGroupsByCount,
  workspaceNameCollator,
  getNextWorkspaceSortMode,
  resolveDeleteShortcutAction,
} from './sidebar-utils'
import { closeDeletedSessionTabs, deleteChatConversation, type DeleteConfirmation } from './chat-delete'
import {
  collectDelegatedDeletionSessionIds,
  getSyncableDelegatedChildren,
  PROJECT_SESSION_EXPAND_STEP,
  sortProjectSessions,
} from './session-tree'
import { enterableViewSelector, focusEnterableViewItem, planningSectionOf } from './navigation-items'
import type { AgentProjectGroup } from './session-items'


/** 项目根路径可用性映射是否等价：内容未变时保留旧引用，避免每次聚焦重新渲染整棵项目树 */
function isSameProjectPathStatus(
  prev: Map<string, 'ok' | 'missing'>,
  next: Map<string, 'ok' | 'missing'>,
): boolean {
  if (prev.size !== next.size) return false
  for (const [id, status] of next) {
    if (prev.get(id) !== status) return false
  }
  return true
}

export function useLeftSidebar() {
  const [activeView, setActiveView] = useAtom(activeViewAtom)
  // 持续持有最新 activeView 的稳定引用，供 navigation consumer（useEffect [] 注册一次）
  // 读取最新视图状态，避免陈旧闭包（不能在 [] 闭包里直接读 activeView 变量）。
  const activeViewRef = React.useRef(activeView)
  activeViewRef.current = activeView
  const authStatus = useAtomValue(authStatusAtom)
  const coreTargetState = useAtomValue(coreTargetsAtom)
  // Core 尚在启动时（starting/connecting）不发目录请求；就绪后 effect 重新执行。
  const coreReady = coreTargetReady(coreTargetState)
  const isRemoteCore = coreTargetState.currentId !== 'local'
  const setAutomationForm = useSetAtom(automationFormAtom)
  const automations = useAtomValue(automationsAtom)
  const setAutomations = useSetAtom(automationsAtom)
  const automationCount = automations.length
  // Goal 入口计数：live 数与规划中心上半部分同口径（含暂停、受阻、预算耗尽），
  // 但「执行中」只算真正在跑的，角标只在需要你介入时亮。
  // 之前把暂停也写成「进行中」，且只要有目标就亮角标，读起来像「有 N 件事等你」。
  // 入口已雪藏（GOAL_OVERVIEW_ENTRY_ENABLED=false）：这里照常计算，hooks 不能条件调用；
  // 成本只是一次 atom 订阅，恢复开关即生效。
  const agentGoals = useAtomValue(agentGoalsAtom)
  const goalRailCounts = React.useMemo(() => summarizeGoalRailCounts(agentGoals.values()), [agentGoals])
  // 规划中心拆成 rail 三个入口后，每个入口的计数与选中态都读同一份数据：
  // 选中态由 activeView + planningTab 共同决定，计数只做提示，不参与导航逻辑。
  const [planningTab, setPlanningTab] = useAtom(planningTabAtom)
  const planningTabRef = React.useRef(planningTab)
  planningTabRef.current = planningTab
  const todos = useAtomValue(todosAtom)
  const calendarEvents = useAtomValue(calendarEventsAtom)
  const todoOpenCount = React.useMemo(
    () => todos.filter((todo) => todo.status === 'open').length,
    [todos],
  )
  const todayCalendarCount = React.useMemo(() => {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const from = start.getTime()
    const to = end.getTime()
    // 日程页同时展示事件与到期 Todo，入口计数也跟着算在一起，
    // 避免 rail 说「今天 0 个安排」但点进去日历上排着待办。
    const eventCount = calendarEvents.filter((event) => event.startAt >= from && event.startAt < to).length
    const todoCount = todos.filter((todo) => todo.dueAt !== undefined && todo.dueAt >= from && todo.dueAt < to).length
    return eventCount + todoCount
  }, [calendarEvents, todos])
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const [conversations, setConversations] = useAtom(conversationsAtom)
  const [currentConversationId, setCurrentConversationId] = useAtom(currentConversationIdAtom)
  const draftSessionIds = useAtomValue(draftSessionIdsAtom)
  const setDraftSessionIds = useSetAtom(draftSessionIdsAtom)

  // 输入框草稿标记：订阅两个 draft map，任一命中即认为该会话输入框里有未发送内容。
  // 输入框每次按键会重写整 Map（AgentView 已用 family 切片避免自身重渲染），
  // 侧边栏需聚合展示，只能订阅整 Map；行数有限，可接受。
  const agentDraftMap = useAtomValue(agentSessionDraftsAtom)
  const agentDraftHtmlMap = useAtomValue(agentSessionDraftHtmlAtom)
  const conversationDraftMap = useAtomValue(conversationDraftsAtom)
  const allPendingAskUserRequests = useAtomValue(allPendingAskUserRequestsAtom)
  const askUserAnswers = useAtomValue(askUserAnswersAtom)
  /** 输入框有内容的 Agent 会话 ID 集合（markdown + html 任一命中，或 AskUser 提问填写中） */
  const agentDraftIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const id of agentDraftMap.keys()) ids.add(id)
    for (const id of agentDraftHtmlMap.keys()) ids.add(id)
    // AskUser 提问填写中：会话的当前请求已有答案草稿（含默认选中），视为有待回答的填写内容
    for (const [sessionId, requests] of allPendingAskUserRequests) {
      const current = requests[0]
      if (!current) continue
      const answers = askUserAnswers.get(current.requestId)
      if (answers && answers.size > 0) ids.add(sessionId)
    }
    return ids
  }, [agentDraftMap, agentDraftHtmlMap, allPendingAskUserRequests, askUserAnswers])
  const setAgentMessagesCache = useSetAtom(agentSDKMessagesCacheAtom)
  const setResolvedBlobMessages = useSetAtom(resolvedBlobMessagesAtom)

  // 键盘与手柄共用左栏的 DOM 顺序；项目标题和会话行采用 roving focus。
  React.useEffect(() => {
    return navigationController.register((action: NavigationAction) => {
      const focused = document.activeElement
      const current = focused?.closest<HTMLElement>('[data-profer-navigation-item]')
      if (!current) return false
      // mode 切换按钮是独立的“开关”，不参与下面这条纵向主链；否则从项目往上
      // 会跳到 agent/chat 切换按钮，破坏“区专管左右切模式”的直觉。
      const items = Array.from(document.querySelectorAll<HTMLElement>('[data-profer-navigation-item]'))
        .filter((item) => item.dataset.proferNavigationItem !== 'mode')
      const index = items.indexOf(current)
      if (index < 0) return false

      if (action === 'previous' || action === 'next') {
        const delta = action === 'next' ? 1 : -1
        const target = items[index + delta]
        // 主链最顶（新建会话）再↑：进入顶部的 mode 切换按钮（预选态跟随当前激活）。
        if (!target && action === 'previous') {
          const modeBtn = document.querySelector<HTMLElement>(
            '[data-profer-navigation-item="mode"][data-profer-navigation-active="true"]',
          ) || document.querySelector<HTMLElement>('[data-profer-navigation-item="mode"]')
          if (modeBtn) {
            modeBtn.focus()
            return true
          }
        }
        if (!target) {
          // 已在边界：不再消费该方向，让外层（NavigationInputProvider）把焦点
          // 穿出左栏回到主内容/编辑框，避免用户上到 Agent 后按↓被“吃掉”而卡死。
          return false
        }
        target.focus()
        target.scrollIntoView({ block: 'nearest' })
        return true
      }
      if (action === 'confirm') {
        current.click()
        return true
      }
      // 全屏可进入视图（规划中心三入口 / Agent 技能 / Agent 记忆）的“进入/返回”：
      // - right（→/手柄右拨）：进入对应视图并移交焦点进内容区；已激活则只移交焦点，
      //   绝不靠再次 right 切回对话区（否则会“按一下右又跳回对话”）。
      // - left（←）：仅当已在对应视图时返回对话区（复用 onClick toggle 语义）。
      const navItem = current.dataset.proferNavigationItem
      const planningSection = planningSectionOf(navItem)
      const isEnterableView = Boolean(navItem && enterableViewSelector(navItem))
      if ((planningSection || isEnterableView) && (action === 'left' || action === 'right')) {
        // 规划中心三个入口共享 activeView='planning'，选中态还要看当前分区，
        // 否则在 Todo 页按 → 到「日程」只会移交焦点而不切分区。
        const isActive = planningSection
          ? activeViewRef.current === 'planning' && planningTabRef.current === planningSection
          : activeViewRef.current === navItem
        if (action === 'right') {
          if (!isActive) current.click() // 未激活才进入（避免 toggle 回对话）
          focusEnterableViewItem(navItem!) // 已激活/刚进入都移交焦点进内容区
        } else if (isActive) {
          current.click() // left + 已在对应视图：切回对话区
        }
        return true
      }
      if (current.dataset.proferNavigationItem === 'project' && (action === 'left' || action === 'right')) {
        const expanded = current.getAttribute('aria-expanded') === 'true'
        if ((action === 'left' && expanded) || (action === 'right' && !expanded)) {
          current.querySelector<HTMLElement>('[data-project-collapse]')?.click()
          return true
        }
      }
      return false
    }, 20)
  }, [])

  /** 待删除对话 ID，非空时显示确认弹窗 */
  const [pendingDelete, setPendingDelete] = React.useState<DeleteConfirmation | null>(null)
  const pendingDeleteId = pendingDelete?.id ?? null
  const setPendingDeleteId = React.useCallback((id: string | null) => {
    setPendingDelete(id === null ? null : { id, targetId: coreTargetState.currentId, generation: coreTargetState.generation })
  }, [coreTargetState.currentId, coreTargetState.generation])
  /** 待删除项目 ID，非空时显示项目删除确认弹窗 */
  const [pendingDeleteWorkspaceId, setPendingDeleteWorkspaceId] = React.useState<string | null>(null)
  const [deletingWorkspaceId, setDeletingWorkspaceId] = React.useState<string | null>(null)
  /** 待迁移会话 ID，非空时显示迁移对话框 */
  const [moveTargetId, setMoveTargetId] = React.useState<string | null>(null)
  /** 每个项目额外展开显示的会话数量（每次点击"显示更多" +10），未点击则为 0 或无值 */
  const [expandedExtraCountMap, setExpandedExtraCountMap] = React.useState<Map<string, number>>(new Map())
  /** 记录被用户手动折叠的工作区 ID（点击项目行时折叠/展开）。刻意不持久化：折叠被视为临时查看行为，刷新/重启后恢复默认展开 */
  const [collapsedWorkspaceIds, setCollapsedWorkspaceIds] = React.useState<Set<string>>(new Set())
  /** 记录已展开的关联会话母行（委派子会话 / 探索分支共用）；默认收起，避免批量派遣后撑满侧栏 */
  const [expandedRelatedParentIds, setExpandedRelatedParentIds] = React.useState<Set<string>>(new Set())
  /** 项目拖拽排序状态 */
  const [dragProjectId, setDragProjectId] = React.useState<string | null>(null)
  const [projectDropIndicator, setProjectDropIndicator] = React.useState<{ id: string; position: 'before' | 'after' } | null>(null)
  /** 新建项目弹窗：先选入口（绑定文件夹 / 打开已有 / Profer 托管目录），托管目录再填名称 */
  const [createProjectDialogOpen, setCreateProjectDialogOpen] = React.useState(false)
  const [createProjectMode, setCreateProjectMode] = React.useState<'choose' | 'managed' | 'remote-path' | 'remote-open-path'>('choose')
  const [newProjectName, setNewProjectName] = React.useState('')
  const [remoteProjectPath, setRemoteProjectPath] = React.useState('')
  const [pendingRelocateWorkspaceId, setPendingRelocateWorkspaceId] = React.useState<string | null>(null)
  /** 目录选择/绑定的在途标记：防止连点重复绑定 */
  const [projectPickerBusy, setProjectPickerBusy] = React.useState(false)
  /** project 工作区根路径可用性；missing 时在项目行显示「项目路径不可用」 */
  const [projectPathStatus, setProjectPathStatus] = React.useState<Map<string, 'ok' | 'missing'>>(new Map())
  const projectSelectionRequestRef = React.useRef(0)
  const [relativeTimeNow, setRelativeTimeNow] = React.useState(() => Date.now())
  const [userProfile, setUserProfile] = useAtom(userProfileAtom)
  const selectedModel = useAtomValue(selectedModelAtom)
  const streamingIds = useAtomValue(streamingConversationIdsAtom)
  const mode = useAtomValue(appModeAtom)
  const isMac = React.useMemo(() => detectIsMac(), [])
  const hasUpdate = useAtomValue(hasUpdateAtom)
  const hasEnvironmentIssues = useAtomValue(hasEnvironmentIssuesAtom)
  const promptConfig = useAtomValue(promptConfigAtom)
  const setSelectedPromptId = useSetAtom(selectedPromptIdAtom)
  const interfaceVariant = useAtomValue(interfaceVariantAtom)
  const isClassic = interfaceVariant === 'classic'

  // Agent 模式状态
  const [agentSessions, setAgentSessions] = useAtom(agentSessionsAtom)
  const [currentAgentSessionId, setCurrentAgentSessionId] = useAtom(currentAgentSessionIdAtom)
  const agentIndicatorMap = useAtomValue(agentSessionIndicatorMapAtom)
  // 行首 Goal 标记的数据源：只含 status 的稳定投影，Goal 心跳刷新不会让整列会话行重渲染
  const goalStatusMap = useAtomValue(goalStatusBySessionAtom)
  const unviewedCompletedSessionIds = useAtomValue(unviewedCompletedSessionIdsAtom)
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom)
  const agentChannelId = useAtomValue(agentChannelIdAtom)
  const agentModelId = useAtomValue(agentModelIdAtom)
  const setSessionChannelMap = useSetAtom(agentSessionChannelMapAtom)
  const setSessionModelMap = useSetAtom(agentSessionModelMapAtom)
  const setSessionPathMap = useSetAtom(agentSessionPathMapAtom)
  const [currentWorkspaceId, setCurrentWorkspaceId] = useAtom(currentAgentWorkspaceIdAtom)
  const [workspaces, setWorkspaces] = useAtom(agentWorkspacesAtom)
  // 项目列表排序方式（持久化到 localStorage）
  const [workspaceSortMode, setWorkspaceSortMode] = useAtom(workspaceSortModeAtom)
  /** 工作区切换高亮：记录最近一次切换的时间戳，用于短暂高亮目标工作区 */
  const [workspaceSwitchTs, setWorkspaceSwitchTs] = React.useState(0)
  const prevWorkspaceIdRef = React.useRef(currentWorkspaceId)
  if (currentWorkspaceId !== prevWorkspaceIdRef.current && currentWorkspaceId) {
    prevWorkspaceIdRef.current = currentWorkspaceId
    // 延迟到下一帧设置，避免在 render 中 setState
    setTimeout(() => setWorkspaceSwitchTs(Date.now()), 0)
  }
  /** 稳定 setter：工作区内容未变时保留旧引用，避免级联重渲染 */
  const setWorkspacesStable = React.useCallback((next: AgentWorkspace[]) => {
    setWorkspaces((prev) => {
      if (prev.length !== next.length) return next
      const same = prev.every((w, i) =>
        w.id === next[i]?.id && w.updatedAt === next[i]?.updatedAt && w.isDeleted === next[i]?.isDeleted
      )
      return same ? prev : next
    })
  }, [setWorkspaces])
  const setMode = useSetAtom(appModeAtom)

  /** project 工作区的根路径目标：只探测 project 模式，managed 不需要 */
  const projectRootTargets = React.useMemo(
    () => workspaces
      .filter((workspace) => (
        workspace.storageMode === 'project' &&
        typeof workspace.rootPath === 'string' &&
        workspace.rootPath.length > 0
      ))
      .map((workspace) => ({ id: workspace.id, rootPath: workspace.rootPath as string })),
    [workspaces],
  )
  const projectRootSignature = React.useMemo(
    () => projectRootTargets.map((target) => `${target.id}\u0000${target.rootPath}`).join('\u0001'),
    [projectRootTargets],
  )
  const projectRootTargetsRef = React.useRef(projectRootTargets)
  projectRootTargetsRef.current = projectRootTargets

  // 路径可用性只在工作区列表变化与窗口聚焦时探测：只读 stat，不自动重建目录（I4）
  React.useEffect(() => {
    const targets = projectRootTargetsRef.current
    if (targets.length === 0) {
      setProjectPathStatus((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }
    let cancelled = false
    const probe = (): void => {
      window.electronAPI
        .checkPathsType(targets.map((target) => target.rootPath))
        .then(({ directories }) => {
          if (cancelled) return
          const available = new Set(directories)
          const next = new Map<string, 'ok' | 'missing'>()
          for (const target of targets) {
            next.set(target.id, available.has(target.rootPath) ? 'ok' : 'missing')
          }
          setProjectPathStatus((prev) => (isSameProjectPathStatus(prev, next) ? prev : next))
        })
        .catch(() => {
          // 探测失败保持上一次结论，不用“不可用”误报
        })
    }
    probe()
    window.addEventListener('focus', probe)
    return () => {
      cancelled = true
      window.removeEventListener('focus', probe)
    }
  }, [projectRootSignature])

  // 当前项目能力（MCP + Skill 计数）
  const [capabilities, setCapabilities] = React.useState<WorkspaceCapabilities | null>(null)
  const capabilitiesVersion = useAtomValue(workspaceCapabilitiesVersionAtom)

  // 账号能力：free 用户限 1 个团队工作区
  const [accountCaps, setAccountCaps] = React.useState<{ membershipTier: string; canSelfConfig: boolean }>({ membershipTier: 'free', canSelfConfig: false })
  React.useEffect(() => {
    window.electronAPI.getAccountCapabilities().then((caps) => {
      setAccountCaps({ membershipTier: caps.membershipTier, canSelfConfig: caps.canSelfConfig })
    }).catch(() => {})
  }, [])

  // Tab 状态
  const [tabs, setTabs] = useAtom(tabsAtom)
  const [activeTabId, setActiveTabId] = useAtom(activeTabIdAtom)
  // 会话高亮按"激活 Tab 所属会话"判定：预览 Tab 激活时其 owner 会话仍保持高亮
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const [sidebarCollapsed, setSidebarCollapsed] = useAtom(sidebarCollapsedAtom)
  const openSession = useOpenSession()
  const syncActiveTabSideEffects = useSyncActiveTabSideEffects()
  const store = useStore()

  // 归档 & 搜索状态
  const [viewMode, setViewMode] = useAtom(sidebarViewModeAtom)

  // ===== 列表渐进渲染：先渲染可见数量（40 条），空闲时批量补全 =====
  const INITIAL_LIST_COUNT = 40
  const LIST_BATCH_SIZE = 40
  const [progressiveCount, setProgressiveCount] = React.useState(INITIAL_LIST_COUNT)
  // 模式/视图切换时重置为初始数量，保证首屏只渲染可见部分
  const progressiveResetKey = `${mode}-${viewMode}`
  React.useEffect(() => {
    setProgressiveCount(INITIAL_LIST_COUNT)
  }, [progressiveResetKey])
  // 空闲时继续补全，直到全部渲染（硬上限避免空转）
  React.useEffect(() => {
    if (progressiveCount >= 1000) return
    const handle = window.requestIdleCallback(
      () => setProgressiveCount((c) => c + LIST_BATCH_SIZE),
      { timeout: 300 },
    )
    return () => window.cancelIdleCallback(handle)
  }, [progressiveCount, progressiveResetKey])
  const setSearchDialogOpen = useSetAtom(searchDialogOpenAtom)

  React.useEffect(() => {
    // 会话列表相对时间（“刚刚 / N 分钟前”）是纯展示：页面隐藏时暂停，恢复可见后重新计时。
    return startVisibleInterval(() => setRelativeTimeNow(Date.now()), 60_000)
  }, [])

  // 当 activeTabId 变化时，自动滚动侧边栏使选中项可见
  React.useEffect(() => {
    if (!activeTabId) return
    const rafId = requestAnimationFrame(() => {
      const el = document.querySelector('.agent-session-item-active, .session-item-selected')
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(rafId)
  }, [activeTabId])

  // per-conversation/session Map atoms（删除时清理）
  const setConvModels = useSetAtom(conversationModelsAtom)
  const setConvContextLength = useSetAtom(conversationContextLengthAtom)
  const setConvThinking = useSetAtom(conversationThinkingEnabledAtom)
  const setConvParallel = useSetAtom(conversationParallelModeAtom)
  const setConvPromptId = useSetAtom(conversationPromptIdAtom)
  const setPreviewFile = useSetAtom(previewFileMapAtom)
  const setPreviewFilesByTab = useSetAtom(previewFilesByTabAtom)
  const setBrowserState = useSetAtom(browserStateMapAtom)
  const setDiffPanelTab = useSetAtom(agentDiffPanelTabAtom)
  const setDiffRefreshVersion = useSetAtom(agentDiffRefreshVersionAtom)
  const setDiffUnseen = useSetAtom(agentDiffUnseenChangesAtom)
  const setDiffUnseenFiles = useSetAtom(agentDiffUnseenFilesAtom)
  const setDiffData = useSetAtom(agentDiffDataAtom)
  const setStreamingStates = useSetAtom(agentStreamingStatesAtom)
  const setLiveMessagesMap = useSetAtom(liveMessagesMapAtom)
  const setSessionPendingFiles = useSetAtom(agentSessionPendingFilesAtom)
  const setAgentStreamErrors = useSetAtom(agentStreamErrorsAtom)
  const setAgentPromptSuggestions = useSetAtom(agentPromptSuggestionsAtom)
  const setAgentTurnSuggestions = useSetAtom(agentTurnSuggestionsAtom)
  const setAllPendingPermissionRequests = useSetAtom(allPendingPermissionRequestsAtom)
  const setAllPendingAskUserRequests = useSetAtom(allPendingAskUserRequestsAtom)
  const setAskUserAnswers = useSetAtom(askUserAnswersAtom)
  const setAllPendingExitPlanRequests = useSetAtom(allPendingExitPlanRequestsAtom)

  /** 清理 per-conversation/session Map atoms 条目 */
  const cleanupMapAtoms = React.useCallback((id: string) => {
    const deleteKey = <T,>(prev: Map<string, T>): Map<string, T> => {
      if (!prev.has(id)) return prev
      const map = new Map(prev)
      map.delete(id)
      return map
    }
    setConvModels(deleteKey)
    setConvContextLength(deleteKey)
    setConvThinking(deleteKey)
    setConvParallel(deleteKey)
    setConvPromptId(deleteKey)
    setPreviewFile(deleteKey)
    setBrowserState(deleteKey)
    setDiffPanelTab(deleteKey)
    setDiffRefreshVersion(deleteKey)
    setDiffUnseen(deleteKey)
    setDiffUnseenFiles(deleteKey)
    setDiffData(deleteKey)
    setSessionChannelMap(deleteKey)
    setSessionModelMap(deleteKey)
    // 会话工作目录路径：不清理会导致右侧文件面板继续用已删除目录请求 list-directory
    setSessionPathMap(deleteKey)
    // 预览 Tab 元数据：删除/归档是终态，清掉该会话全部预览 Tab 条目，避免孤立
    setPreviewFilesByTab((prev) => {
      const prefix = `__preview__:${id}:`
      if (![...prev.keys()].some((key) => key.startsWith(prefix))) return prev
      const next = new Map(prev)
      for (const key of next.keys()) {
        if (key.startsWith(prefix)) next.delete(key)
      }
      return next
    })

    // 重型流式数据：streamingStates（累积 content + toolActivities）与 liveMessages（SDK 消息数组）
    setStreamingStates(deleteKey)
    setLiveMessagesMap(deleteKey)
    // 持久化消息窗口与用户主动加载的全文 blob 同样是重型、可重建数据。
    setAgentMessagesCache(deleteKey)
    setResolvedBlobMessages(deleteKey)

    // per-session 请求/错误/提示词状态：删除/归档后清理 Map 条目，避免跨会话累积
    setAgentStreamErrors(deleteKey)
    setAgentPromptSuggestions(deleteKey)
    setAgentTurnSuggestions(deleteKey)
    setAllPendingPermissionRequests(deleteKey)
    setAllPendingAskUserRequests(deleteKey)
    // AskUser 答案草稿按 requestId 存，需按该会话当前请求逐个清理
    {
      const askUserRequestIds = store.get(allPendingAskUserRequestsAtom).get(id)?.map((r) => r.requestId) ?? []
      if (askUserRequestIds.length > 0) {
        setAskUserAnswers((prev) => {
          const map = new Map(prev)
          let changed = false
          for (const rid of askUserRequestIds) if (map.delete(rid)) changed = true
          return changed ? map : prev
        })
      }
    }
    setAllPendingExitPlanRequests(deleteKey)

    // 待发送附件：先释放 blob URL 和 window 缓存中的 base64，再删 base map entry。
    // 与文字草稿不同，附件涉及 ObjectURL 和大体积二进制数据，删除/归档时不保留。
    const sessionPending = store.get(agentSessionPendingFilesAtom).get(id)
    if (sessionPending && sessionPending.length > 0) {
      for (const f of sessionPending) {
        if (f.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(f.previewUrl)
        window.__pendingAgentFileData?.delete(f.id)
      }
      setSessionPendingFiles(deleteKey)
    }

    // atomFamily 内部缓存（Jotai 对 string key 强引用 Map，不显式 remove 永不释放）。
    // 删除/归档是会话的终态，连同草稿一起清理，无需像关闭 Tab 那样保留可恢复输入。
    agentSessionStreamingStateAtomFamily.remove(id)
    liveMessagesAtomFamily.remove(id)
    agentSessionDraftAtomFamily.remove(id)
    agentSessionDraftHtmlAtomFamily.remove(id)
    agentPendingFilesAtomFamily.remove(id)
    backgroundTasksAtomFamily.remove(id)
    sessionPersistedPermissionModeAtom.remove(id)
    sessionExistsAtom.remove(id)

    clearPreviewCacheForSession(id)
  }, [setConvModels, setConvContextLength, setConvThinking, setConvParallel, setConvPromptId, setPreviewFile, setPreviewFilesByTab, setBrowserState, setDiffPanelTab, setDiffRefreshVersion, setDiffUnseen, setDiffUnseenFiles, setDiffData, setSessionChannelMap, setSessionModelMap, setSessionPathMap, setStreamingStates, setLiveMessagesMap, setAgentStreamErrors, setAgentPromptSuggestions, setAgentTurnSuggestions, setAllPendingPermissionRequests, setAllPendingAskUserRequests, setAskUserAnswers, setAllPendingExitPlanRequests, setSessionPendingFiles, store, setAgentMessagesCache, setResolvedBlobMessages])


  const currentWorkspaceSlug = React.useMemo(() => {
    if (!currentWorkspaceId) return null
    return workspaces.find((w) => w.id === currentWorkspaceId)?.slug ?? null
  }, [currentWorkspaceId, workspaces])

  const visibleWorkspaces = React.useMemo(
    () => getVisibleAgentWorkspaces(workspaces),
    [workspaces],
  )
  const visibleWorkspaceIds = React.useMemo(
    () => new Set(visibleWorkspaces.map((workspace) => workspace.id)),
    [visibleWorkspaces],
  )
  const workspaceNameMap = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const workspace of visibleWorkspaces) map.set(workspace.id, workspace.name)
    return map
  }, [visibleWorkspaces])

  const pendingDeleteWorkspace = React.useMemo(
    () => workspaces.find((workspace) => workspace.id === pendingDeleteWorkspaceId) ?? null,
    [pendingDeleteWorkspaceId, workspaces],
  )

  React.useEffect(() => {
    if (!currentWorkspaceSlug || mode !== 'agent') {
      setCapabilities(null)
      return
    }
    window.electronAPI
      .getWorkspaceCapabilities(currentWorkspaceSlug)
      .then(setCapabilities)
      .catch(console.error)
  }, [currentWorkspaceSlug, mode, activeView, capabilitiesVersion])

  /** 置顶对话列表（仅活跃模式显示，排除 draft） */
  const pinnedConversations = React.useMemo(
    () => viewMode === 'active' ? conversations.filter((c) => c.pinned && !draftSessionIds.has(c.id)) : [],
    [conversations, viewMode, draftSessionIds]
  )

  /** 对话按日期分组（根据 viewMode 过滤归档状态，排除 draft） */
  const conversationGroups = React.useMemo(
    () => {
      const filtered = viewMode === 'archived'
        ? conversations.filter((c) => c.archived && !draftSessionIds.has(c.id))
        : conversations.filter((c) => !c.archived && !c.pinned && !draftSessionIds.has(c.id))
      return groupByDate(filtered)
    },
    [conversations, viewMode, draftSessionIds]
  )

  /** 对话列表渐进切片：先渲染可见数量，空闲补全 */
  const progressiveConversationGroups = React.useMemo(
    () => sliceGroupsByCount(conversationGroups, progressiveCount),
    [conversationGroups, progressiveCount]
  )

  /** 已归档对话数量（轻量计数，不随当前视图列表变化） */
  const [archivedConversationCount, setArchivedConversationCount] = React.useState(0)

  /**
   * 归档视图列表加载态。
   *
   * 归档会话按需加载（活跃视图不传输归档），首次切入时数据还在路上；
   * 没有这个标记时侧栏会先渲染成“一条都没有”，看起来像数据丢了。
   * 代次用于并发刷新（切视图 + 窗口 focus）时只由最新一次请求收尾。
   */
  const [archivedListLoading, setArchivedListLoading] = React.useState(false)
  /** 当前视图的列表是否已经落定过一次；用于首帧就显示骨架，不先闪一帧空态。 */
  const [archivedListSettled, setArchivedListSettled] = React.useState(false)
  const sidebarListRequestRef = React.useRef(0)

  /** 已归档 Agent 会话数量（跨项目，轻量计数） */
  const [archivedAgentSessionCount, setArchivedAgentSessionCount] = React.useState(0)

  /** 刷新归档计数（轻量，不拉列表） */
  const refreshArchivedCounts = React.useCallback(() => {
    // Core 启动期所有侧栏入口都先跳过；就绪后由目标订阅统一刷新。
    if (!coreTargetReady(store.get(coreTargetsAtom))) return
    const target = store.get(coreTargetsAtom)
    window.electronAPI.getArchivedCounts().then(({ conversations, agentSessions }) => {
      const current = store.get(coreTargetsAtom)
      if (current.currentId !== target.currentId || current.generation !== target.generation) return
      setArchivedConversationCount(conversations)
      setArchivedAgentSessionCount(agentSessions)
    }).catch((error: unknown) => {
      // 目标在请求途中切换属于预期结果（旧回执作废），不是需要排查的故障。
      if (!isCoreSwitchError(error)) console.error(error)
    })
  }, [store])

  /**
   * 按当前视图拉取会话列表 + 归档计数。
   * 活跃视图只拉活跃会话；归档视图才拉归档会话；计数走轻量 getArchivedCounts。
   */
  const refreshSidebarLists = React.useCallback(() => {
    if (!coreTargetReady(store.get(coreTargetsAtom))) return
    const requestTarget = store.get(coreTargetsAtom)
    const isCurrentTarget = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return current.currentId === requestTarget.currentId && current.generation === requestTarget.generation
        && requestId === sidebarListRequestRef.current
    }
    const includeArchived = viewMode === 'archived'
    const requestId = ++sidebarListRequestRef.current
    if (includeArchived) setArchivedListLoading(true)
    const conversationsRequest = window.electronAPI.listConversations(includeArchived).then(items => {
      if (isCurrentTarget()) setConversations(items)
    }).catch((error: unknown) => { if (!isCoreSwitchError(error)) console.error(error) })
    const sessionsRequest = window.electronAPI.listAgentSessions(includeArchived).then((sessions) => {
      if (!isCurrentTarget()) return
      // 侧栏直接以 session.id 为 React key：任何来源的重复都必须在入口收敛（dedupe+revision 合并）。
      setAgentSessions((prev) => mergeFetchedAgentSessions(prev, sessions))
      // 启动恢复：把持久化 completedButUnconfirmed 的会话 id 加回未读集合（Set 幂等），重启后绿标仍在
      const persistedUnreadIds = sessions.filter((s) => s.completedButUnconfirmed).map((s) => s.id)
      if (persistedUnreadIds.length > 0) {
        setUnviewedCompleted((prev) => {
          let next = prev
          for (const id of persistedUnreadIds) {
            if (!prev.has(id)) {
              if (next === prev) next = new Set(prev)
              next.add(id)
            }
          }
          return next
        })
      }
    }).catch((error: unknown) => { if (!isCoreSwitchError(error)) console.error(error) })
    // 归档视图需要等两个列表都回来才收尾，避免只到一半就撤掉加载态。
    if (includeArchived) void Promise.allSettled([conversationsRequest, sessionsRequest])
      .then(() => {
        if (requestId !== sidebarListRequestRef.current) return
        setArchivedListLoading(false)
        setArchivedListSettled(true)
      })
    else setArchivedListLoading(false)
    // 顺带刷新工作区列表：窗口聚焦/列表刷新时同步最新工作区（否则 pocket 新建工作区一直不出现）
    window.electronAPI.listAgentWorkspaces().then(workspaces => {
      if (isCurrentTarget()) setWorkspacesStable(workspaces)
    }).catch((error: unknown) => { if (!isCoreSwitchError(error)) console.error(error) })
    refreshArchivedCounts()
  }, [store, viewMode, setConversations, setAgentSessions, setUnviewedCompleted, setWorkspacesStable, refreshArchivedCounts])

  // 用户档案属于当前 Core：目标或代际变化时重读。
  // 配对连接设置在 Core 上的档案密码由「设置 → 账户」解锁；解锁前保持默认展示，不刷错误日志。
  React.useEffect(() => {
    if (!coreReady) return
    window.electronAPI
      .getUserProfile()
      .then(setUserProfile)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (/PROFILE_ACCESS_(REQUIRED|NOT_CONFIGURED|UNSUPPORTED)/.test(message)) return
        console.error(error)
      })
  }, [coreReady, coreTargetState.currentId, coreTargetState.generation, setUserProfile])

  // 会话导航由全局按Core恢复器统一处理；侧栏只失效旧请求并刷新目录。
  React.useEffect(() => {
    projectSelectionRequestRef.current += 1
    // 视图/内核切换后归档列表需要重新拉取，否则会拿着一份旧的“已落定”结果不显示骨架。
    setArchivedListSettled(false)
    if (coreReady) refreshSidebarLists()
  }, [coreReady, coreTargetState.currentId, coreTargetState.generation, refreshSidebarLists])

  // 窗口聚焦时重新同步列表，修复长时间后前后端不一致（按当前视图，不捎带归档）
  React.useEffect(() => {
    const handleFocus = (): void => {
      refreshSidebarLists()
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [refreshSidebarLists])

  // 监听工作区列表变更（创建/删除/重命名/重排、远程创建）：主进程广播后刷新侧边栏，
  // 否则运行中的桌面端一直用启动时的工作区快照，新工作区的会话会被归入默认工作区。
  //
  // 会话列表也必须一并重拉：绑定/重新绑定项目时主进程会把项目内的历史会话对账进索引，
  // 但工作区 id 是新建的（解绑再绑定会换 id），只刷工作区列表的话侧栏仍按旧 id 过滤，
  // 页面就停在「暂无会话」，直到下一次发消息触发列表刷新才「突然出现」。
  React.useEffect(() => {
    const unsub = window.electronAPI.onAgentWorkspacesChanged(refreshSidebarLists)
    return unsub
  }, [refreshSidebarLists])

  // authStatus 变化时刷新工作区（登录/登出）
  // 仅立即刷新一次，避免重复请求
  React.useEffect(() => {
    refreshSidebarLists()
  }, [authStatus.isLoggedIn, refreshSidebarLists])

  /** 打开规划中心的某个分区（Todo · 日程 · 定时任务）。
   *  三个入口共享 activeView='planning'，分区由 planningTab 决定；再次点击当前分区
   *  才回到对话列表（与原先单一入口的 toggle 语义一致），切到其它分区不收起视图。 */
  const handleOpenPlanning = React.useCallback((target: PlanningTab): void => {
    const isSameSection = activeView === 'planning' && planningTab === target
    if (isSameSection) {
      // 定时任务设置页是叠在列表之上的表单，先退回到列表，再点一次才回对话。
      if (store.get(automationFormAtom).open) {
        setAutomationForm({ open: false, draft: null })
        return
      }
      setActiveView('conversations')
      return
    }
    // 切分区时关闭定时任务表单，避免从「新建定时任务」直接落到 Todo 页时表单还在。
    if (store.get(automationFormAtom).open) {
      setAutomationForm({ open: false, draft: null })
    }
    setPlanningTab(target)
    setActiveView('planning')
  }, [activeView, planningTab, setAutomationForm, setActiveView, setPlanningTab, store])

  /** 打开 Agent 技能视图 */
  const handleOpenSkills = React.useCallback((): void => {
    // 已激活时再次点击切回对话列表（#972）
    if (activeView === 'agent-skills') {
      setActiveView('conversations')
      return
    }
    setActiveView('agent-skills')
  }, [activeView, setActiveView])

  /** 打开 Agent 记忆视图（与技能页同一套 toggle 语义：再次点击回对话列表） */
  const handleOpenMemory = React.useCallback((): void => {
    if (activeView === 'agent-memory') {
      setActiveView('conversations')
      return
    }
    setActiveView('agent-memory')
  }, [activeView, setActiveView])

  /** 打开跨工作区共享的用户画像视图 */
  const handleOpenUserProfile = React.useCallback((): void => {
    if (activeView === 'user-profile') {
      setActiveView('conversations')
      return
    }
    setActiveView('user-profile')
  }, [activeView, setActiveView])

  // 切换模式时重置归档视图
  React.useEffect(() => {
    setViewMode('active')
  }, [mode, setViewMode])

  /** 创建新对话（继承当前选中的模型/渠道） */
  const handleNewConversation = async (): Promise<void> => {
    setActiveView('conversations')
    try {
      const meta = await window.electronAPI.createConversation(
        undefined,
        selectedModel?.modelId,
        selectedModel?.channelId,
      )
      setConversations((prev) => [meta, ...prev])
      // 打开新标签页
      openSession('chat', meta.id, meta.title)
      // 确保在对话视图
      setActiveView('conversations')
      // 根据默认提示词重置选中
      if (promptConfig.defaultPromptId) {
        setSelectedPromptId(promptConfig.defaultPromptId)
      }
    } catch (error) {
      console.error('[侧边栏] 创建对话失败:', error)
    }
  }

  /** 选择对话（打开或聚焦标签页） */
  const handleSelectConversation = React.useCallback((id: string, title: string): void => {
    openSession('chat', id, title)
  }, [openSession])

  /** 请求删除对话（弹出确认框） */
  const handleRequestDelete = React.useCallback((id: string): void => {
    setPendingDeleteId(id)
  }, [setPendingDeleteId])

  /**
   * Delete 快捷键作用的会话：未选中、草稿未落盘、侧边栏已收起、或不属于当前
   * 模式列表时传 null。
   *
   * 后半条是防御性的：activeSessionId 是全局「活跃 Tab 所属会话」，与侧边栏当前模式
   * 未必同源；而确认框最终按会话归属分派 chat / agent 两套 API，拿错 id 会调错接口。
   * 收起态不提供目标：用户看不到列表，缺少「正在删哪个会话」的视觉上下文。
   */
  const deleteShortcutTargetId = React.useMemo((): string | null => {
    if (sidebarCollapsed) return null
    if (!activeSessionId || draftSessionIds.has(activeSessionId)) return null
    const exists = mode === 'agent'
      ? agentSessions.some((session) => session.id === activeSessionId)
      : conversations.some((conversation) => conversation.id === activeSessionId)
    return exists ? activeSessionId : null
  }, [sidebarCollapsed, activeSessionId, draftSessionIds, mode, agentSessions, conversations])

  /** Delete 快捷键：同一个键开 / 关删除确认框 */
  const handleDeleteShortcut = React.useCallback((): void => {
    const action = resolveDeleteShortcutAction(pendingDeleteId, deleteShortcutTargetId)
    if (action === 'close') {
      setPendingDeleteId(null)
      return
    }
    if (action === 'open') setPendingDeleteId(deleteShortcutTargetId)
  }, [pendingDeleteId, deleteShortcutTargetId, setPendingDeleteId])

  // 只在侧边栏注册一次，不像 F2 那样落在每个列表行上：第二次按下要能关掉确认框，
  // 判定必须同时看到「确认框状态」与「活跃会话」，而列表行的 handler 只拿得到自己这行。
  // 输入框 / 富文本内的 Delete 由 registry 的 skipInEditable 守卫放行，走不到这里。
  useShortcut('delete-item', handleDeleteShortcut)

  /** 重命名对话标题 */
  const handleRename = React.useCallback(async (id: string, newTitle: string): Promise<void> => {
    try {
      const updated = await window.electronAPI.updateConversationTitle(id, newTitle)
      setConversations((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c))
      )
      // 同步更新标签页标题
      setTabs((prev) => updateTabTitle(prev, id, newTitle))
    } catch (error) {
      console.error('[侧边栏] 重命名对话失败:', error)
    }
  }, [setConversations, setTabs])

  /** 正在重新生成 Chat 标题的会话 ID */
  const [regeneratingConversationTitleIds, setRegeneratingConversationTitleIds] = React.useState<Set<string>>(new Set())

  /** 手动重新生成对话标题（用激活分支前几轮有效消息重命名） */
  const handleRegenerateConversationTitle = React.useCallback(async (id: string): Promise<void> => {
    if (regeneratingConversationTitleIds.has(id)) return
    setRegeneratingConversationTitleIds((prev) => new Set(prev).add(id))
    const loadingToastId = `regenerate-title:${id}`
    toast.loading('正在生成标题…', { id: loadingToastId, duration: Infinity })
    try {
      // 侧边栏不在会话内部，模型选择以 composer 的 per-conversation 状态为准；
      // 取不到时主进程会回退到对话元数据上记录的上次选择。
      const selection = store.get(conversationModelsAtom).get(id) ?? null
      const updated = await window.electronAPI.regenerateConversationTitle(
        id,
        selection?.channelId,
        selection?.modelId,
      )
      if (!updated) {
        toast.error('重新生成标题失败：缺少可用模型或有效消息')
        return
      }
      setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
      setTabs((prev) => updateTabTitle(prev, id, updated.title))
      toast.success(`标题已更新：${updated.title}`)
    } catch (error) {
      console.error('[侧边栏] 重新生成对话标题失败:', error)
      toast.error(error instanceof Error ? error.message : '重新生成标题失败')
    } finally {
      toast.dismiss(loadingToastId)
      setRegeneratingConversationTitleIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [regeneratingConversationTitleIds, setConversations, setTabs, store])

  /** 切换对话置顶状态 */
  const handleTogglePin = React.useCallback(async (id: string): Promise<void> => {
    try {
      const original = store.get(conversationsAtom).find((c) => c.id === id)
      const updated = await window.electronAPI.togglePinConversation(id)
      setConversations((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c))
      )
      // 归档会话被置顶时会自动取消归档
      if (original?.archived && updated.pinned && !updated.archived) {
        toast.success('已取消归档并置顶')
      }
    } catch (error) {
      console.error('[侧边栏] 切换置顶失败:', error)
    }
  }, [store, setConversations])

  /** 切换对话归档状态 */
  const handleToggleArchive = React.useCallback(async (id: string): Promise<void> => {
    try {
      const updated = await window.electronAPI.toggleArchiveConversation(id)
      setConversations((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c))
      )
      // 归档时自动关闭该对话的标签页，并同步新激活标签的副作用
      // （appMode、currentXxxId 等），避免文件面板/工具栏等 per-tab
      // 状态被遗留为旧值或被错误地置 null。
      if (updated.archived) {
        const currentTabs = store.get(tabsAtom)
        const currentActiveTabId = store.get(activeTabIdAtom)
        const wasActive = currentActiveTabId === id
        // 与 Agent 归档共用同一套 close 引擎：同模式回退 + MRU 回写，
        // 关掉最后一个对话时保持 chat 空态，不会跳进 Agent。
        const tabResult = closeArchivedSessionTabs(
          currentTabs,
          currentActiveTabId,
          store.get(tabMruAtom),
          [id],
        )
        releaseRemovedTabResources(store, currentTabs, tabResult.tabs)
        setTabs(tabResult.tabs)
        setActiveTabId(tabResult.activeTabId)
        store.set(tabMruAtom, tabResult.mru)
        cleanupMapAtoms(id)
        if (wasActive) {
          const newActiveTab = tabResult.activeTabId
            ? tabResult.tabs.find((t) => t.id === tabResult.activeTabId) ?? null
            : null
          syncActiveTabSideEffects(newActiveTab)
          if (!tabResult.activeTabId) setMode('chat')
        }
      }
      toast.success(updated.archived ? '已归档' : '已取消归档')
      refreshArchivedCounts()
    } catch (error) {
      console.error('[侧边栏] 切换归档失败:', error)
    }
  }, [store, setConversations, setTabs, setActiveTabId, cleanupMapAtoms, syncActiveTabSideEffects, refreshArchivedCounts, setMode])

  /**
   * 待删除会话的归属（agent / chat）：按 id 实际所在的列表判定，而非确认时刻的
   * mode —— 确认框打开期间 mode 可能被快捷键切走，按 mode 分派会调错删除接口。
   * 列表里已找不到（如刚被别处删除）时退回当前 mode。
   */
  const pendingDeleteIsAgent = React.useMemo((): boolean => {
    if (!pendingDeleteId) return mode === 'agent'
    if (agentSessions.some((session) => session.id === pendingDeleteId)) return true
    if (conversations.some((conversation) => conversation.id === pendingDeleteId)) return false
    return mode === 'agent'
  }, [pendingDeleteId, agentSessions, conversations, mode])

  const pendingDeleteSessionIds = React.useMemo(() => (
    pendingDeleteIsAgent && pendingDeleteId
      ? collectDelegatedDeletionSessionIds(agentSessions, pendingDeleteId)
      : new Set<string>()
  ), [agentSessions, pendingDeleteIsAgent, pendingDeleteId])
  const pendingDeleteDelegatedChildCount = Math.max(0, pendingDeleteSessionIds.size - 1)
  /** 删除按钮可能被 Enter + 点击双触发；用 ref 保证一笔删除只提交一次。 */
  const deleteInFlightRef = React.useRef(false)

  /** 确认删除对话 */
  const handleConfirmDelete = async (): Promise<void> => {
    if (!pendingDelete || deleteInFlightRef.current) return
    deleteInFlightRef.current = true
    try {
      await runConfirmDelete(pendingDelete)
    } finally {
      deleteInFlightRef.current = false
    }
  }

  const runConfirmDelete = async (confirmation: DeleteConfirmation): Promise<void> => {
    const pendingDeleteId = confirmation.id
    const target = store.get(coreTargetsAtom)
    const isCurrent = (): boolean => {
      const current = store.get(coreTargetsAtom)
      return current.currentId === target.currentId && current.generation === target.generation
    }
    if (confirmation.targetId !== undefined && (confirmation.targetId !== target.currentId || confirmation.generation !== target.generation)) {
      toast.error('Core 已切换，未发送删除操作')
      setPendingDelete(current => current === confirmation ? null : current)
      return
    }
    const deletedSessionIds = pendingDeleteIsAgent
      ? collectDelegatedDeletionSessionIds(agentSessions, pendingDeleteId)
      : new Set([pendingDeleteId])

    const removeDeletedClientState = (): void => {
      closeDeletedSessionTabs(store, deletedSessionIds, syncActiveTabSideEffects)

      for (const sessionId of deletedSessionIds) {
        setDraftSessionIds((prev: Set<string>) => {
          if (!prev.has(sessionId)) return prev
          const next = new Set(prev)
          next.delete(sessionId)
          return next
        })
        cleanupMapAtoms(sessionId)
        setExpandedRelatedParentIds((prev) => deleteSetEntry(prev, sessionId))
      }

      if (pendingDeleteIsAgent) {
        // 清理整棵删除树的消息缓存，避免已删除会话的消息数组滞留内存。
        setAgentMessagesCache((prev) => {
          if (![...deletedSessionIds].some((sessionId) => prev.has(sessionId))) return prev
          const next = new Map(prev)
          for (const sessionId of deletedSessionIds) next.delete(sessionId)
          return next
        })
      }
    }

    if (pendingDeleteIsAgent) {
      try {
        const receipt = await window.electronAPI.deleteAgentSession(pendingDeleteId, { targetId: target.currentId, generation: target.generation })
        if (!isCurrent()) return
        // 会话列表由 Core 投影决定；标签、草稿与消息缓存是纯客户端状态，受理后即可清理。
        removeDeletedClientState()
        if (receipt) {
          // 回执只代表墓碑落盘，最终结果由状态帧决定；本机删除不提示不存在的等待。
          sessionDeletionFeedback.accepted({
            requestId: receipt.requestId,
            sessionId: pendingDeleteId,
            origin: target.currentId === 'local' ? 'local' : 'remote',
          })
        }
        refreshArchivedCounts()
      } catch (error) {
        if (!isCurrent()) return
        toast.error('删除未确认', { description: String(error) })
        try {
          const sessions = await window.electronAPI.listAgentSessions(store.get(sidebarViewModeAtom) === 'archived')
          if (isCurrent()) { setAgentSessions(prev => mergeFetchedAgentSessions(prev, sessions)); refreshArchivedCounts() }
        } catch (refreshError) {
          console.error('[侧边栏] 删除后刷新 Agent 会话失败:', refreshError)
        }
      } finally {
        setPendingDelete(current => current === confirmation ? null : current)
      }
      return
    }

    await deleteChatConversation({
      store,
      confirmation,
      api: window.electronAPI,
      onDeleted: () => {
        removeDeletedClientState()
        refreshArchivedCounts()
      },
      onError: (message, error) => {
        console.error(`[侧边栏] ${message}`, error)
        toast.error(message)
      },
      setConfirmation: setPendingDelete,
    })
  }

  /** 在指定项目中创建 Agent 会话；未指定时使用当前项目；新建会话跟随默认预设（不再创建时选岗位，会话内自由切换） */
  const createAgentSessionInWorkspace = React.useCallback(async (workspaceId?: string, presetId?: string): Promise<void> => {
    try {
      const targetWorkspaceId = workspaceId ?? currentWorkspaceId ?? undefined
      if (targetWorkspaceId && targetWorkspaceId !== currentWorkspaceId) {
        setCurrentWorkspaceId(targetWorkspaceId)
        if (!isRemoteCore) window.electronAPI.updateSettings({ agentWorkspaceId: targetWorkspaceId }).catch(console.error)
      }

      // 非本机内核的渠道目录归所属 Core，桌面 agentChannelId/agentModelId 在这些内核里通常不存在；
      // 新建会话交给 Core 自己的默认配置解析，避免带着失效渠道被拒绝。
      const meta = await window.electronAPI.createAgentSession(
        undefined,
        isRemoteCore ? undefined : agentChannelId || undefined,
        targetWorkspaceId,
        isRemoteCore ? undefined : agentModelId || undefined,
        presetId,
      )
      setAgentSessions((prev) => upsertAgentSession(prev, meta))
      // 从全局默认值初始化 per-session 渠道/模型配置（仅桌面自有目录的会话）
      if (!isRemoteCore && agentChannelId) {
        setSessionChannelMap((prev) => {
          const map = new Map(prev)
          map.set(meta.id, agentChannelId)
          return map
        })
      }
      if (!isRemoteCore && agentModelId) {
        setSessionModelMap((prev) => {
          const map = new Map(prev)
          map.set(meta.id, agentModelId)
          return map
        })
      }
      // 打开新标签页
      openSession('agent', meta.id, meta.title)
      setActiveView('conversations')
    } catch (error) {
      console.error('[侧边栏] 创建 Agent 会话失败:', error)
      toast.error(toIpcErrorText(error, '创建会话失败'))
    }
  }, [agentChannelId, agentModelId, currentWorkspaceId, isRemoteCore, openSession, setActiveView, setAgentSessions, setCurrentWorkspaceId, setSessionChannelMap, setSessionModelMap])

  /** 创建新 Agent 会话 */
  const handleNewAgentSession = React.useCallback(async (): Promise<void> => {
    setActiveView('conversations')
    await createAgentSessionInWorkspace()
  }, [createAgentSessionInWorkspace, setActiveView])

  /** 选择项目并打开其隐藏草稿会话；真实 UI 直接复用 AgentView。 */
  const handleSelectProject = React.useCallback(async (workspaceId: string): Promise<void> => {
    if (!visibleWorkspaceIds.has(workspaceId)) return
    const requestId = ++projectSelectionRequestRef.current
    setCollapsedWorkspaceIds((prev) => deleteSetEntry(prev, workspaceId))
    const openProjectSession = async (session: { id: string; title: string }): Promise<void> => {
      if (await openSession('agent', session.id, session.title) !== 'local' || requestId !== projectSelectionRequestRef.current) return
      setCurrentWorkspaceId(workspaceId)
      if (!isRemoteCore) window.electronAPI.updateSettings({ agentWorkspaceId: workspaceId }).catch(console.error)
    }
    if (isRemoteCore) {
      try {
        const meta = await window.electronAPI.createAgentSession(undefined, undefined, workspaceId, undefined, undefined, true)
        if (requestId !== projectSelectionRequestRef.current) return
        setAgentSessions(previous => [meta, ...previous.filter(item => item.id !== meta.id)])
        await openProjectSession(meta)
      } catch (error) {
        console.error('[侧边栏] 创建远程工作区会话失败:', error)
        toast.error(toIpcErrorText(error, '创建远程工作区会话失败'))
      }
      return
    }

    try {
      const session = await window.electronAPI.ensureProjectDraftAgentSession(
        workspaceId,
        isRemoteCore ? undefined : agentChannelId || undefined,
        isRemoteCore ? undefined : agentModelId || undefined,
      )
      setAgentSessions((previous) => {
        const index = previous.findIndex((item) => item.id === session.id)
        if (index === -1) return [session, ...previous]
        const next = [...previous]
        next[index] = session
        return next
      })
      setDraftSessionIds((previous: Set<string>) => {
        // `ensure` 在「草稿已有用户消息、上次晋升失败」时会返回已晋升的会话（draft=false）。
        // 那种会话已经跑过，不能再当成草稿藏起来，否则恢复晋升后仍进不了项目列表。
        return syncDraftSessionId(previous, session)
      })
      if (requestId !== projectSelectionRequestRef.current) return
      await openProjectSession(session)
    } catch (error) {
      console.error('[侧边栏] 创建项目草稿会话失败:', error)
      toast.error(toIpcErrorText(error, '创建项目草稿会话失败'))
    }
  }, [agentChannelId, agentModelId, isRemoteCore, openSession, setAgentSessions, setCollapsedWorkspaceIds, setCurrentWorkspaceId, setDraftSessionIds, visibleWorkspaceIds])

  const handleToggleProjectCollapse = React.useCallback((workspaceId: string): void => {
    setCollapsedWorkspaceIds((previous) => toggleSetEntry(previous, workspaceId))
  }, [setCollapsedWorkspaceIds])

  /**
   * 是否允许移除项目。
   *
   * project 是外部资产：没有「至少保留一个」限制，只剩一个也能移除（只删索引）。
   * managed 仍沿用原有规则：默认项目不可删，且必须保留至少一个。
   */
  const canDeleteWorkspace = React.useCallback(
    (workspace: AgentWorkspace): boolean => (
      workspace.storageMode === 'project'
        ? true
        : workspace.slug !== 'default' && workspaces.length > 1
    ),
    [workspaces.length],
  )

  /** 请求删除项目（弹出二次确认框） */
  const handleRequestDeleteWorkspace = React.useCallback((workspaceId: string): void => {
    setPendingDeleteWorkspaceId(workspaceId)
  }, [])

  /** 确认删除项目及其绑定资源 */
  const handleConfirmDeleteWorkspace = React.useCallback(async (): Promise<void> => {
    const workspaceId = pendingDeleteWorkspaceId
    const workspace = workspaces.find((item) => item.id === workspaceId)
    if (!workspaceId || !workspace) return

    if (!canDeleteWorkspace(workspace)) {
      toast.error(workspace.slug === 'default' ? '默认项目不能删除' : '至少需要保留一个项目')
      setPendingDeleteWorkspaceId(null)
      return
    }

    const isProjectWorkspace = workspace.storageMode === 'project' || (workspace as AgentWorkspace & { degradedFromProject?: boolean }).degradedFromProject === true

    const deletedSessionIds = isProjectWorkspace ? new Set<string>() : new Set(
      agentSessions
        .filter((session) => session.workspaceId === workspaceId)
        .map((session) => session.id),
    )

    try {
      setDeletingWorkspaceId(workspaceId)

      // project 走「移除」：主进程只删索引，项目文件与 .profer 保留（I2）
      if (isProjectWorkspace) {
        await window.electronAPI.removeProjectWorkspace(workspaceId)
      } else {
        await window.electronAPI.deleteAgentWorkspace(workspaceId)
      }

      for (const sessionId of deletedSessionIds) {
        cleanupMapAtoms(sessionId)
      }

      setDraftSessionIds((prev: Set<string>) => {
        let changed = false
        const next = new Set(prev)
        for (const sessionId of deletedSessionIds) {
          if (next.delete(sessionId)) changed = true
        }
        return changed ? next : prev
      })

      setAgentMessagesCache((prev) => {
        let changed = false
        const next = new Map(prev)
        for (const sessionId of deletedSessionIds) {
          if (next.delete(sessionId)) changed = true
        }
        return changed ? next : prev
      })
      setAutomations((prev) => prev.filter((automation) => automation.workspaceId !== workspaceId))

      const currentTabs = store.get(tabsAtom)
      const currentActiveTabId = store.get(activeTabIdAtom)
      const tabsAfterDelete = resolveTabsAfterWorkspaceDelete({
        tabs: currentTabs,
        activeTabId: currentActiveTabId,
        deletedSessionIds,
      })
      const { tabs: nextTabs, activeTabId: nextActiveTabId } = tabsAfterDelete

      killRemovedTerminalPtys(currentTabs, nextTabs)
      setTabs(nextTabs)
      setActiveTabId(nextActiveTabId)
      syncActiveTabSideEffects(nextActiveTabId ? nextTabs.find((tab) => tab.id === nextActiveTabId) ?? null : null)

      const [remainingWorkspaces, sessions] = await Promise.all([
        window.electronAPI.listAgentWorkspaces(),
        window.electronAPI.listAgentSessions(viewMode === 'archived'),
      ])

      setWorkspaces(remainingWorkspaces)
      setAgentSessions(sessions)
      refreshArchivedCounts()

      setExpandedExtraCountMap((prev) => {
        if (!prev.has(workspaceId)) return prev
        const next = new Map(prev)
        next.delete(workspaceId)
        return next
      })

      setCollapsedWorkspaceIds((prev) => deleteSetEntry(prev, workspaceId))
      setExpandedRelatedParentIds((prev) => {
        let changed = false
        const next = new Set(prev)
        for (const sessionId of deletedSessionIds) {
          if (next.delete(sessionId)) changed = true
        }
        return changed ? next : prev
      })

      if (workspaceId === currentWorkspaceId) {
        const fallback = remainingWorkspaces.find((item) => item.slug === 'default') ?? remainingWorkspaces[0] ?? null
        const keptActiveTab = nextActiveTabId ? nextTabs.find((tab) => tab.id === nextActiveTabId) ?? null : null
        if (keptActiveTab?.type === 'agent') {
          // 还有别的项目的会话在开：工作区已由 sync 跟着切到该会话，不再覆盖
        } else {
          setCurrentWorkspaceId(fallback?.id ?? null)
          if (fallback && !isRemoteCore) {
            window.electronAPI.updateSettings({ agentWorkspaceId: fallback.id }).catch(console.error)
          }
          // 视图随被删项目一起消失了：落回兜底项目的新会话，而不是停在草稿页
          if (fallback && mode === 'agent' && !tabsAfterDelete.activeTabKept && !tabsAfterDelete.hasSessionTab) {
            await handleSelectProject(fallback.id)
          }
        }
      }

      if (isProjectWorkspace) {
        toast.success('已从 Profer 移除', {
          description: `「${workspace.name}」的项目文件与 .profer 目录都保留在原位`,
        })
      } else {
        toast.success('项目已删除', {
          description: `已删除「${workspace.name}」及其绑定资源`,
        })
      }
    } catch (error) {
      console.error('[侧边栏] 删除项目失败:', error)
      toast.error(toProjectErrorMessage(error, isProjectWorkspace ? '移除项目失败' : '删除项目失败'))
    } finally {
      setDeletingWorkspaceId(null)
      setPendingDeleteWorkspaceId(null)
    }
  }, [
    pendingDeleteWorkspaceId,
    workspaces,
    canDeleteWorkspace,
    agentSessions,
    cleanupMapAtoms,
    setDraftSessionIds,
    setAgentMessagesCache,
    setAutomations,
    store,
    setTabs,
    setActiveTabId,
    syncActiveTabSideEffects,
    setWorkspaces,
    setAgentSessions,
    currentWorkspaceId,
    setCurrentWorkspaceId,
    viewMode,
    refreshArchivedCounts,
    isRemoteCore,
    handleSelectProject,
    mode,
  ])

  /** 展开某个项目时每次额外显示的会话数量 */
  const handleShowMoreSessions = React.useCallback((workspaceId: string): void => {
    setExpandedExtraCountMap((prev) => {
      const next = new Map(prev)
      next.set(workspaceId, (prev.get(workspaceId) ?? 0) + PROJECT_SESSION_EXPAND_STEP)
      return next
    })
  }, [])

  /** 收起某个项目额外展开的会话 */
  const handleCollapseExtraSessions = React.useCallback((workspaceId: string): void => {
    setExpandedExtraCountMap((prev) => {
      if (!prev.has(workspaceId)) return prev
      const next = new Map(prev)
      next.delete(workspaceId)
      return next
    })
  }, [])

  /** 开始拖拽项目排序 */
  const handleProjectDragStart = React.useCallback((e: React.DragEvent, workspaceId: string): void => {
    setDragProjectId(workspaceId)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', workspaceId)
  }, [])

  /** 根据鼠标位置计算项目插入点 */
  const handleProjectDragOver = React.useCallback((e: React.DragEvent, workspaceId: string): void => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!dragProjectId || dragProjectId === workspaceId) {
      setProjectDropIndicator(null)
      return
    }

    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = (e.clientY - rect.top) / rect.height
    const position: 'before' | 'after' = ratio < 0.5 ? 'before' : 'after'
    setProjectDropIndicator((prev) => (
      prev?.id === workspaceId && prev.position === position
        ? prev
        : { id: workspaceId, position }
    ))
  }, [dragProjectId])

  const handleProjectDragLeave = React.useCallback((e: React.DragEvent): void => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setProjectDropIndicator(null)
    }
  }, [])

  /** 完成项目排序并持久化 */
  const handleProjectDrop = React.useCallback((e: React.DragEvent, targetWorkspaceId: string): void => {
    e.preventDefault()
    if (!dragProjectId || dragProjectId === targetWorkspaceId || !projectDropIndicator || projectDropIndicator.id !== targetWorkspaceId) {
      setDragProjectId(null)
      setProjectDropIndicator(null)
      return
    }

    if (!visibleWorkspaceIds.has(dragProjectId) || !visibleWorkspaceIds.has(targetWorkspaceId)) {
      setDragProjectId(null)
      setProjectDropIndicator(null)
      return
    }

    const visible = workspaces.filter((workspace) => visibleWorkspaceIds.has(workspace.id))
    const fromIndex = visible.findIndex((workspace) => workspace.id === dragProjectId)
    const toIndex = visible.findIndex((workspace) => workspace.id === targetWorkspaceId)
    if (fromIndex === -1 || toIndex === -1) {
      setDragProjectId(null)
      setProjectDropIndicator(null)
      return
    }

    const reorderedVisible = [...visible]
    const [moved] = reorderedVisible.splice(fromIndex, 1)
    if (!moved) {
      setDragProjectId(null)
      setProjectDropIndicator(null)
      return
    }
    const adjustedToIndex = fromIndex < toIndex ? toIndex - 1 : toIndex
    const insertIndex = projectDropIndicator.position === 'after' ? adjustedToIndex + 1 : adjustedToIndex
    reorderedVisible.splice(insertIndex, 0, moved)

    let visibleIndex = 0
    const reordered = workspaces.map((workspace) => {
      if (!visibleWorkspaceIds.has(workspace.id)) return workspace
      return reorderedVisible[visibleIndex++] ?? workspace
    })

    setWorkspaces(reordered)
    setDragProjectId(null)
    setProjectDropIndicator(null)
    window.electronAPI
      .reorderAgentWorkspaces(reordered.map((workspace) => workspace.id))
      .then(setWorkspaces)
      .catch((error) => {
        console.error('[侧边栏] 项目排序失败:', error)
        setWorkspaces(workspaces)
        toast.error('项目排序失败')
      })
  }, [dragProjectId, projectDropIndicator, setWorkspaces, visibleWorkspaceIds, workspaces])

  const handleProjectDragEnd = React.useCallback((): void => {
    setDragProjectId(null)
    setProjectDropIndicator(null)
  }, [])

  /** 把新建/绑定/重新定位得到的工作区设为当前项目 */
  const applyOpenedProject = React.useCallback((workspace: AgentWorkspace): void => {
    setWorkspaces((prev) => (
      prev.some((item) => item.id === workspace.id)
        ? prev.map((item) => (item.id === workspace.id ? workspace : item))
        : [workspace, ...prev]
    ))
    setCurrentWorkspaceId(workspace.id)
    setActiveView('conversations')
    if (!isRemoteCore) window.electronAPI.updateSettings({ agentWorkspaceId: workspace.id }).catch(console.error)
  }, [isRemoteCore, setActiveView, setCurrentWorkspaceId, setWorkspaces])

  /** 打开新建项目弹窗；每次打开都从入口选择重新开始 */
  const handleStartCreateProject = React.useCallback((): void => {
    setCreateProjectMode('choose')
    setNewProjectName('')
    setRemoteProjectPath('')
    setPendingRelocateWorkspaceId(null)
    setCreateProjectDialogOpen(true)
  }, [])

  const handleCreateProjectDialogOpenChange = React.useCallback((open: boolean): void => {
    setCreateProjectDialogOpen(open)
    if (!open) {
      setCreateProjectMode('choose')
      setNewProjectName('')
      setRemoteProjectPath('')
      setPendingRelocateWorkspaceId(null)
    }
  }, [])

  /**
   * 统一的目录选择流程：取消直接返回（不动状态），失败按 IPC message toast。
   * 成功时关闭弹窗、切到新项目，并按是否原本就有 `.profer` 区分提示。
   */
  const runProjectPick = React.useCallback(async (
    pick: () => Promise<ProjectPickOutcome>,
  ): Promise<void> => {
    if (projectPickerBusy) return
    setProjectPickerBusy(true)
    try {
      const outcome = await pick()
      if (outcome.kind === 'cancelled') return
      if (outcome.kind === 'failed') {
        toast.error(outcome.message)
        return
      }

      const { result, recognized } = outcome
      applyOpenedProject(result.workspace)
      setCreateProjectDialogOpen(false)
      setCreateProjectMode('choose')
      setNewProjectName('')
      setCollapsedWorkspaceIds((prev) => deleteSetEntry(prev, result.workspace.id))

      if (recognized) {
        // 目录里原本就有 .profer：无论新绑定还是复用，都按「识别为 Profer 项目」提示
        toast.success('已识别 Profer 项目', {
          description: result.created
            ? `已加入「${result.workspace.name}」，沿用既有的 .profer 配置`
            : `已切换到「${result.workspace.name}」`,
        })
      } else if (result.created) {
        toast.success('项目已绑定', {
          description: `已为「${result.workspace.name}」生成 .profer 配置`,
        })
      } else {
        toast.success('项目已在列表中', {
          description: `已切换到「${result.workspace.name}」`,
        })
      }

      for (const warning of result.warnings) toast.warning(warning)
      if (outcome.cleanupError) toast.warning(outcome.cleanupError)
    } finally {
      setProjectPickerBusy(false)
    }
  }, [applyOpenedProject, projectPickerBusy])

  /** 绑定本地文件夹为项目（新建入口 · 绑定项目文件夹）；名称默认取目录名 */
  const handleBindProjectFolder = React.useCallback(async (): Promise<void> => {
    if (isRemoteCore) {
      setPendingRelocateWorkspaceId(null)
      setCreateProjectMode('remote-path')
      return
    }
    const deps = createProjectPickerDeps()
    await runProjectPick(() => bindProjectFolderFromPicker(deps))
  }, [runProjectPick, isRemoteCore])

  /** 打开已有项目文件夹（新建入口 · 打开已有项目） */
  const handleOpenProjectFolder = React.useCallback(async (): Promise<void> => {
    if (isRemoteCore) {
      setPendingRelocateWorkspaceId(null)
      setCreateProjectMode('remote-open-path')
      return
    }
    const deps = createProjectPickerDeps()
    await runProjectPick(() => openProjectFolderFromPicker(deps))
  }, [runProjectPick, isRemoteCore])

  /** 重新定位路径失效的项目：选新目录后把旧索引绑定替换掉 */
  const handleRelocateProject = React.useCallback(async (workspaceId: string): Promise<void> => {
    if (isRemoteCore) {
      const workspace = workspaces.find((item) => item.id === workspaceId)
      setRemoteProjectPath(workspace?.rootPath ?? '')
      setCreateProjectMode('remote-open-path')
      setPendingRelocateWorkspaceId(workspaceId)
      setCreateProjectDialogOpen(true)
      return
    }
    const workspace = workspaces.find((item) => item.id === workspaceId)
    if (!workspace) return
    const deps = createProjectPickerDeps()
    await runProjectPick(() => relocateProjectFromPicker(deps, { id: workspace.id, name: workspace.name }))
  }, [runProjectPick, workspaces, isRemoteCore, setRemoteProjectPath])

  /** 在当前 Core 数据目录下新建托管工作区，并设为当前项目 */
  const handleCreateProject = React.useCallback(async (): Promise<void> => {
    const trimmed = newProjectName.trim()
    if (!trimmed || projectPickerBusy) return

    setProjectPickerBusy(true)
    try {
      const workspace = await window.electronAPI.createAgentWorkspace(trimmed)
      applyOpenedProject(workspace)
      setCreateProjectDialogOpen(false)
      setCreateProjectMode('choose')
      setNewProjectName('')
      setRemoteProjectPath('')
    } catch (error) {
      toast.error(toProjectErrorMessage(error, '创建项目失败'))
    } finally {
      setProjectPickerBusy(false)
    }
  }, [applyOpenedProject, newProjectName, projectPickerBusy])

  const handleBindRemoteProject = React.useCallback(async (open: boolean, pathOverride?: string, projectNameOverride?: string): Promise<void> => {
    // 路径合法性由所属 Core 判定（Windows 盘符 / POSIX 根目录各按自己的规则），桌面只拦空值和 NUL。
    const rootPath = (pathOverride ?? remoteProjectPath).trim()
    if (!rootPath || projectPickerBusy) return
    if (rootPath.includes('\0')) {
      toast.error('项目路径无效')
      return
    }
    setProjectPickerBusy(true)
    try {
      const result = pendingRelocateWorkspaceId
        ? await window.electronAPI.relocateProjectWorkspace({ id: pendingRelocateWorkspaceId, rootPath })
        : open
          ? await window.electronAPI.openProjectWorkspace({ rootPath, name: projectNameOverride?.trim() || newProjectName.trim() || undefined })
          : await window.electronAPI.createProjectWorkspace({ rootPath, name: projectNameOverride?.trim() || newProjectName.trim() || undefined })
      applyOpenedProject(result.workspace)
      setCreateProjectDialogOpen(false)
      setCreateProjectMode('choose')
      setNewProjectName('')
      setRemoteProjectPath('')
      setPendingRelocateWorkspaceId(null)
      toast.success(pendingRelocateWorkspaceId ? '项目路径已更新' : result.created ? '项目已绑定' : '已打开项目')
      for (const warning of result.warnings) toast.warning(warning)
    } catch (error) {
      toast.error(toProjectErrorMessage(error, '项目操作失败'))
    } finally {
      setProjectPickerBusy(false)
    }
  }, [applyOpenedProject, newProjectName, pendingRelocateWorkspaceId, projectPickerBusy, remoteProjectPath])

  const handleCreateProjectKeyDown = React.useCallback((e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing) return
      e.preventDefault()
      if (createProjectMode === 'remote-path' || createProjectMode === 'remote-open-path') {
        void handleBindRemoteProject(createProjectMode === 'remote-open-path')
      } else {
        void handleCreateProject()
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setCreateProjectMode('choose')
      setNewProjectName('')
      setRemoteProjectPath('')
      setPendingRelocateWorkspaceId(null)
    }
  }, [createProjectMode, handleBindRemoteProject, handleCreateProject])

  /** 选择 Agent 会话（打开或聚焦标签页）。探索分支打开为父会话上下文内的子会话 Tab。 */
  const handleSelectAgentSession = React.useCallback((id: string, title: string): void => {
    openSession('agent', id, title)
  }, [openSession])

  /**
   * 切换 Agent 会话的未读状态（侧边栏菜单按状态切换）。
   *
   * 目标状态由调用点按渲染时的 `session.completedButUnconfirmed` 取反后传入，避免 handler
   * 读到可能已过期的状态。两个方向都收敛在主进程唯一写入口 `setAgentSessionUnread`：
   * 标记未读 → `SET_COMPLETION_STATE`，标记已读 → `CLEAR_COMPLETION_STATE`；不新增 IPC。
   *
   * 同时双向维护渲染层内存集合：关闭态下内存集合仍是**显示权威**，只靠 IPC 返回的 projection
   * 会让绿标晚一帧；开启态下这两行写入会被模式感知 atom 的守卫静默丢弃（刻意设计），
   * 事实源仍只有主进程持久化字段。
   */
  const handleToggleSessionUnread = React.useCallback((id: string, nextUnread: boolean): void => {
    // 显式「标记已读」：撤销「补写持久化未读未确认」的保护，避免陈旧内存副本在切回关闭态时复活。
    if (!nextUnread) noteExplicitUnreadRead(id)
    const request = getSessionCompletionStateEntry(nextUnread) === 'setAgentCompletionState'
      ? window.electronAPI.setAgentCompletionState(id)
      : window.electronAPI.clearAgentCompletionState(id)
    request
      .then((meta) => {
        setAgentSessions((prev) => upsertAgentSession(prev, meta))
      })
      .catch(console.error)
    setUnviewedCompleted((prev: Set<string>) => applySessionUnreadToMemoryIds(prev, id, nextUnread))
  }, [setAgentSessions, setUnviewedCompleted])

  /** 重命名工作区（项目）名称 */
  const handleWorkspaceRename = React.useCallback(async (workspaceId: string, newName: string): Promise<void> => {
    try {
      const updated = await window.electronAPI.updateAgentWorkspace(workspaceId, { name: newName })
      setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)))
    } catch (error) {
      console.error('[侧边栏] 重命名工作区失败:', error)
      const msg = error instanceof Error ? error.message : '重命名失败'
      toast.error(msg)
    }
  }, [setWorkspaces])

  /** 已收纳的个人工作区 */
  const archivedWorkspaces = React.useMemo(
    () => workspaces.filter((workspace) => workspace.archived),
    [workspaces],
  )

  /**
   * 收纳 / 取出工作区。
   *
   * 收纳只切换 renderer 侧可见性：会话、记忆、Skills、MCP、定时任务全部保留，
   * 底层 listAgentWorkspaces() 仍返回全量，桥接 / 飞书入口不受影响。
   */
  const handleToggleWorkspaceArchive = React.useCallback(
    async (workspaceId: string): Promise<void> => {
      const target = workspaces.find((workspace) => workspace.id === workspaceId)
      if (!target) return
      const nextArchived = !target.archived

      try {
        const updated = await window.electronAPI.updateAgentWorkspace(workspaceId, {
          archived: nextArchived,
        })
        setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)))

        // 定时任务不会因收纳而停：任务照常运行，但产物会话不再进入侧边栏。
        // 这是收纳必须让用户知情的一点，所以在收纳动作上就地提示。
        const activeAutomationCount = nextArchived
          ? automations.filter((task) => task.workspaceId === workspaceId && task.active).length
          : 0
        toast.success(nextArchived ? `已收纳「${updated.name}」` : `已取出「${updated.name}」`, {
          description:
            activeAutomationCount > 0
              ? `该工作区有 ${activeAutomationCount} 个启用中的定时任务，仍会继续运行，但产物会话不再显示在侧边栏`
              : undefined,
        })

        // 收纳的是当前项目时必须切走，否则会停留在不在切换器里的项目上
        if (nextArchived && workspaceId === currentWorkspaceId) {
          const fallback =
            workspaces.find((workspace) => workspace.slug === 'default') ??
            workspaces.find((workspace) => workspace.id !== workspaceId && !workspace.archived)
          if (fallback) await handleSelectProject(fallback.id)
        }
      } catch (error) {
        console.error('[侧边栏] 收纳工作区失败:', error)
        toast.error(error instanceof Error ? error.message : '操作失败')
      }
    },
    [automations, currentWorkspaceId, handleSelectProject, setWorkspaces, workspaces],
  )

  /** 重命名 Agent 会话标题 */
  const handleAgentRename = React.useCallback(async (id: string, newTitle: string): Promise<void> => {
    try {
      const updated = await window.electronAPI.updateAgentSessionTitle(id, newTitle)
      setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updated))
      // 同步更新标签页标题
      setTabs((prev) => updateTabTitle(prev, id, newTitle))
    } catch (error) {
      console.error('[侧边栏] 重命名 Agent 会话失败:', error)
    }
  }, [setAgentSessions, setTabs])

  /** 正在重新生成标题的会话 ID；用于行首浏览器图标位置显示 spinner */
  const [regeneratingTitleIds, setRegeneratingTitleIds] = React.useState<Set<string>>(new Set())

  /** 手动重新生成 Agent 会话标题（用会话前几轮有效消息重命名） */
  const handleAgentRegenerateTitle = React.useCallback(async (id: string): Promise<void> => {
    if (regeneratingTitleIds.has(id)) return
    setRegeneratingTitleIds((prev) => new Set(prev).add(id))
    const loadingToastId = `regenerate-title:${id}`
    toast.loading('正在生成标题…', { id: loadingToastId, duration: Infinity })
    try {
      const updated = await window.electronAPI.regenerateAgentSessionTitle(id)
      if (!updated) {
        toast.error('重新生成标题失败：缺少可用模型或有效消息')
        return
      }
      setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updated))
      setTabs((prev) => updateTabTitle(prev, id, updated.title))
      toast.success(`标题已更新：${updated.title}`)
    } catch (error) {
      console.error('[侧边栏] 重新生成 Agent 会话标题失败:', error)
      toast.error(error instanceof Error ? error.message : '重新生成标题失败')
    } finally {
      toast.dismiss(loadingToastId)
      setRegeneratingTitleIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [setAgentSessions, setTabs])

  const closeArchivedAgentTabs = React.useCallback((sessionIds: string[]): void => {
    const currentTabs = store.get(tabsAtom)
    const currentActiveTabId = store.get(activeTabIdAtom)
    // 归档关闭走统一 close 引擎：串行 closeTab + 同类回退 + MRU 回写。
    // 历史上这里是手写的 filter + nextTabs[0]，落点由标签顺序决定，
    // 归档当前 Agent 会话后会被丢到草稿本或 chat 对话上（跟着跳模式）。
    const result = closeArchivedSessionTabs(
      currentTabs,
      currentActiveTabId,
      store.get(tabMruAtom),
      sessionIds,
    )

    // 插件原生 View / 终端 PTY / 右栏 MRU 的释放口径与关闭路径共用一份。
    releaseRemovedTabResources(store, currentTabs, result.tabs)
    setTabs(result.tabs)
    setActiveTabId(result.activeTabId)
    store.set(tabMruAtom, result.mru)
    for (const sessionId of new Set(sessionIds)) cleanupMapAtoms(sessionId)
    syncActiveTabSideEffects(
      result.activeTabId ? result.tabs.find((tab) => tab.id === result.activeTabId) ?? null : null,
    )
    // 同类会话全归档后 activeTabId 悬空，appModeAtom 会回落到模式意图；
    // 这里显式把意图钉在 agent，避免沿用上次的 chat。
    if (!result.activeTabId) setMode('agent')
  }, [cleanupMapAtoms, setActiveTabId, setMode, setTabs, store, syncActiveTabSideEffects])

  /** 切换 Agent 会话置顶状态。子会话不可置顶，因此不做子会话同步。 */
  const handleTogglePinAgent = React.useCallback(async (id: string): Promise<void> => {
    const original = store.get(agentSessionsAtom).find((s) => s.id === id)
    try {
      const updated = await window.electronAPI.togglePinAgentSession(id)
      setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updated))
      if (updated.pinned) {
        if (original?.archived && !updated.archived) {
          toast.success('已置顶', { description: '已自动取消归档' })
          refreshArchivedCounts()
        } else {
          toast.success('已置顶')
        }
      } else {
        toast.success('已取消置顶')
      }
    } catch (error) {
      console.error('[侧边栏] 切换 Agent 会话置顶失败:', error)
    }
  }, [store, setAgentSessions, refreshArchivedCounts])

  /** 切换 Agent 会话归档状态 */
  const handleToggleArchiveAgent = React.useCallback(async (id: string): Promise<void> => {
    const sessions = store.get(agentSessionsAtom)
    let cascaded = false
    const changedChildIds: string[] = []
    try {
      const updated = await window.electronAPI.toggleArchiveAgentSession(id)
      const targetArchived = !!updated.archived
      const delegatedChildren = targetArchived
        ? getSyncableDelegatedChildren(sessions, id, draftSessionIds)
        : []
      cascaded = delegatedChildren.length > 0
      for (const child of delegatedChildren) {
        if (!!child.archived !== targetArchived) {
          const childUpdated = await window.electronAPI.toggleArchiveAgentSession(child.id)
          changedChildIds.push(childUpdated.id)
        }
      }
      const refreshedSessions = delegatedChildren.length > 0
        ? await window.electronAPI.listAgentSessions(viewMode === 'archived')
        : null
      if (refreshedSessions) {
        setAgentSessions(refreshedSessions)
      } else {
        setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updated))
      }
      if (updated.archived) {
        closeArchivedAgentTabs([updated.id, ...changedChildIds])
      }
      toast.success(
        updated.archived ? '已归档' : '已取消归档',
        delegatedChildren.length > 0
          ? { description: `已同步 ${delegatedChildren.length} 个子会话` }
          : undefined,
      )
      refreshArchivedCounts()
    } catch (error) {
      console.error('[侧边栏] 切换 Agent 会话归档失败:', error)
      if (cascaded) {
        if (changedChildIds.length > 0) {
          closeArchivedAgentTabs(changedChildIds)
        }
        try {
          setAgentSessions(await window.electronAPI.listAgentSessions(viewMode === 'archived'))
        } catch (refreshError) {
          console.error('[侧边栏] 归档失败后刷新会话列表失败:', refreshError)
        }
      }
    }
  }, [closeArchivedAgentTabs, draftSessionIds, store, setAgentSessions, viewMode, refreshArchivedCounts])

  /** 请求迁移会话到其他项目（弹出迁移对话框） */
  const handleRequestMove = React.useCallback((id: string): void => {
    setMoveTargetId(id)
  }, [])

  const handleToggleRelatedParent = React.useCallback((sessionId: string): void => {
    setExpandedRelatedParentIds((prev) => toggleSetEntry(prev, sessionId))
  }, [])

  /** 迁移会话到另一个项目后的回调 */
  const handleSessionMoved = (updatedSession: AgentSessionMeta, targetWorkspaceName: string): void => {
    setAgentSessions((prev) => replaceAgentSessionInFreshnessOrder(prev, updatedSession))
    // 迁移的是当前打开的会话：关掉旧 Tab 并跟随到目标项目。
    // 关闭必须保持模式：按 MRU 无条件回退会把界面丢进旁边的 Chat 标签，
    // 用户看到的是「迁移把 Agent 会话变回了普通对话」。
    const wasActiveSession = currentAgentSessionId === updatedSession.id
    if (wasActiveSession) {
      const tabResult = closeTabKeepingMode(tabs, activeTabId, updatedSession.id, store.get(tabMruAtom))
      setTabs(tabResult.tabs)
      setActiveTabId(tabResult.activeTabId)
      store.set(tabMruAtom, tabResult.mru)
      setCurrentAgentSessionId(null)
      // 会话已不在当前项目，把它所在的项目选上，用户能直接看到会话去了哪里。
      if (updatedSession.workspaceId) {
        setCurrentWorkspaceId(updatedSession.workspaceId)
        if (!isRemoteCore) {
          window.electronAPI.updateSettings({ agentWorkspaceId: updatedSession.workspaceId }).catch(console.error)
        }
      }
    }
    setMoveTargetId(null)
    toast.success('会话已迁移', {
      description: wasActiveSession
        ? `已迁移到「${targetWorkspaceName}」并切换到该项目，会话在列表中`
        : `已迁移到「${targetWorkspaceName}」，请切换项目查看`,
    })
  }

  /** 切换项目排序方式（default → recent → name 循环） */
  const handleCycleWorkspaceSort = React.useCallback((): void => {
    setWorkspaceSortMode((prev) => getNextWorkspaceSortMode(prev))
  }, [setWorkspaceSortMode])

  /** 按当前排序方式重排项目（仅影响显示顺序，不改动 workspaces 原始顺序） */
  const sortedWorkspaces = React.useMemo(() => {
    if (workspaceSortMode === 'recent') {
      // 「最近」按项目最近活跃时间排序：取其最新会话的 updatedAt，无会话时退回项目自身 updatedAt。
      // 草稿会话是点击项目时生成的隐藏占位、归档会话已不活跃，均不参与判定，
      // 否则点击项目就会刷新草稿时间、让项目凭空跳到最上面。
      const recencyByWorkspace = new Map<string, number>()
      for (const session of agentSessions) {
        const workspaceId = session.workspaceId
        if (!workspaceId || session.draft || session.archived) continue
        const previous = recencyByWorkspace.get(workspaceId) ?? 0
        if (session.updatedAt > previous) recencyByWorkspace.set(workspaceId, session.updatedAt)
      }
      return [...visibleWorkspaces].sort((a, b) => {
        const recencyA = recencyByWorkspace.get(a.id) ?? a.updatedAt
        const recencyB = recencyByWorkspace.get(b.id) ?? b.updatedAt
        return recencyB - recencyA
      })
    }
    if (workspaceSortMode === 'name') {
      return [...visibleWorkspaces].sort((a, b) => workspaceNameCollator.compare(a.name, b.name))
    }
    return visibleWorkspaces
  }, [visibleWorkspaces, workspaceSortMode, agentSessions])

  /** Agent 会话按项目分组（排除归档 / draft）；项目内置顶会话排在最前 */
  const agentProjectGroups = React.useMemo<AgentProjectGroup[]>(
    () => {
      const sessionsByWorkspaceId = new Map<string, AgentSessionMeta[]>()
      for (const workspace of sortedWorkspaces) {
        sessionsByWorkspaceId.set(workspace.id, [])
      }

      const visibleHistory = sortProjectSessions(
        agentSessions.filter((session) =>
          !session.archived
          && !session.draft
          && !draftSessionIds.has(session.id)
          && (!session.workspaceId || visibleWorkspaceIds.has(session.workspaceId))
        ),
      )

      const defaultWsId = sortedWorkspaces.find((ws) => ws.slug === 'default')?.id ?? sortedWorkspaces[0]?.id
      for (const session of visibleHistory) {
        const targetId = session.workspaceId && sessionsByWorkspaceId.has(session.workspaceId)
          ? session.workspaceId
          : defaultWsId
        if (!targetId) continue
        sessionsByWorkspaceId.get(targetId)!.push(session)
      }

      return sortedWorkspaces.map((workspace) => ({
        workspace,
        sessions: sessionsByWorkspaceId.get(workspace.id) ?? [],
      }))
    },
    [agentSessions, draftSessionIds, sortedWorkspaces, visibleWorkspaceIds],
  )

  /** Agent 归档会话按日期分组（跨项目） */
  const agentSessionGroups = React.useMemo(
    () => groupByDate(sortAgentSessionsByUpdatedAtDesc(
      agentSessions.filter((session) => (
        session.archived
        && !session.draft
        && !draftSessionIds.has(session.id)
        && (!session.workspaceId || visibleWorkspaceIds.has(session.workspaceId))
      ))
    )),
    [agentSessions, draftSessionIds, visibleWorkspaceIds]
  )

  /** 归档 Agent 会话渐进切片：先渲染可见数量，空闲补全 */
  const progressiveAgentSessionGroups = React.useMemo(
    () => sliceGroupsByCount(agentSessionGroups, progressiveCount),
    [agentSessionGroups, progressiveCount]
  )

  const switchAppMode = useSwitchAppMode()

  /**
   * 收起态 rail 上的 Agent / Chat 按钮。
   *
   * 曾经这里有一份与顶部 ModeSwitcher 几乎逐字重复的会话恢复逻辑（细节还有漂移：
   * 这边排除 draft、那边不排除），且兜底分支都是「只改模式」——那正是模式与标签页
   * 分叉的土壤。现在统一走 useSwitchAppMode，显示的模式由活动标签页派生。
   */
  const handleRailModeSwitch = React.useCallback((targetMode: AppMode) => {
    setViewMode('active')
    if (targetMode === mode) return
    void switchAppMode(targetMode)
  }, [mode, switchAppMode, setViewMode])

  return {
    // 视图/模式
    activeView,
    setActiveView,
    mode,
    setMode,
    isMac,
    isClassic,
    viewMode,
    setViewMode,
    sidebarCollapsed,
    setSidebarCollapsed,
    activeSessionId,

    // automations / skills / planning
    automationCount,
    goalRailCounts,
    todoOpenCount,
    todayCalendarCount,
    planningTab,
    capabilities,
    handleOpenPlanning,
    handleOpenSkills,
    handleOpenMemory,
    handleOpenUserProfile,

    // tab 状态
    tabs,

    // conversations
    conversations,
    setConversations,
    currentConversationId,
    selectedModel,
    streamingIds,
    conversationDraftMap,
    pinnedConversations,
    conversationGroups,
    progressiveConversationGroups,
    archivedConversationCount,
    archivedListLoading,
    archivedListSettled,
    handleNewConversation,
    handleSelectConversation,
    handleRequestDelete,
    handleRename,
    handleRegenerateConversationTitle,
    regeneratingConversationTitleIds,
    handleTogglePin,
    handleToggleArchive,

    // agent sessions
    agentSessions,
    setAgentSessions,
    currentAgentSessionId,
    setCurrentAgentSessionId,
    agentIndicatorMap,
    goalStatusMap,
    unviewedCompletedSessionIds,
    agentDraftIds,
    agentProjectGroups,
    agentSessionGroups,
    progressiveAgentSessionGroups,
    archivedAgentSessionCount,
    handleSelectAgentSession,
    handleAgentRename,
    handleAgentRegenerateTitle,
    handleToggleSessionUnread,
    regeneratingTitleIds,
    handleTogglePinAgent,
    handleToggleArchiveAgent,
    handleRequestMove,
    handleToggleRelatedParent,
    expandedRelatedParentIds,

    // workspaces / projects
    workspaces,
    setWorkspaces,
    currentWorkspaceId,
    setCurrentWorkspaceId,
    sortedWorkspaces,
    workspaceSortMode,
    handleCycleWorkspaceSort,
    workspaceNameMap,
    workspaceSwitchTs,
    canDeleteWorkspace,
    createAgentSessionInWorkspace,
    handleNewAgentSession,
    handleSelectProject,
    handleToggleProjectCollapse,
    collapsedWorkspaceIds,
    expandedExtraCountMap,
    handleShowMoreSessions,
    handleCollapseExtraSessions,
    handleProjectDragStart,
    handleProjectDragOver,
    handleProjectDragLeave,
    handleProjectDrop,
    handleProjectDragEnd,
    dragProjectId,
    projectDropIndicator,
    handleStartCreateProject,
    handleCreateProject,
    handleCreateProjectKeyDown,
    handleWorkspaceRename,
    handleRequestDeleteWorkspace,
    archivedWorkspaces,
    handleToggleWorkspaceArchive,

    // 账号能力（free 用户限制）
    accountCaps,

    // 新建项目弹窗（入口选择 / 托管目录名称输入）
    createProjectDialogOpen,
    handleCreateProjectDialogOpenChange,
    createProjectMode,
    setCreateProjectMode,
    newProjectName,
    setNewProjectName,
    handleBindProjectFolder,
    handleOpenProjectFolder,
    handleBindRemoteProject,
    remoteProjectPath,
    setRemoteProjectPath,
    pendingRelocateWorkspaceId,
    isRemoteCore,
    projectPickerBusy,

    // project 路径可用性（missing 时项目行显示「项目路径不可用」）
    projectPathStatus,
    handleRelocateProject,

    // 删除 dialogs 状态
    pendingDeleteId,
    pendingDeleteDelegatedChildCount,
    setPendingDeleteId,
    handleConfirmDelete,
    pendingDeleteWorkspaceId,
    setPendingDeleteWorkspaceId,
    deletingWorkspaceId,
    pendingDeleteWorkspace,
    handleConfirmDeleteWorkspace,
    moveTargetId,
    setMoveTargetId,
    handleSessionMoved,

    // rail 模式切换
    handleRailModeSwitch,

    // 通用
    relativeTimeNow,
    progressiveCount,
    userProfile,
    hasUpdate,
    hasEnvironmentIssues,
    setSettingsOpen,
    setSearchDialogOpen,
    setSettingsTab,
    authStatus,
  }
}

export type SidebarModel = ReturnType<typeof useLeftSidebar>
