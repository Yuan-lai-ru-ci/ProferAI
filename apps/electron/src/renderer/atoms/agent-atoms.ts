import type { AgentHistoryCacheEntry } from '../lib/agent-history-state'
import type { AgentPersistenceState } from '../lib/agent-persistence'
/**
 * Agent Atoms — Agent 模式的 Jotai 状态管理
 *
 * 管理 Agent 会话列表、当前会话、消息、流式状态等。
 * 模式照搬 chat-atoms.ts。
 */

import { atom } from 'jotai'
import { atomFamily, atomWithStorage, createJSONStorage } from 'jotai/utils'
import { initialRightPanelWidth, RIGHT_PANEL_DEFAULT_WIDTH } from '@/lib/panel-layout'
import type { AgentSessionMeta, AgentEvent, AgentWorkspace, AgentPendingFile, RetryAttempt, ProferPermissionMode, PermissionRequest, AskUserRequest, ExitPlanModeRequest, ThinkingConfig, AgentEffort, SDKMessage, SDKBackgroundTaskSummary, UnstagedChangesResult, AgentImageGenerationCard } from '@profer/shared'
import { PROFER_DEFAULT_PERMISSION_MODE } from '@profer/shared'
import { manualReadConfirmEnabledAtom } from './agent-unread-settings'
import { deriveUnreadIdsFromSessions } from '@/lib/agent-unread-derive'
import { calculateDockBadgeCount, countPendingRequests } from '@/lib/dock-badge-count'
import { deriveAgentRuntimeDisplay } from '@/domains/agent-runtime/agent-runtime-display-policy'
import type { SessionFileChange } from '@/lib/session-file-changes'

/** 活动状态 */
export type ActivityStatus = 'pending' | 'running' | 'completed' | 'error' | 'backgrounded'

/** 工具活动状态 */
export interface ToolActivity {
  toolUseId: string
  toolName: string
  input: Record<string, unknown>
  intent?: string
  displayName?: string
  result?: string
  isError?: boolean
  done: boolean
  parentToolUseId?: string
  elapsedSeconds?: number
  taskId?: string
  shellId?: string
  isBackground?: boolean
  /** MCP 工具返回的图片附件 */
  imageAttachments?: Array<{ localPath: string; filename: string; mediaType: string }>
}

/** 活动分组（Task 子代理） */
export interface ActivityGroup {
  parent: ToolActivity
  children: ToolActivity[]
}

/**
 * 将流式状态中未完成的 toolActivities 标记为终态。
 * 用于 complete、handleStop、STREAM_COMPLETE 等多个终态入口的兜底清理。
 * 当所有项已处于终态时返回原引用，避免不必要的 React 重渲染。
 */
export function finalizeStreamingActivities(
  toolActivities: ToolActivity[],
): { toolActivities: ToolActivity[] } {
  if (!Array.isArray(toolActivities)) return { toolActivities: [] }
  const hasUnfinishedTools = toolActivities.some((ta) => !ta.done)

  return {
    toolActivities: hasUnfinishedTools
      ? toolActivities.map((ta) => (ta.done ? ta : { ...ta, done: true }))
      : toolActivities,
  }
}

/** Agent 会话的流式状态 */
export interface AgentStreamState {
  running: boolean
  /** Activity probes corrected a stranded owner flag; a late genuine terminal is still eligible. */
  awaitingOwnerTerminal?: boolean
  /**
   * renderer 已请求停止、仍在等待主进程的真实 run completion。
   * Phase 0 过渡标记：停止超时/失败时不得据此伪装为空闲。
   */
  stopping?: boolean
  /**
   * 后台任务等待态（软空闲）：本轮主体已结束、UI 可输入，但 SDK 通道仍开着等后台任务唤醒。
   * 此状态下 running 为 false，但服务端 activeSessions 仍保留，新消息必须走注入通道而非新建 run。
   */
  backgroundWaiting?: boolean
  content: string
  toolActivities: ToolActivity[]
  model?: string
  /** 当前输入 token 数（上下文使用量） */
  inputTokens?: number
  /** 输出 token 数 */
  outputTokens?: number
  /** 缓存读取 token 数 */
  cacheReadTokens?: number
  /** 缓存写入 token 数 */
  cacheCreationTokens?: number
  /** 费用（美元） */
  costUsd?: number
  /** 模型上下文窗口大小 */
  contextWindow?: number
  /** 当前 thinking block 的 token 估算值（SDK 实时估算，非计费值） */
  thinkingEstimatedTokens?: number
  /** usage 数据最后更新时间戳（毫秒），用于 UI 提示数据时效 */
  usageUpdatedAt?: number
  /** 主 compact 边界递增；不是读数或时间，清理流状态不能使失效水位回退。 */
  contextUsageEpoch?: number
  /** 是否正在压缩上下文（手动 /compact 与自动阈值/溢出压缩共用） */
  isCompacting?: boolean
  /**
   * 本轮 run 是否就是一次手动压缩（含 compact_boundary 之后的收尾窗口）。
   * 只由 AgentView 的手动 /compact 路径置位，一直保留到整个 stream 结束（state 被删除），
   * 用于抑制压缩分隔符切换期间 AgentRunningIndicator 的短暂闪烁。
   * 自动压缩（阈值/溢出）不置位：压缩结束后本轮还要继续执行，运行指示必须立即恢复。
   */
  compactInFlight?: boolean
  /** Core 确认的本轮身份；桌面乐观发送阶段尚未取得。 */
  runId?: string
  /** 流式开始时间戳（用于思考计时持久化） */
  startedAt?: number
  /** 重试状态（扩展版） */
  retrying?: {
    /** 当前第几次尝试 */
    currentAttempt: number
    /** 最大尝试次数 */
    maxAttempts: number
    /** 重试历史记录（按时间顺序） */
    history: RetryAttempt[]
    /** 是否已失败 */
    failed: boolean
  }
}

/** 从 ToolActivity 派生状态 */
export function getActivityStatus(activity: ToolActivity): ActivityStatus {
  if (activity.isBackground) return 'backgrounded'
  if (!activity.done) return 'running'
  if (activity.isError) return 'error'
  return 'completed'
}

/**
 * 合并同层 TodoWrite 活动：多次调用只保留最新 input，置底显示
 *
 * TodoWrite 每次调用都包含完整的 todo 列表，只需展示最新状态。
 */
function mergeTodoWrites(activities: ToolActivity[]): ToolActivity[] {
  const todoWrites: ToolActivity[] = []
  const others: ToolActivity[] = []

  for (const a of activities) {
    if (a.toolName === 'TodoWrite') {
      todoWrites.push(a)
    } else {
      others.push(a)
    }
  }

  if (todoWrites.length === 0) return activities

  const latest = todoWrites[todoWrites.length - 1]!
  const allDone = todoWrites.every((t) => t.done)

  const merged: ToolActivity = {
    ...latest,
    done: allDone,
    isError: allDone && todoWrites.some((t) => t.isError),
  }

  return [...others, merged]
}

/**
 * 将扁平活动列表按 parentToolUseId 分组
 *
 * 返回顶层项（ActivityGroup | ToolActivity），
 * Task 类型的工具作为 group.parent，其子活动嵌套在 children 中。
 * 每层内 TodoWrite 合并去重并置底。
 */
export function groupActivities(activities: ToolActivity[]): Array<ActivityGroup | ToolActivity> {
  // 过滤幽灵条目：tool_progress 创建的空 input 条目，完成后仍无内容
  const filtered = activities.filter((a) => {
    if (a.done && Object.keys(a.input).length === 0 && !a.result) return false
    return true
  })
  const processed = mergeTodoWrites(filtered)

  const parentIds = new Set<string>()
  for (const a of processed) {
    if (a.toolName === 'Task' || a.toolName === 'Agent') parentIds.add(a.toolUseId)
  }

  const childrenMap = new Map<string, ToolActivity[]>()
  const topLevel: Array<ActivityGroup | ToolActivity> = []

  for (const a of processed) {
    if (a.parentToolUseId && parentIds.has(a.parentToolUseId)) {
      const children = childrenMap.get(a.parentToolUseId) ?? []
      children.push(a)
      childrenMap.set(a.parentToolUseId, children)
    } else {
      topLevel.push(a)
    }
  }

  return topLevel.map((item) => {
    if ('toolUseId' in item && parentIds.has(item.toolUseId)) {
      const children = childrenMap.get(item.toolUseId) ?? []
      return { parent: item, children: mergeTodoWrites(children) } as ActivityGroup
    }
    return item
  })
}

/** 判断是否为 ActivityGroup */
export function isActivityGroup(item: ActivityGroup | ToolActivity): item is ActivityGroup {
  return 'parent' in item && 'children' in item
}


/** 待自动发送的 Agent 提示（从设置页"对话完成配置"、规划中心启动 Todo Agent 等触发） */
export interface AgentPendingPrompt {
  sessionId: string
  message: string
  additionalDirectories?: string[]
}

// ===== Atoms =====

export const agentSessionsAtom = atom<AgentSessionMeta[]>([])
export const agentWorkspacesAtom = atom<AgentWorkspace[]>([])
export const currentAgentWorkspaceIdAtom = atom<string | null>(null)
/** 全局默认渠道 ID（新会话继承用，从 settings.json 加载） */
export const agentChannelIdAtom = atom<string | null>(null)
/** 全局默认模型 ID（新会话继承用，从 settings.json 加载） */
export const agentModelIdAtom = atom<string | null>(null)
/** Agent 启用的渠道 ID 列表（多选，设置页 Switch 开关控制） */
export const agentChannelIdsAtom = atom<string[]>([])
/** 新建 Agent 会话的默认 runtime；已加载会话始终以 metadata 为准。 */
export const agentRuntimeAtom = atom<'claude' | 'pi'>('pi')

/** Per-session 渠道 ID Map — sessionId → channelId */
export const agentSessionChannelMapAtom = atom<Map<string, string>>(new Map())
/** Per-session 模型 ID Map — sessionId → modelId */
export const agentSessionModelMapAtom = atom<Map<string, string>>(new Map())
export const currentAgentSessionIdAtom = atom<string | null>(null)
const agentStreamingStatesValueAtom = atom<Map<string, AgentStreamState>>(new Map())
/** 窗口/store 内每会话单调水位；流状态删除/新 run 重建不重置，窗口销毁时自然释放。 */
const agentContextUsageEpochsAtom = atom<ReadonlyMap<string, number>>(new Map())
export const agentSessionContextUsageEpochAtomFamily = atomFamily((sessionId: string) =>
  atom(get => get(agentContextUsageEpochsAtom).get(sessionId) ?? 0),
)
export const agentStreamingStatesAtom = atom(
  get => get(agentStreamingStatesValueAtom),
  (get, set, update: Map<string, AgentStreamState> | ((previous: Map<string, AgentStreamState>) => Map<string, AgentStreamState>)) => {
    const previous = get(agentStreamingStatesValueAtom)
    const next = typeof update === 'function' ? update(previous) : update
    const epochs = get(agentContextUsageEpochsAtom)
    let nextEpochs: Map<string, number> | undefined
    let normalized = next
    for (const [id, state] of next) {
      const retained = epochs.get(id) ?? 0
      // 状态已被删时，监听器可直接从空状态处理 compact_complete；其 epoch 是相对增量。
      const epoch = previous.has(id)
        ? Math.max(retained, state.contextUsageEpoch ?? 0)
        : retained + (state.contextUsageEpoch ?? 0)
      if (epoch > retained) (nextEpochs ??= new Map(epochs)).set(id, epoch)
      if (epoch > 0 && state.contextUsageEpoch !== epoch) {
        if (normalized === next) normalized = new Map(next)
        normalized.set(id, { ...state, contextUsageEpoch: epoch })
      }
    }
    if (nextEpochs) set(agentContextUsageEpochsAtom, nextEpochs)
    set(agentStreamingStatesValueAtom, normalized)
  },
)

/** Host activity is a display fact, never a stream/approval owner or replay cursor. */
export type ObservedAgentActivity = 'active' | 'inactive' | 'unknown'
export const agentObservedActivityAtom = atom<ReadonlyMap<string, ObservedAgentActivity>>(new Map())
export const agentObservedActivityAtomFamily = atomFamily((id: string) => atom(get => get(agentObservedActivityAtom).get(id)))
/** Mounted AgentViews (including split panes and standalone views), scoped to this window's store. */
export const visibleAgentViewsAtom = atom<ReadonlyMap<string, number>>(new Map())

/** 图片生成卡片按会话缓存；JSONL hydration 和实时 EventBus 更新均在此去重。 */
export const agentImageGenerationsAtom = atom<Map<string, AgentImageGenerationCard[]>>(new Map())
export function upsertAgentImageGeneration(cards: AgentImageGenerationCard[], incoming: AgentImageGenerationCard): AgentImageGenerationCard[] {
  const existing = cards.find((card) => card.id === incoming.id)
  if (existing && existing.updatedAt > incoming.updatedAt) return cards
  const next = existing ? cards.map((card) => card.id === incoming.id ? incoming : card) : [...cards, incoming]
  return next.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}
export const agentSessionImageGenerationsAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => get(agentImageGenerationsAtom).get(sessionId) ?? []),
)

/** Agent 流式结束后是否保持过程组展开，默认收起以降低结果阅读干扰 */
export const agentProcessGroupsKeepExpandedAtom = atomWithStorage<boolean>(
  'profer-agent-process-groups-keep-expanded',
  false,
)

/**
 * 单个 session 的 streaming state 派生 atomFamily — 按 sessionId 切片订阅。
 *
 * 直接订阅 agentStreamingStatesAtom 会让任意 session 的流式更新都触发 AgentView
 * 整树重渲染（10–30fps）。本 family 让订阅者只在本 session 的 state 引用变化时
 * 重渲染——其他 session 的更新虽然让 base atom 变化，但派生 atom 输出引用未变，
 * jotai 自动跳过通知。
 */
export const agentSessionStreamingStateAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => get(agentStreamingStatesAtom).get(sessionId)),
)

/**
 * 实时 SDKMessage 累积 Map — Phase 2 新增
 *
 * 流式期间每条 SDKMessage 直接追加，供新 UI 渲染。
 * 流式完成后清空（持久化消息从 JSONL 加载）。
 */
export const agentPersistenceMapAtom = atom<Map<string, AgentPersistenceState>>(new Map())

export const liveMessagesMapAtom = atom<Map<string, SDKMessage[]>>(new Map())

const EMPTY_LIVE_MESSAGES: SDKMessage[] = []

/** 单个 session 的实时消息切片，避免后台会话更新唤醒当前 AgentView。 */
export const liveMessagesAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => get(liveMessagesMapAtom).get(sessionId) ?? EMPTY_LIVE_MESSAGES),
)

export const agentPendingPromptAtom = atom<AgentPendingPrompt | null>(null)

/**
 * Agent 待发送文件列表 Map — 以 sessionId 为 key
 * 切换会话时保留各 session 自己的 pending files，与文字草稿语义一致
 */
export const agentSessionPendingFilesAtom = atom<Map<string, AgentPendingFile[]>>(new Map())

/**
 * 单个 session 的 pending files 派生 atom（读写）— 按 sessionId 切片
 * read：返回当前 session 的数组（空数组兜底）
 * write：接受新数组或 updater 函数，写回时空数组转为 delete，避免 Map 长期残留空 entry
 */
export const agentPendingFilesAtomFamily = atomFamily((sessionId: string) =>
  atom(
    (get) => get(agentSessionPendingFilesAtom).get(sessionId) ?? [],
    (_get, set, update: AgentPendingFile[] | ((prev: AgentPendingFile[]) => AgentPendingFile[])) => {
      set(agentSessionPendingFilesAtom, (prev) => {
        const current = prev.get(sessionId) ?? []
        const next = typeof update === 'function' ? update(current) : update
        const map = new Map(prev)
        if (next.length === 0) {
          map.delete(sessionId)
        } else {
          map.set(sessionId, next)
        }
        return map
      })
    },
  ),
)

// ===== 运行中追加消息队列 Atoms =====

/** 全局队列 Map — 以 sessionId 为 key，存运行中用户追加、待发送的消息 */
export const agentSessionMessageQueueAtom = atom<Map<string, import('@/lib/agent-message-queue').AgentQueuedMessage[]>>(new Map())

/**
 * 单个 session 的追加消息队列派生 atom（读写）— 按 sessionId 切片
 *
 * read：返回当前 session 的数组（空数组兜底）
 * write：接受新数组或 updater 函数，写回时空数组转为 delete，避免 Map 长期残留空 entry
 */
export const agentMessageQueueAtomFamily = atomFamily((sessionId: string) =>
  atom(
    (get) => get(agentSessionMessageQueueAtom).get(sessionId) ?? [],
    (_get, set, update: import('@/lib/agent-message-queue').AgentQueuedMessage[] | ((prev: import('@/lib/agent-message-queue').AgentQueuedMessage[]) => import('@/lib/agent-message-queue').AgentQueuedMessage[])) => {
      set(agentSessionMessageQueueAtom, (prev) => {
        const current = prev.get(sessionId) ?? []
        const next = typeof update === 'function' ? update(current) : update
        const map = new Map(prev)
        if (next.length === 0) {
          map.delete(sessionId)
        } else {
          map.set(sessionId, next)
        }
        return map
      })
    },
  ),
)

/**
 * 每会话「停止后队列暂停」的运行时缓存：停止时置 true，用户下一次显式发送/立即发送时置 false。
 * 只暂停自动发送，不动队列内容；不持久化——队列本身也在内存里。
 */
export const agentQueuePausedMapAtom = atom<Map<string, boolean>>(new Map())

/** 工作区能力版本号 — 每次修改 MCP/Skills 后自增，触发侧边栏重新获取 */
export const workspaceCapabilitiesVersionAtom = atom(0)

/** 工作区文件版本号 — 文件变化时自增，触发文件浏览器重新加载 */
export const workspaceFilesVersionAtom = atom(0)

/** 已读文件版本号 — 打开文件面板时同步到当前版本，用于「文件面板按钮红点只在有新变化时显示」的判断 */
export const seenFilesVersionAtom = atom(0)

// ===== 侧面板 Atoms =====

/** 侧面板是否打开（全局共享，所有会话共用一个状态）；默认关闭，避免启动时渲染右侧面板，用户展开后持久化 */
export const agentSidePanelOpenAtom = atomWithStorage<boolean>('profer-agent-sidepanel-open', false)

/** 旧全局宽度仅作初值，拖拽和浏览器自动展开都只更新当前会话。 */
const panelWidthStorage = createJSONStorage<number>()
const defaultPanelWidth = panelWidthStorage.getItem(
  'profer-agent-sidepanel-width-v2',
  initialRightPanelWidth(panelWidthStorage.getItem('profer-agent-sidepanel-width', RIGHT_PANEL_DEFAULT_WIDTH)),
)
const sessionPanelWidthAtom = atomFamily((sessionId: string) =>
  atomWithStorage(`profer-agent-sidepanel-width-session:${sessionId}`, defaultPanelWidth, panelWidthStorage, { getOnInit: true }),
)
export const agentSidePanelWidthAtom = atom(
  (get) => {
    const id = get(currentAgentSessionIdAtom)
    return id ? get(sessionPanelWidthAtom(id)) : defaultPanelWidth
  },
  (get, set, width: number) => {
    const id = get(currentAgentSessionIdAtom)
    if (id) set(sessionPanelWidthAtom(id), width)
  },
)

/** @deprecated 保留以兼容旧代码，但实际所有 session 都读全局 atom */
export const agentSidePanelOpenMapAtom = atom<Map<string, boolean>>(new Map())

export type AgentSidePanelBaseTab = 'session' | 'workspace' | 'changes' | 'system'
/** 右侧工作区 Tab：探索分支 Tab 化后只剩文件视图。 */
export type AgentSidePanelTab = AgentSidePanelBaseTab

/** 侧面板当前 Tab（per-session Map）。 */
export const agentDiffPanelTabAtom = atom<Map<string, AgentSidePanelTab>>(new Map())

/** Diff 视图模式：'split' | 'unified' */
export const agentDiffViewModeAtom = atom<'split' | 'unified'>('split')

/** Diff 刷新版本号 — 按 session 隔离，Agent 写工具完成时递增 */
export const agentDiffRefreshVersionAtom = atom(new Map<string, number>())

/** 当前会话选中的 worktree 路径，null = 默认行为（显示 session 改动） */
export const agentSelectedWorktreeAtom = atom(new Map<string, string | null>())

/** 是否有未查看的代码改动 — 按 session 隔离 */
export const agentDiffUnseenChangesAtom = atom(new Map<string, boolean>())

/** Agent 本轮刚修改但用户尚未查看的文件路径 — 按 session 隔离，Map<sessionId, Set<filePath>> */
export const agentDiffUnseenFilesAtom = atom(new Map<string, Set<string>>())

/**
 * 非 Git 目录中由 Agent 成功写入的文件变更，按会话保存。
 * 这些文件无法生成 Git diff，但应和 Git 改动共享「文件改动」入口。
 */
export const agentNonGitFileChangesAtom = atom<Map<string, SessionFileChange[]>>(new Map())

/** 当前 session 的 Agent run ID（渲染进程生成并传给主进程的 startedAt 时间戳）。 */
export const agentFileChangesCurrentRunAtom = atom<Map<string, string>>(new Map())

/**
 * Diff 数据缓存 — 按 session 隔离，存放上一次 IPC 拉取到的未暂存改动结果。
 *
 * 让 DiffChangesList 切走再切回时能立即拿到旧数据渲染（SWR 模式），
 * 避免 mount 时空数组误命中"没有代码改动"分支造成 ~1s 闪烁。
 * 数据新鲜度由 [[agentDiffRefreshVersionAtom]] 触发的后台 fetch 维护，无 TTL。
 */
export const agentDiffDataAtom = atom(new Map<string, UnstagedChangesResult>())

/** 当前会话的侧面板是否打开（派生只读：全局共享，但仅在有当前会话且为 Agent 模式时显示） */
export const currentSessionSidePanelOpenAtom = atom<boolean>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return false
  return get(agentSidePanelOpenAtom)
})

/** 当前会话的工作路径 Map — sessionId → path */
export const agentSessionPathMapAtom = atom<Map<string, string>>(new Map())

/**
 * 文件浏览器自动定位信号：当 Agent 调用写入类工具（Write/Edit/MultiEdit/NotebookEdit）时，
 * 设置该 atom；FileBrowser 实例订阅后，若路径落在自身 rootPath 下则展开祖先 + 滚动 + 高亮。
 * `ts` 用于触发同路径的二次脉冲（atom 比对引用）。
 */
export interface FileBrowserAutoReveal {
  sessionId: string
  path: string
  ts: number
  /** 是否同时将文件设为选中态 */
  select?: boolean
}
export const fileBrowserAutoRevealAtom = atom<FileBrowserAutoReveal | null>(null)

/**
 * 最近被 Agent 修改的文件路径（per-session，path → 修改时间戳 ms）。
 * FileBrowser 据此在文件行左侧渲染竖条标记，60s 后自动消失，
 * 用于让用户在错过 0.8s 脉冲后仍能看到「最近修改」状态。
 */
export const recentlyModifiedPathsAtom = atom<Map<string, Map<string, number>>>(new Map())

/** 最近修改标记的存活时间（毫秒） */
export const RECENTLY_MODIFIED_TTL_MS = 60_000

// ===== 权限系统 Atoms =====

/** 新会话默认权限模式 */
export const agentDefaultPermissionModeAtom = atom<ProferPermissionMode>(PROFER_DEFAULT_PERMISSION_MODE)

/** Per-session 权限模式 Map — sessionId → ProferPermissionMode */
export const agentPermissionModeMapAtom = atom<Map<string, ProferPermissionMode>>(new Map())

/**
 * 按 sessionId 派生该 session 的持久化权限模式。
 * 返回 `undefined`（session 不存在或未设置）或具体的 ProferPermissionMode 字符串，
 * jotai 用 === 比较，只有值真正变化时才通知下游——避免流式中无关字段更新引发 re-render。
 */
export const sessionPersistedPermissionModeAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const sessions = get(agentSessionsAtom)
    return sessions.find((s) => s.id === sessionId)?.permissionMode
  }),
)

/** 按 sessionId 派生该 session 是否存在于列表中（冷启动判断用） */
export const sessionExistsAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const sessions = get(agentSessionsAtom)
    return sessions.some((s) => s.id === sessionId)
  }),
)

/** Agent 思考模式 */
export const agentThinkingAtom = atom<ThinkingConfig | undefined>(undefined)

/** Agent 推理深度 */
export const agentEffortAtom = atom<AgentEffort | undefined>(undefined)

/** Agent 最大预算（美元/次） */
export const agentMaxBudgetUsdAtom = atom<number | undefined>(undefined)

/** Agent 最大轮次 */
export const agentMaxTurnsAtom = atom<number | undefined>(undefined)

/** 待处理的权限请求 Map — 以 sessionId 为 key，切换会话时保留状态 */
export const allPendingPermissionRequestsAtom = atom<Map<string, readonly PermissionRequest[]>>(new Map())

type PermissionRequestsUpdate = readonly PermissionRequest[] | ((prev: readonly PermissionRequest[]) => readonly PermissionRequest[])

/** 当前会话的权限请求队列（派生读写原子） */
export const pendingPermissionRequestsAtom = atom(
  (get): readonly PermissionRequest[] => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return []
    return get(allPendingPermissionRequestsAtom).get(currentId) ?? []
  },
  (get, set, update: PermissionRequestsUpdate) => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return
    set(allPendingPermissionRequestsAtom, (prev) => {
      const map = new Map(prev)
      const current = map.get(currentId) ?? []
      const newValue = typeof update === 'function' ? update(current) : update
      if (newValue.length === 0) map.delete(currentId)
      else map.set(currentId, newValue)
      return map
    })
  }
)

/**
 * 待确认的模型 Goal 提议 — 以 sessionId 为 key。
 *
 * 与 AskUser 不同，提议不阻塞模型当前轮：模型继续把手上的活做完，
 * 用户确认后才由主进程创建 Goal。因此这里只做展示与一次性提交。
 */
export const allPendingGoalProposalsAtom = atom<Map<string, readonly import('@profer/shared').GoalProposal[]>>(new Map())

/** 待处理的 AskUser 请求 Map — 以 sessionId 为 key，切换会话时保留状态 */
export const allPendingAskUserRequestsAtom = atom<Map<string, readonly AskUserRequest[]>>(new Map())

type AskUserRequestsUpdate = readonly AskUserRequest[] | ((prev: readonly AskUserRequest[]) => readonly AskUserRequest[])

/** 当前会话的 AskUser 请求队列（派生读写原子） */
export const pendingAskUserRequestsAtom = atom(
  (get): readonly AskUserRequest[] => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return []
    return get(allPendingAskUserRequestsAtom).get(currentId) ?? []
  },
  (get, set, update: AskUserRequestsUpdate) => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return
    set(allPendingAskUserRequestsAtom, (prev) => {
      const map = new Map(prev)
      const current = map.get(currentId) ?? []
      const newValue = typeof update === 'function' ? update(current) : update
      if (newValue.length === 0) map.delete(currentId)
      else map.set(currentId, newValue)
      return map
    })
  }
)

/** AskUser 单个问题的答案草稿（选项选择 + 自定义文本 + 是否展开「其他」） */
export interface AskUserQuestionAnswer {
  selected: string[]
  customText: string
  showCustom: boolean
}

/**
 * AskUser 提问答案草稿 — 按 requestId 索引，跟随请求生命周期。
 * 切换会话时请求在 allPendingAskUserRequestsAtom 按 session 保留，答案随之保留；
 * 请求解决/关闭/移除后由清理点（ask_user_resolved 事件、提交、关闭、删除会话）清除。
 * 不归属会话内容，与 agentSessionDraftsAtom 相互独立，互不污染。
 */
export const askUserAnswersAtom = atom<Map<string, Map<number, AskUserQuestionAnswer>>>(new Map())

/** 待处理的 ExitPlanMode 请求 Map — 以 sessionId 为 key */
export const allPendingExitPlanRequestsAtom = atom<Map<string, readonly ExitPlanModeRequest[]>>(new Map())

/** 当前处于 Plan 模式的会话 ID 集合 */
export const agentPlanModeSessionsAtom = atom<Set<string>>(new Set<string>())

export const currentAgentSessionAtom = atom<AgentSessionMeta | null>((get) => {
  const sessions = get(agentSessionsAtom)
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return null
  return sessions.find((s) => s.id === currentId) ?? null
})

export const agentStreamingAtom = atom<boolean>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return false
  return get(agentStreamingStatesAtom).get(currentId)?.running ?? false
})

export const agentStreamingContentAtom = atom<string>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return ''
  return get(agentStreamingStatesAtom).get(currentId)?.content ?? ''
})

export const agentToolActivitiesAtom = atom<ToolActivity[]>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return []
  return get(agentStreamingStatesAtom).get(currentId)?.toolActivities ?? []
})

export const agentStreamingModelAtom = atom<string | undefined>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return undefined
  return get(agentStreamingStatesAtom).get(currentId)?.model
})

export const agentRetryingAtom = atom<AgentStreamState['retrying'] | undefined>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return undefined
  return get(agentStreamingStatesAtom).get(currentId)?.retrying
})

export const agentStartedAtAtom = atom<number | undefined>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return undefined
  return get(agentStreamingStatesAtom).get(currentId)?.startedAt
})

export const agentRunningSessionIdsAtom = atom<Set<string>>((get) => {
  const states = get(agentStreamingStatesAtom)
  const ids = new Set<string>()
  for (const [id, state] of states) {
    if (state.running) ids.add(id)
  }
  for (const [id, status] of get(agentObservedActivityAtom)) {
    if (status === 'active') ids.add(id)
    if (status === 'unknown') ids.delete(id)
  }
  return ids
})

/** 侧边栏会话指示点状态 */
export type SessionIndicatorStatus = 'idle' | 'running' | 'blocked' | 'completed' | 'interrupted'

/**
 * 关闭态专用的内存未读集合（内部原子：外部一律通过 `unviewedCompletedSessionIdsAtom` 读写）。
 *
 * 关闭态的显示权威就是它，与既有实现逐点一致；10 处既有内存写入点（打开/切换/关闭标签页、
 * 切换器、窗口 focus、run 首次 running、external_run_started、侧边栏打开、团队工作区切换、
 * 完成时按 presence 判定入账）全部保留，不需要删任何一行。
 */
export const memoryUnviewedCompletedSessionIdsAtom = atom<Set<string>>(new Set<string>())

/**
 * 未读会话 ID 集合（对外唯一入口，**模式感知**）。
 *
 * - **关闭态**（`manualReadConfirmEnabled === false`，默认）：读＝内存集合，写＝内存集合。
 *   与既有实现零语义差异，消费方（侧边栏绿标、标签页指示点、任务栏角标、排序投影）完全不变。
 * - **开启态**：读＝由会话元数据 `completedButUnconfirmed` 派生（唯一事实源），
 *   写＝**静默丢弃**。这是刻意设计而不是疏忽：只有一处门控，就能让全部 10 个自动清除点
 *   在开启态失效，不需要逐个删除调用点、也不会漏点。开启态下「清未读」只剩主进程一个
 *   写入口（`setAgentSessionUnread`），三处状态由 `session_projection` 广播同帧同步。
 *
 * 派生读按签名缓存引用（`deriveUnreadIdsFromSessions`），内容不变时返回同一 Set 实例，
 * 避免下游 `useMemo` 依赖每帧失效。
 */
export const unviewedCompletedSessionIdsAtom = atom(
  (get) => {
    if (!get(manualReadConfirmEnabledAtom)) return get(memoryUnviewedCompletedSessionIdsAtom)
    return deriveUnreadIdsFromSessions(get(agentSessionsAtom))
  },
  (get, set, update: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    // 开启态：渲染层不得写本地事实源（未读事实源是主进程持久化字段）。
    if (get(manualReadConfirmEnabledAtom)) return
    const previous = get(memoryUnviewedCompletedSessionIdsAtom)
    set(memoryUnviewedCompletedSessionIdsAtom, typeof update === 'function' ? update(previous) : update)
  },
)

let lastIndicatorSignature = ''
let lastIndicatorMap = new Map<string, SessionIndicatorStatus>()

function getStableIndicatorMap(entries: Array<[string, SessionIndicatorStatus]>): Map<string, SessionIndicatorStatus> {
  entries.sort(([a], [b]) => a.localeCompare(b))
  const signature = entries.map(([id, status]) => `${id}:${status}`).join('|')
  if (signature === lastIndicatorSignature) return lastIndicatorMap
  lastIndicatorSignature = signature
  lastIndicatorMap = new Map(entries)
  return lastIndicatorMap
}

/** Dock/Launcher 角标数量：未查看完成会话 + 待处理阻塞请求 */
export const dockBadgeCountAtom = atom<number>((get) => {
  return calculateDockBadgeCount({
    unviewedCompletedCount: get(unviewedCompletedSessionIdsAtom).size,
    pendingPermissionCount: countPendingRequests(get(allPendingPermissionRequestsAtom)),
    pendingAskUserCount: countPendingRequests(get(allPendingAskUserRequestsAtom)),
    pendingExitPlanCount: countPendingRequests(get(allPendingExitPlanRequestsAtom)),
  })
})

/**
 * 每个会话的指示点状态（只包含非 idle 的会话）
 * 优先级：blocked > running > completed > idle
 */
export const ownerSessionIndicatorMapAtom = atom<Map<string, SessionIndicatorStatus>>((get) => {
  const streamStates = get(agentStreamingStatesAtom)
  const pendingPerms = get(allPendingPermissionRequestsAtom)
  const pendingAskUser = get(allPendingAskUserRequestsAtom)
  const pendingExitPlan = get(allPendingExitPlanRequestsAtom)
  const unviewedCompleted = get(unviewedCompletedSessionIdsAtom)

  const map = new Map<string, SessionIndicatorStatus>()

  for (const [id, state] of streamStates) {
    const isActive = state.running || state.stopping === true || state.backgroundWaiting === true
    if (!isActive) continue
    const display = deriveAgentRuntimeDisplay({
      running: state.running,
      stopping: state.stopping,
      backgroundWaiting: state.backgroundWaiting,
    })
    const hasBlock = (pendingPerms.get(id)?.length ?? 0) > 0
      || (pendingAskUser.get(id)?.length ?? 0) > 0
      || (pendingExitPlan.get(id)?.length ?? 0) > 0
    map.set(id, hasBlock ? 'blocked' : display.active ? 'running' : 'idle')
  }

  for (const id of unviewedCompleted) {
    if (!map.has(id)) {
      map.set(id, 'completed')
    }
  }

  return getStableIndicatorMap(Array.from(map.entries()))
})

/** Read-only decorations; never feed observed activity back into owner-only effects. */
export const agentSessionIndicatorMapAtom = atom<Map<string, SessionIndicatorStatus>>((get) => {
  const owner = get(ownerSessionIndicatorMapAtom)
  const observed = get(agentObservedActivityAtom)
  if (!observed.size) return owner
  const map = new Map(owner)
  const permissions = get(allPendingPermissionRequestsAtom)
  const questions = get(allPendingAskUserRequestsAtom)
  const plans = get(allPendingExitPlanRequestsAtom)
  for (const [id, status] of observed) {
    if (owner.get(id) === 'blocked') continue
    if (permissions.get(id)?.length || questions.get(id)?.length || plans.get(id)?.length) {
      map.set(id, 'blocked')
      continue
    }
    if (status === 'active') map.set(id, 'running')
    // Explicit idle also prevents persisted delegationStatus=running from resurrecting a stale badge.
    else if (!owner.has(id) || (owner.get(id) === 'running' && status === 'unknown')) map.set(id, 'idle')
  }
  return map
})

/**
 * 处理 AgentEvent 并更新流式状态（纯函数）
 */
function preserveFailedRetry(prev: AgentStreamState): AgentStreamState['retrying'] {
  return prev.retrying?.failed ? prev.retrying : undefined
}

export function applyAgentEvent(
  prev: AgentStreamState,
  event: AgentEvent,
): AgentStreamState {
  switch (event.type) {
    case 'text_delta':
      // 开始接收文本 - 清除非失败重试状态（失败历史仍需保留）
      return { ...prev, content: prev.content + event.text, retrying: preserveFailedRetry(prev) }

    case 'text_complete':
      // 用完整文本替换增量累积的文本（用于回放场景：只需 text_complete 即可重建文本状态）。
      // 完整文本代表成功收到模型响应，清除非失败 retry；retry_failed 仍由 failed=true 保留。
      return { ...prev, content: event.text, retrying: preserveFailedRetry(prev) }

    case 'tool_start': {
      const existing = prev.toolActivities.find((t) => t.toolUseId === event.toolUseId)
      if (existing) {
        return {
          ...prev,
          toolActivities: prev.toolActivities.map((t) =>
            t.toolUseId === event.toolUseId
              ? { ...t, input: event.input, intent: event.intent || t.intent, displayName: event.displayName || t.displayName }
              : t
          ),
          // 开始工具调用 - 清除非失败重试状态（失败历史仍需保留）
          retrying: preserveFailedRetry(prev),
        }
      }
      return {
        ...prev,
        toolActivities: [...prev.toolActivities, {
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          input: event.input,
          intent: event.intent,
          displayName: event.displayName,
          done: false,
          parentToolUseId: event.parentToolUseId,
        }],
        // 开始工具调用 - 清除非失败重试状态（失败历史仍需保留）
        retrying: preserveFailedRetry(prev),
      }
    }

    case 'tool_result':
      return {
        ...prev,
        toolActivities: prev.toolActivities.map((t) =>
          t.toolUseId === event.toolUseId
            ? { ...t, result: event.result, isError: event.isError, done: true, imageAttachments: event.imageAttachments }
            : t
        ),
      }

    case 'task_backgrounded':
      return {
        ...prev,
        toolActivities: prev.toolActivities.map((t) =>
          t.toolUseId === event.toolUseId
            ? { ...t, isBackground: true, taskId: event.taskId, done: true }
            : t
        ),
      }

    case 'task_progress':
      // 普通 tool 计时语义（仅当有真实 elapsedSeconds 时更新）
      if (event.elapsedSeconds != null) {
        return {
          ...prev,
          toolActivities: prev.toolActivities.map((t) =>
            t.toolUseId === event.toolUseId
              ? { ...t, elapsedSeconds: event.elapsedSeconds! }
              : t
          ),
        }
      }
      return prev

    case 'task_started': {
      // 查找匹配 toolUseId 的 ToolActivity，更新 intent 和 taskId
      let nextActivities = prev.toolActivities
      if (event.toolUseId) {
        if (prev.toolActivities.some((t) => t.toolUseId === event.toolUseId)) {
          nextActivities = prev.toolActivities.map((t) =>
            t.toolUseId === event.toolUseId
              ? { ...t, intent: event.description, taskId: event.taskId }
              : t
          )
        }
      }
      return { ...prev, toolActivities: nextActivities }
    }

    case 'shell_backgrounded':
      return {
        ...prev,
        toolActivities: prev.toolActivities.map((t) =>
          t.toolUseId === event.toolUseId
            ? { ...t, isBackground: true, shellId: event.shellId, done: true }
            : t
        ),
      }

    case 'shell_killed':
      return prev

    case 'task_notification':
      return prev

    case 'thinking_tokens':
      return {
        ...prev,
        thinkingEstimatedTokens: event.estimatedTokens,
      }

    case 'tool_use_summary':
      // 工具使用摘要 — 目前不影响流式状态，仅用于 UI 展示
      return prev

    case 'complete': {
      // 成功完成 — 清除 retrying，但保持 running: true
      // 等待 STREAM_COMPLETE IPC 回调通过删除流式状态来控制 UI 就绪状态
      // 这避免了用户在后端尚未完成清理时就能发送新消息的竞态条件
      // 同时将未完成的工具活动标记为 done（兜底）
      //
      // result 是整轮累计，不能用作单次上下文占用；无流式用量时由会话快照兜底。
      return {
        ...prev,
        ...(event.usage ? {
          ...(event.usage.costUsd != null && { costUsd: event.usage.costUsd }),
          ...(event.usage.contextWindow != null && { contextWindow: event.usage.contextWindow }),
        } : {}),
        retrying: preserveFailedRetry(prev),
        ...finalizeStreamingActivities(prev.toolActivities),
      }
    }

    case 'run_resumed':
      // 后台任务完成自动唤醒：从"空闲可输入"恢复到运行态（防御性，监听器已显式处理）。
      return { ...prev, running: true, backgroundWaiting: false }

    case 'typed_error':
      // 错误消息只负责展示，不能提前释放 renderer 运行态。
      // 主进程 active ownership 要到 owner finally 才释放；若此处先置 running=false，
      // 用户会在锁仍占用时发送/压缩，随后被主进程拒绝并出现乐观消息撤回。
      // 与 complete/stop 一致，只有 STREAM_COMPLETE IPC 才能真正结束运行态。
      return { ...prev, retrying: undefined }

    case 'error':
      // 同上：保留 running，retrying 由专用事件控制；等待 STREAM_COMPLETE 收尾。
      return prev

    case 'context_window':
      // 主端运行时快照/SDK 事件优先于模型名推断和任何旧 usage fallback。
      return {
        ...prev,
        contextWindow: event.contextWindow,
      }

    case 'usage_update':
      if (event.usage.inputTokens == null || !Number.isSafeInteger(event.usage.inputTokens) || event.usage.inputTokens <= 0) return prev
      return {
        ...prev,
        inputTokens: event.usage.inputTokens,
        outputTokens: event.usage.outputTokens,
        cacheReadTokens: event.usage.cacheReadTokens,
        cacheCreationTokens: event.usage.cacheCreationTokens,
        ...(event.usage.costUsd != null && { costUsd: event.usage.costUsd }),
        // 流式中 assistant 消息的 usage_update 可能携带推断的 contextWindow，
        // 若已有 result 消息提供的真实值，则不再覆盖。宿主快照缺窗口时也不能清掉已知值：
        // 窗口是模型属性，压缩/边界读数不换模型，清掉会让徽章失去分母。
        contextWindow: event.snapshot
          ? event.snapshot.contextWindow ?? prev.contextWindow
          : prev.contextWindow ?? event.usage.contextWindow,
        usageUpdatedAt: event.snapshot ? event.snapshot.usageUpdatedAt : Date.now(),
      }

    case 'compacting':
      // 自动压缩（阈值/溢出）与手动压缩都会到这里。这里只标记「正在压缩」，
      // 不置 compactInFlight：自动压缩结束后同一轮还会自动续跑，
      // 若把整轮当作手动压缩 run，运行指示与流式正文会被一路压到 run 结束（长会话看起来像卡死）。
      return { ...prev, isCompacting: true }

    case 'compact_complete':
      // 压缩前的读数已经失效，重新读取宿主快照或等待下一次模型调用。
      return { ...prev, contextUsageEpoch: (prev.contextUsageEpoch ?? 0) + 1,
        isCompacting: false, inputTokens: undefined, outputTokens: undefined,
        cacheReadTokens: undefined, cacheCreationTokens: undefined, usageUpdatedAt: undefined }

    case 'compact_failed':
      // 压缩失败/取消不会发 compact_boundary；同样必须释放压缩锁，
      // 否则本轮剩余时间既没有运行指示也不能输入。
      return { ...prev, isCompacting: false }

    case 'model_resolved':
      // 不用 SDK 返回的实际模型名覆盖，保持用户选择的 modelId
      // 以确保 resolveModelDisplayName 能匹配到渠道配置的显示名
      return prev

    case 'retrying':
      // 向后兼容：保留原有的简单 retrying 事件
      return {
        ...prev,
        retrying: prev.retrying ?? {
          currentAttempt: event.attempt,
          maxAttempts: event.maxAttempts,
          history: [],
          failed: false,
        },
      }

    case 'retry_attempt': {
      // 新增：记录详细的重试尝试
      const currentHistory = prev.retrying?.history ?? []
      return {
        ...prev,
        retrying: {
          currentAttempt: event.attemptData.attempt,
          maxAttempts: prev.retrying?.maxAttempts ?? 3,
          history: [...currentHistory, event.attemptData],
          failed: false,
        },
      }
    }

    case 'retry_cleared':
      // 新增：重试成功，清除状态
      return { ...prev, retrying: undefined }

    case 'retry_failed': {
      // 重试失败只更新重试展示，不提前结束运行态。
      // Pi 的 auto_retry_end 可能早于 session.prompt() / adapter queue 收尾；
      // 主进程 activeSessions 仍然持有运行所有权，真正结束必须由 STREAM_COMPLETE 收口。
      const finalHistory = prev.retrying?.history ?? []
      return {
        ...prev,
        retrying: {
          currentAttempt: event.finalAttempt.attempt,
          maxAttempts: prev.retrying?.maxAttempts ?? 3,
          history: [...finalHistory, event.finalAttempt],
          failed: true,
        },
      }
    }

    case 'permission_request':
      // 权限请求事件由 PermissionBanner 处理，不影响流式状态
      return prev

    case 'permission_resolved':
      // 权限解决事件由 PermissionBanner 处理，不影响流式状态
      return prev

    case 'ask_user_request':
      // AskUser 请求事件由 AskUserBanner 处理，不影响流式状态
      return prev

    case 'ask_user_resolved':
      // AskUser 解决事件由 AskUserBanner 处理，不影响流式状态
      return prev

    case 'prompt_suggestion':
      // 提示建议由全局监听器处理，不影响流式状态
      return prev

    case 'turn_suggestion':
      // 回合结束建议同样只进独立 atom，不影响流式状态
      return prev

    default:
      return prev
  }
}

/** 上下文使用量状态 */
export interface AgentContextStatus {
  isCompacting: boolean
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  costUsd?: number
  contextWindow?: number
  /** usage 数据最后更新时间戳（毫秒） */
  usageUpdatedAt?: number
}

/** 当前会话的上下文使用量派生 atom */
export const agentContextStatusAtom = atom<AgentContextStatus>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return { isCompacting: false }
  const state = get(agentStreamingStatesAtom).get(currentId)
  return {
    isCompacting: state?.isCompacting ?? false,
    inputTokens: state?.inputTokens,
    outputTokens: state?.outputTokens,
    cacheReadTokens: state?.cacheReadTokens,
    cacheCreationTokens: state?.cacheCreationTokens,
    costUsd: state?.costUsd,
    contextWindow: state?.contextWindow,
    usageUpdatedAt: state?.usageUpdatedAt,
  }
})

/**
 * Agent 流式错误消息 Map — 以 sessionId 为 key
 * 错误发生时写入，下次发送或手动关闭时清除
 */
export const agentStreamErrorsAtom = atom<Map<string, string>>(new Map())

/**
 * Agent 消息刷新版本 Map — 以 sessionId 为 key
 * 全局监听器在流式完成/错误时递增版本号，
 * AgentView 监听版本号变化来重新加载消息。
 */
export const agentMessageRefreshAtom = atom<Map<string, number>>(new Map())

/**
 * 持久化 SDKMessage 的内存缓存 Map — 以 sessionId 为 key
 * 用于消除「切换会话时先清空 → 等待 IPC 全量读盘」的可见空窗：
 * 命中缓存可立即填充消息区，IPC 返回后再覆盖为最新数据。
 *
 * 内存安全：缓存条目随会话数增长会无限膨胀（长会话的消息数组很大），
 * 因此通过 setSessionMessagesCache 做 LRU 淘汰，仅保留最近访问的
 * AGENT_MSG_CACHE_MAX 个会话；会话删除时也需主动剔除对应条目。
 */
export const AGENT_MSG_CACHE_MAX = 20
const agentHistoryEntriesAtom = atom<Map<string, AgentHistoryCacheEntry>>(new Map())
// Per-store maps stay authoritative. The weak set prevents resurrecting removed slot objects
// without retaining session IDs or message bodies.
const retiredHistorySlotsAtom = atom(() => new WeakSet<object>())
export const agentSDKMessagesCacheAtom = atom(
  get => get(agentHistoryEntriesAtom),
  (get, set, update: Map<string, AgentHistoryCacheEntry> | ((prev: Map<string, AgentHistoryCacheEntry>) => Map<string, AgentHistoryCacheEntry>)) => {
    const prev = get(agentHistoryEntriesAtom)
    const retiredHistorySlots = get(retiredHistorySlotsAtom)
    const requested = typeof update === 'function' ? update(prev) : update
    if (requested === prev) return
    const next = new Map(requested)
    for (const [id, entry] of prev) if (next.get(id)?.slot !== entry.slot) retiredHistorySlots.add(entry.slot)
    for (const [id, entry] of next) if (retiredHistorySlots.has(entry.slot)) next.delete(id)
    while (next.size > AGENT_MSG_CACHE_MAX) {
      const id = next.keys().next().value!
      retiredHistorySlots.add(next.get(id)!.slot); next.delete(id)
    }
    set(agentHistoryEntriesAtom, next)
  },
)

/**
 * 被外部化的消息按 sessionId → uuid 缓存的「完整版」。
 *
 * 落盘时，超限消息里的大载荷会被搬到 blob，行内只留前 2000 字片段
 * （见 `main/lib/agent-session-manager.ts` 的 `externalizeSerializedSessionLine`）。
 * 所以渲染层拿到的是片段版本。用户点击「加载全文」后才通过 IPC 取回原文并存进这里，
 * 由 `allSDKMessages` 覆盖回去——这样下游（turn 分组、工具结果查找、工具卡片的
 * 「显示全部」按钮）**无需任何改动**就能看到完整内容。
 *
 * 为什么用全局 atom 而不是组件 state：需要它的组件分散在多处，用 atom 可以避免
 * 层层透传回调。按 sessionId 再分一层，是为了关闭标签/删除会话时可以精确释放；
 * 这也保证了「大内容只在用户主动要求时才进渲染进程，并能随会话关闭释放」。
 */
export const resolvedBlobMessagesAtom = atom<Map<string, Map<string, SDKMessage>>>(new Map())

/**
 * 从 session-keyed Map 删除一条会话。
 *
 * 没命中时保持原引用，避免无效更新触发订阅组件重渲染；命中时返回新 Map。
 * 消息窗口缓存与完整版 blob 缓存共用它，保证关闭/归档/删除会话时的释放语义一致。
 */
export function deleteSessionMapEntry<T>(prev: Map<string, T>, sessionId: string): Map<string, T> {
  if (!prev.has(sessionId)) return prev
  const next = new Map(prev)
  next.delete(sessionId)
  return next
}

/**
 * 写入会话消息缓存并执行 LRU 淘汰。
 * 利用 JS Map 的插入顺序：删除已存在的 key 再重新 set，使其移到「最新」位置；
 * 超出上限时从头部（最旧）删除，直到回到上限内。返回新的 Map（不可变更新）。
 */
export function setSessionMessagesCache(
  prev: Map<string, AgentHistoryCacheEntry>,
  sessionId: string,
  entry: AgentHistoryCacheEntry,
): Map<string, AgentHistoryCacheEntry> {
  const next = new Map(prev)
  next.delete(sessionId)
  next.set(sessionId, entry)
  return next
}

/** 当前 Agent 会话的错误消息（派生只读原子） */
export const currentAgentErrorAtom = atom<string | null>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return null
  return get(agentStreamErrorsAtom).get(currentId) ?? null
})

/**
 * Agent 会话输入框草稿 Map — 以 sessionId 为 key
 * 用于在切换会话时保留输入框内容
 */
export const agentSessionDraftsAtom = atom<Map<string, string>>(new Map())

/** 单个 session 的 markdown 草稿派生 atom — 按 sessionId 切片订阅 */
export const agentSessionDraftAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => get(agentSessionDraftsAtom).get(sessionId) ?? ''),
)

/**
 * Agent 会话输入框 HTML 草稿 Map — 以 sessionId 为 key
 * 保存 TipTap 编辑器的原始 HTML，用于切换会话时恢复 mention 等富文本节点
 */
export const agentSessionDraftHtmlAtom = atom<Map<string, string>>(new Map())

/** 单个 session 的 HTML 草稿派生 atom — 按 sessionId 切片订阅 */
export const agentSessionDraftHtmlAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => get(agentSessionDraftHtmlAtom).get(sessionId) ?? ''),
)

/**
 * 会话附加目录 Map — 以 sessionId 为 key
 * 存储每个会话通过"附加文件夹"功能关联的外部目录路径列表。
 * 这些路径作为 SDK additionalDirectories 参数传递。
 */
export const agentAttachedDirectoriesMapAtom = atom<Map<string, string[]>>(new Map())

/**
 * 会话附加文件 Map — 以 sessionId 为 key
 * 存储每个会话通过"附加文件"功能关联的外部文件路径列表。
 */
export const agentAttachedFilesMapAtom = atom<Map<string, string[]>>(new Map())

/**
 * 工作区级附加目录列表（按 workspaceId 存储）
 *
 * 工作区内所有会话共享这些附加目录。
 */
export const workspaceAttachedDirectoriesMapAtom = atom<Map<string, string[]>>(new Map())

/**
 * 工作区级附加文件列表（按 workspaceId 存储）
 *
 * 工作区内所有会话共享这些附加文件。
 */
export const workspaceAttachedFilesMapAtom = atom<Map<string, string[]>>(new Map())

/** 当前 Agent 会话的草稿内容（派生读写原子） */
export const currentAgentSessionDraftAtom = atom(
  (get) => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return ''
    return get(agentSessionDraftsAtom).get(currentId) ?? ''
  },
  (get, set, newDraft: string) => {
    const currentId = get(currentAgentSessionIdAtom)
    if (!currentId) return
    set(agentSessionDraftsAtom, (prev) => {
      const map = new Map(prev)
      if (newDraft.trim() === '') {
        map.delete(currentId)
      } else {
        map.set(currentId, newDraft)
      }
      return map
    })
  }
)

// ===== 提示建议 Atoms =====

/** Agent 提示建议 Map — 以 sessionId 为 key，存储最近一条建议 */
export const agentPromptSuggestionsAtom = atom<Map<string, string>>(new Map())

/** 当前 Agent 会话的提示建议（派生只读原子） */
export const currentAgentSuggestionAtom = atom<string | null>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return null
  return get(agentPromptSuggestionsAtom).get(currentId) ?? null
})

/** 回合结束后的「下一句输入建议」Map — 与 Plan 模式的 prompt_suggestion 分开存放。 */
export const agentTurnSuggestionsAtom = atom<Map<string, string>>(new Map())

/** 当前 Agent 会话的回合结束建议（派生只读原子）。 */
export const currentAgentTurnSuggestionAtom = atom<string | null>((get) => {
  const currentId = get(currentAgentSessionIdAtom)
  if (!currentId) return null
  return get(agentTurnSuggestionsAtom).get(currentId) ?? null
})

// ===== 后台任务管理 =====

export type AgentSessionTaskPanelMode = 'closed' | 'open' | 'history'
export const agentSessionTaskPanelModeAtomFamily = atomFamily((_sessionId: string) => atom<AgentSessionTaskPanelMode>('closed'))
export const reviewedBackgroundTaskFailuresAtomFamily = atomFamily((_sessionId: string) => atom<string[]>([]))

/**
 * 后台任务数据结构
 *
 * 用于 ActiveTasksBar 显示运行中的 Agent 任务和 Shell 任务。
 */
export interface BackgroundTask {
  /** 任务或 Shell ID */
  id: string
  /** 任务类型 */
  type: 'agent' | 'shell'
  /** 关联的工具调用 ID（用于滚动定位到实时工具调用） */
  toolUseId: string
  /** 任务开始时间戳 */
  startTime: number
  /** 已耗时（秒） */
  elapsedSeconds: number
  /** 任务意图/描述 */
  intent?: string
  /** 最近一次从 Runtime 查询到的输出 */
  output?: string
}

/**
 * 后台任务列表原子家族
 *
 * 按 sessionId 隔离，每个会话独立管理后台任务。
 * 任务完成后从列表中移除（只显示运行中任务）。
 */
export const backgroundTasksAtomFamily = atomFamily((sessionId: string) =>
  atom<BackgroundTask[]>([])
)

/**
 * SDK 后台任务摘要原子家族（result 消息携带的 background_tasks）
 *
 * SDK 的 result 消息会携带 background_tasks（含 command/status/type），
 * 用于「会话内显示在跑什么后台任务/命令」。按 sessionId 隔离。
 * 与 backgroundTasksAtomFamily 的区别：前者是 agent/shell 抽象任务事件，
 * 这里是 SDK 在 result 时给的更完整后台任务摘要（可含 command）。
 */
export const sdkBackgroundTasksAtomFamily = atomFamily((sessionId: string) =>
  atom<SDKBackgroundTaskSummary[]>([])
)

// ===== Graph 追问状态 =====

/** Graph 追问上下文（点击节点后设置，触发底部输入条） */
export interface GraphQuestionContext {
  sessionId: string
  taskId: string
  taskSubject: string
}

/** Graph 追问 atom：非空时显示底部输入条 */
export const graphQuestionAtom = atom<GraphQuestionContext | null>(null)

// ===== 用户打断状态 =====

/** 被用户手动打断的会话集合（仅当前 streaming 周期有效，reload 后清除） */
export const stoppedByUserSessionsAtom = atom<Set<string>>(new Set<string>())

// ===== 初始化就绪状态 =====

/** AgentSettingsInitializer 是否已完成加载（渠道/工作区/设置全部就绪） */
export const agentSettingsReadyAtom = atom(false)

/** 从会话/工作区文件面板跳到“系统文件”页并打开所在目录。 */
export const coreSystemRevealAtom = atom<{ dir: string; ts: number } | null>(null)
