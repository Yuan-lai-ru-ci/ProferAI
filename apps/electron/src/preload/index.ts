import { CORE_DOMAIN_CHANNELS } from '../lib/core-domain-channels'
import { CORE_PAYLOAD_CHANNELS } from '../lib/core-payload-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../lib/core-maintenance-channels'
import { CORE_CHAT_CHANNELS } from '../lib/core-chat-channels'
import { CORE_RESOURCE_OPERATIONS } from '../lib/core-resource-channels'
import type { WindowSessionNavigation, WindowNavigationResult, AcceptWindowSessionMove, AppWindowSession, PrepareWindowSessionMove, PrepareWindowSessionMoveResult, WindowMoveResult } from '@profer/shared'
import type { CoreResourceScope } from '../lib/core-resource-channels'
import type { ProferPluginPagePlacement, ProferPluginPagePlacementPreference, ProferPluginTaskReference, ProferPluginRoutingState } from '@profer/plugin-api'
/**
 * Preload 脚本
 *
 * 通过 contextBridge 安全地将 API 暴露给渲染进程
 * 使用上下文隔离确保安全性
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS, CHANNEL_IPC_CHANNELS, CHAT_IPC_CHANNELS, AGENT_IPC_CHANNELS, LARK_IPC_CHANNELS, ENVIRONMENT_IPC_CHANNELS, INSTALLER_IPC_CHANNELS, PROXY_IPC_CHANNELS, GITHUB_RELEASE_IPC_CHANNELS, CHANGELOG_IPC_CHANNELS, SYSTEM_PROMPT_IPC_CHANNELS, CHAT_TOOL_IPC_CHANNELS, FEISHU_IPC_CHANNELS, DINGTALK_IPC_CHANNELS, WECHAT_IPC_CHANNELS, AUTOMATION_IPC_CHANNELS, RECOMMENDATION_IPC_CHANNELS, PLANNING_IPC_CHANNELS, AUTH_IPC_CHANNELS, TERMINAL_IPC_CHANNELS, SKILL_MASTER_IPC_CHANNELS, GLOBAL_SKILL_IPC_CHANNELS, AGENT_PRESET_IPC_CHANNELS, type Todo, type CalendarEvent, type TodoListQuery, type CalendarEventListQuery, type PlanningGroup, type PlanningGroupScope, type PlanningTag, type PlanningReminder, type ActivePlanningReminder, type PlanningAgentOperation, type PlanningChange, type CreateTodoInput, type UpdateTodoInput, type CreateCalendarEventInput, type UpdateCalendarEventInput, type CreatePlanningGroupInput, type UpdatePlanningGroupInput, type CreatePlanningTagInput, type UpdatePlanningTagInput, type SnoozePlanningReminderInput, type StartTodoAgentInput, type StartTodoAgentResult, type TodoAgentSessionActivation, type ChangelogEntry, type AgentPreset, type AgentPresetCreateInput, type AgentPresetUpdateInput, type AgentPresetImportResult } from '@profer/shared'
import { CORE_CONNECTION_IPC_CHANNELS } from '../types'
import { EXECUTION_ENVIRONMENT_IPC_CHANNELS } from '@profer/shared'
import { USER_PROFILE_IPC_CHANNELS, SETTINGS_IPC_CHANNELS, CORE_TARGET_IPC_CHANNELS, SKIN_IPC_CHANNELS, SCRATCH_PAD_IPC_CHANNELS, APP_ICON_IPC_CHANNELS, DOCK_BADGE_IPC_CHANNELS, STORAGE_IPC_CHANNELS, NOTIFICATION_SOUND_IPC_CHANNELS, DESKTOP_NOTIFICATION_IPC_CHANNELS, COMPUTER_IPC_CHANNELS } from '../types'
import { PROFER_PLUGIN_IPC_CHANNELS, type ProferInstalledPlugin, type ProferPluginOperationResult, type ProferPluginViewInstance, type ProferPluginViewLayout } from '@profer/plugin-api'
import { VISUALIZATION_IPC, type VisualizationContent, type VisualizationRecord, type VisualizationViewState } from '@profer/shared'

let resourceTarget: CoreResourceScope | null = null
let resourceSnapshotRequest: Promise<{ currentId: string; generation: number }> | null = null
let resourceTargetVersion = 0
function updateResourceTarget(snapshot: { currentId: string; generation: number }): void {
  resourceTarget = { targetId: snapshot.currentId, generation: snapshot.generation }
}
ipcRenderer.on('core-target:changed', (_event, snapshot: { currentId: string; generation: number }) => {
  if (resourceTarget?.targetId === snapshot.currentId && resourceTarget.generation === snapshot.generation) return
  resourceTargetVersion += 1
  updateResourceTarget(snapshot)
})
function invokeScopedCoreResource(channel: string, ...args: unknown[]): ReturnType<typeof ipcRenderer.invoke> {
  return invokeScopedCoreResourceAt(channel, undefined, ...args)
}
async function invokeScopedCoreResourceAt(channel: string, expected: CoreResourceScope | undefined, ...args: unknown[]): ReturnType<typeof ipcRenderer.invoke> {
  if (!CORE_RESOURCE_OPERATIONS[channel] && !CORE_CHAT_CHANNELS.has(channel) && !CORE_MAINTENANCE_CHANNELS.has(channel) && !CORE_PAYLOAD_CHANNELS.has(channel) && !Object.hasOwn(CORE_DOMAIN_CHANNELS, channel)) throw new Error('未知 Core 资源通道')
  const captured = resourceTarget
  const capturedVersion = resourceTargetVersion
  if (!captured) {
    resourceSnapshotRequest ??= ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.LIST).then((snapshot: { currentId: string; generation: number }) => {
      // 查询期间广播优先；迟到的旧目录不能覆盖已选目标。
      if (resourceTargetVersion === capturedVersion && !resourceTarget) updateResourceTarget(snapshot)
      return snapshot
    }).finally(() => { resourceSnapshotRequest = null })
    const initial = await resourceSnapshotRequest
    // 首次接入收到广播并不等于切换：查询与广播确认同一路由时请求仍有效。
    // 真正切换（包括同目标的新代次）仍不得把旧请求转发到新路由。
    if (!initial || resourceTarget?.targetId !== initial.currentId || resourceTarget.generation !== initial.generation) {
      throw new Error(channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST ? 'CHAT_SUBMIT_REJECTED: Core 已切换，未派发请求' : 'Core 已切换，请重新操作')
    }
  }
  const scope = expected ?? captured ?? resourceTarget
  if (!scope || resourceTarget?.targetId !== scope.targetId || resourceTarget.generation !== scope.generation) {
    throw new Error(channel === CHAT_IPC_CHANNELS.SUBMIT_REQUEST ? 'CHAT_SUBMIT_REJECTED: Core 已切换，未派发请求' : 'Core 已切换，请重新操作')
  }
  const forwarded = args.slice()
  while (forwarded.length > 0 && forwarded[forwarded.length - 1] === undefined) forwarded.pop()
  const result: unknown = await ipcRenderer.invoke(channel, ...forwarded, { __proferCoreResourceScope: scope })
  if (channel !== CHAT_IPC_CHANNELS.SUBMIT_REQUEST && (resourceTarget?.targetId !== scope.targetId || resourceTarget.generation !== scope.generation)) throw new Error('Core 已切换，忽略旧资源响应')
  return result
}
import type { CustomNotificationSound } from '../types'
import type { AgentNavigationIndexEntry, AgentNavigationIndexPayload } from '@profer/shared'
import type { PresetReference, PresetReferenceReport, PresetScopeRebindResult, LarkCliStatus, LarkCliOperationResult, LarkLoginStartResult, LarkLoginEvent, LarkMcpCredentialsInput, LarkMcpSetupResult, LarkMcpStatus } from '@profer/shared'
import type {
  RuntimeStatus,
  GitRepoStatus,
  Channel,
  ChannelCreateInput,
  ChannelUpdateInput,
  ChannelTestResult,
  ChannelPlanQuotaResult,
  FetchModelsInput,
  FetchModelsResult,
  ConversationMeta,
  ChatMessage,
  ChatSendInput,
  GenerateTitleInput,
  StreamChunkEvent,
  StreamReasoningEvent,
  StreamCompleteEvent,
  StreamErrorEvent,
  StreamToolActivityEvent,
  StreamUserEvent,
  AttachmentSaveInput,
  AttachmentSaveResult,
  FileDialogResult,
  RecentMessagesResult,
  MessageSearchResult,
  BranchTreeSnapshot,
  AgentSessionMeta,
  SessionIndexRepairInput,
  SessionIndexRepairResult,
  SessionIndexStatus,
  AgentSessionHandoffRequest,
  AgentSessionHandoffResult,
  AgentRuntime,
  AgentEffort,
  AgentThinkingLevel,
  ProviderType,
  ReasoningCapability,
  SDKMessage,
  AgentSendInput,
  AgentContextUsageSnapshot,
  AgentStreamEvent,
  AgentStreamCompletePayload,
  AgentRuntimeRestoreSnapshot,
  UpdateAgentInterruptStateInput,
  AgentWorkspace,
  ProjectWorkspaceTarget,
  ProjectWorkspaceOpenResult,
  AgentGenerateTitleInput,
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentAttachDirectoryInput,
  AgentAttachFileInput,
  WorkspaceAttachDirectoryInput,
  WorkspaceAttachFileInput,
  GetTaskOutputInput,
  GetTaskOutputResult,
  StopTaskInput,
  WorkspaceMcpConfig,
  GlobalMcpDefinition,
  WorkspaceGlobalMcpSummary,
  SkillMeta,
  OtherWorkspaceSkillsGroup,
  OtherWorkspacePresetsGroup,
  WorkspaceCapabilities,
  WorkspaceMemorySummary,
  SkillFileContent,
  SkillFileNode,
  MemoryWikilinkTarget,
  MemoryBacklink,
  FileEntry,
  FileSearchResult,
  EnvironmentCheckResult,
  InstallerManifest,
  InstallerDownloadRequest,
  InstallerDownloadResult,
  InstallerProgressPayload,
  ProxyConfig,
  SystemProxyDetectResult,
  GitHubRelease,
  GitHubReleaseListOptions,
  PermissionRequest,
  PermissionResponse,
  ProferPermissionMode,
  AskUserRequest,
  AskUserResponse,
  ExitPlanModeResponse,
  SystemPromptConfig,
  SystemPrompt,
  SystemPromptCreateInput,
  SystemPromptUpdateInput,
  ChatToolInfo,
  ChatToolState,
  ChatToolMeta,
  MoveSessionToWorkspaceInput,
  ForkSessionInput,
  ListSessionProcessesInput,
  KillProcessInput,
  SessionProcessInfo,
  RewindSessionInput,
  RewindSessionResult,
  SessionHealth,
  AgentMessageSearchResult,
  AgentSessionReferenceSearchInput,
  AgentSessionReferenceSearchResult,
  DetachedPreviewWindowData,
  DetachedPreviewWindowInput,
  TerminalCreateInput,
  TerminalInput,
  TerminalResizeInput,
  TerminalSnapshot,
  TerminalState,
  TerminalOutputEvent,
  TerminalExitEvent,
  FeishuConfig,
  FeishuConfigInput,
  FeishuBridgeState,
  FeishuTestResult,
  FeishuChatBinding,
  FeishuPresenceReport,
  FeishuUpdateBindingInput,
  DingTalkConfig,
  DingTalkConfigInput,
  DingTalkBridgeState,
  DingTalkTestResult,
  WeChatConfig,
  WeChatBridgeState,
  AgentQueueMessageInput,
  PendingRequestsSnapshot,
  Automation,
  CreateAutomationInput,
  UpdateAutomationInput,
} from '@profer/shared'
import type {
  UserProfile,
  AppSettings,
  DeveloperSettingsSnapshot,
  PocketModeStatus,
  QuickTaskSubmitInput,
  QuickTaskOpenSessionData,
  VoiceDictationAudioChunkInput,
  VoiceDictationCommitInput,
  VoiceDictationCommitResult,
  VoiceDictationResizeInput,
  VoiceDictationSettings,
  VoiceDictationSettingsUpdate,
  VoiceDictationStartInput,
  VoiceDictationStateEvent,
  VoiceDictationStopInput,
  VoiceDictationTestResult,
  VoiceDictationTranscriptEvent,
  MicPermissionResult,
  TrayCreateSessionData,
  TrayOpenAgentSessionData,
} from '../types'
import { QUICK_TASK_IPC_CHANNELS, TRAY_IPC_CHANNELS, VOICE_DICTATION_IPC_CHANNELS } from '../types'
import { createComposerApi } from './composer-api'

/**
 * 暴露给渲染进程的 API 接口定义
 */
export interface ElectronAPI {
  /** 会话内可视化记录、HTML 修订及受限的持久化视图状态。 */
  listVisualizations: (sessionId: string) => Promise<VisualizationRecord[]>
  readVisualization: (input: { sessionId: string; id: string; revision?: string }) => Promise<VisualizationContent>
  readVisualizationViewState: (input: { sessionId: string; id: string; revision: string }) => Promise<VisualizationViewState>
  saveVisualizationViewState: (input: { sessionId: string; id: string; revision: string; state: VisualizationViewState }) => Promise<void>
  /** theme 为渲染进程当前生效的宿主 token（含皮肤）；缺省时导出页走浅色基线 */
  exportVisualization: (input: { sessionId: string; id: string; revision: string; theme?: Record<string, string> }) => Promise<string | null>

  /** 获取宿主操作系统和 CPU 架构，供安装包选择使用 */
  getPlatformInfo: () => { platform: NodeJS.Platform; arch: string }

  /** 手写笔墨迹识别：传入 PNG dataURL，返回识别文本（macOS Vision，离线） */
  recognizeHandwriting: (pngBase64: string) => Promise<{ text: string; error?: 'unsupported-platform' | 'helper-missing' | 'recognize-failed' }>

  /**
   * 本地终端（命令行 Tab）。
   *
   * PTY 只在 Electron 本机存在，远端 Core 会话不提供终端能力。
   * 视图卸载不会终止进程，重新挂载用 getTerminalSnapshot 回放。
   */
  createTerminal: (input: TerminalCreateInput) => Promise<TerminalState>
  writeTerminal: (input: TerminalInput) => Promise<void>
  resizeTerminal: (input: TerminalResizeInput) => Promise<void>
  killTerminal: (terminalId: string) => Promise<void>
  getTerminalSnapshot: (terminalId: string) => Promise<TerminalSnapshot>
  /** 当前窗口仍在运行的终端：渲染进程重载后据此恢复终端工作页。 */
  listTerminals: () => Promise<TerminalState[]>
  onTerminalOutput: (callback: (event: TerminalOutputEvent) => void) => () => void
  onTerminalExit: (callback: (event: TerminalExitEvent) => void) => () => void

  /** 输入区工具栏按业务域收敛的宿主能力；底层仍复用现有 IPC channel。 */
  composer: {
    chat: {
      updateModel: (id: string, modelId?: string, channelId?: string) => Promise<ConversationMeta>
      openFileDialog: () => Promise<FileDialogResult>
    }
    agent: {
      updateModel: (id: string, channelId?: string, modelId?: string) => Promise<AgentSessionMeta>
      updatePermissionMode: (sessionId: string, mode: ProferPermissionMode, expectedRevision?: number) => Promise<AgentSessionMeta>
      updateOpenAIThinkingLevel: (sessionId: string, level: AgentThinkingLevel | null) => Promise<AgentSessionMeta>
      updateEffort: (sessionId: string, effort: AgentEffort | null) => Promise<AgentSessionMeta>
      updateRuntime: (sessionId: string, runtime: AgentRuntime) => Promise<AgentSessionMeta>
      getWorkPolicy: (sessionId: string) => Promise<import('@profer/shared').WorkPolicySummary | null>
      listPresets: (workspaceSlug?: string, includeInactiveGlobal?: boolean) => Promise<AgentPreset[]>
      rebindPreset: (sessionId: string, reference: PresetReference, expectedRevision?: number) => Promise<AgentSessionMeta>
      openFileDialog: () => Promise<FileDialogResult>
      openFolderDialog: () => Promise<{ path: string; name: string } | null>
      getReasoningCapability: (provider: ProviderType, modelId: string | undefined, baseUrl?: string) => Promise<ReasoningCapability | undefined>
      getGraphSummary: (sessionId: string) => Promise<import('@profer/project-core').GraphSummary>
      attachDirectory: (input: AgentAttachDirectoryInput) => Promise<string[]>
    }
    tools: {
      list: () => Promise<ChatToolInfo[]>
      updateState: (toolId: string, state: ChatToolState, scope?: CoreResourceScope) => Promise<void>
    }
    voice: {
      getSettings: () => Promise<VoiceDictationSettings>
      toggle: () => Promise<void>
    }
    settings: {
      update: (updates: Partial<AppSettings>) => Promise<AppSettings>
    }
  }


  /**
   * 获取运行时状态
   * @returns 运行时状态，包含 Bun、Git 等信息
   */
  getRuntimeStatus: () => Promise<RuntimeStatus | null>

  /**
   * 重新初始化运行时状态（重新跑 Node / Bun / Git / Shell 检测）
   * 用户安装完 Git / Node 后触发，强制刷新缓存
   */
  reinitRuntime: () => Promise<RuntimeStatus>

  /**
   * 获取指定目录的 Git 仓库状态
   * @param dirPath - 目录路径
   * @returns Git 仓库状态
   */
  getGitRepoStatus: (dirPath: string) => Promise<GitRepoStatus | null>

  /** 获取未暂存的变更文件列表 */
  getUnstagedChanges: (dirPath: string, sessionPath?: string, workspaceFilesPath?: string, extraPaths?: string[], sessionId?: string) => Promise<import('@profer/shared').UnstagedChangesResult>
  /** 获取单个文件的 diff */
  getFileDiff: (input: import('@profer/shared').GetFileDiffInput) => Promise<string>
  /** 获取未追踪文件内容 */
  getUntrackedContent: (input: import('@profer/shared').GetFileDiffInput) => Promise<string>
  /** 还原文件变更 */
  revertFile: (input: import('@profer/shared').RevertFileInput) => Promise<void>
  /** 使 git diff 缓存失效（Agent 写文件/git 突变后调用，传 changedPath 定向失效，不传全量失效） */
  invalidateGitDiffCache: (changedPath?: string) => Promise<void>
  /** 获取文件新旧版本内容 */
  getDiffContents: (input: import('@profer/shared').GetFileDiffInput) => Promise<{ oldContent: string; newContent: string } | null>
  /** 列出 Git Worktree */
  listWorktrees: (repoPath: string, sessionId: string) => Promise<import('@profer/shared').WorktreeInfo[]>
  /** 获取 Worktree 相对于基准分支的全量变更 */
  getWorktreeChanges: (worktreePath: string, baseBranch: string, sessionId: string) => Promise<import('@profer/shared').UnstagedChangesResult>
  /** 在独立窗口打开当前文件预览 */
  openDetachedPreview: (input: DetachedPreviewWindowInput) => Promise<string | null>
  /** 获取独立预览窗口数据 */
  getDetachedPreviewData: (previewId: string) => Promise<DetachedPreviewWindowData | null>

  // ===== 受管浏览器 DOM guest =====
  connectBrowserGuestHost: () => Promise<import('@profer/shared').BrowserGuestRequest[]>
  bindBrowserGuest: (claim: import('@profer/shared').BrowserGuestClaim) => Promise<void>
  getBrowserGuests: () => Promise<import('@profer/shared').BrowserGuestRequest[]>
  onBrowserGuestsChanged: (callback: (requests: import('@profer/shared').BrowserGuestRequest[]) => void) => () => void
  setBrowserGuestVisibility: (pages: import('@profer/shared').BrowserGuestVisibility[]) => void
  onBrowserGuestFocused: (callback: (page: import('@profer/shared').BrowserGuestFocusEvent) => void) => () => void
  setBrowserShortcutContext: (context: import('@profer/shared').BrowserShortcutContext) => void
  onBrowserShortcut: (callback: (event: import('@profer/shared').BrowserShortcutEvent) => void) => () => void

  // ===== 受管浏览器（主进程 WebContents/CDP，renderer 内嵌 guest） =====
  openAgentBrowser: (sessionId: string) => Promise<import('@profer/shared').BrowserViewState>
  listAgentBrowserTabs: (sessionId: string) => Promise<import('@profer/shared').BrowserTabListResult>
  createAgentBrowserTab: (input: import('@profer/shared').BrowserCreateTabInput) => Promise<import('@profer/shared').BrowserViewState>
  setAgentBrowserManualControl: (input: import('@profer/shared').BrowserManualControlInput) => Promise<import('@profer/shared').BrowserViewState>
  selectAgentBrowserTab: (input: import('@profer/shared').BrowserTabInput) => Promise<import('@profer/shared').BrowserViewState>
  closeAgentBrowserTab: (input: import('@profer/shared').BrowserTabInput) => Promise<import('@profer/shared').BrowserViewState | null>
  getAgentBrowserState: (sessionId: string) => Promise<import('@profer/shared').BrowserViewState | null>
  navigateAgentBrowser: (input: import('@profer/shared').BrowserNavigateInput) => Promise<import('@profer/shared').BrowserViewState>
  goBackAgentBrowser: (sessionId: string, tabId?: string) => Promise<import('@profer/shared').BrowserViewState>
  goForwardAgentBrowser: (sessionId: string, tabId?: string) => Promise<import('@profer/shared').BrowserViewState>
  reloadAgentBrowser: (sessionId: string, tabId?: string) => Promise<import('@profer/shared').BrowserViewState>
  stopBrowserPage: (input: import('@profer/shared').BrowserTabInput) => Promise<import('@profer/shared').BrowserViewState>
  findBrowserPage: (input: import('@profer/shared').BrowserTabInput & import('@profer/shared').BrowserFindInput) => Promise<void>
  clearBrowserFind: (input: import('@profer/shared').BrowserTabInput) => Promise<void>
  respondBrowserDialog: (input: import('@profer/shared').BrowserTabInput & import('@profer/shared').BrowserDialogResponse) => Promise<void>
  translateAgentBrowser: (input: import('@profer/shared').BrowserTabInput) => Promise<import('@profer/shared').BrowserTranslateResult>
  /** 用户面板显式触发：将系统剪贴板文本粘贴到当前聚焦字段。 */
  pasteAgentBrowserClipboard: (input: import('@profer/shared').BrowserTabInput) => Promise<import('@profer/shared').BrowserTranslateResult>
  /** 用户面板显式触发：把当前页面交给系统默认浏览器打开。 */
  openBrowserInSystemBrowser: (input: import('@profer/shared').BrowserTabInput) => Promise<void>
  /** 订阅受管浏览器的下载状态（仅主进程推送，无下载命令）。 */
  onAgentBrowserDownloadStatus: (callback: (event: import('@profer/shared').BrowserDownloadEvent) => void) => () => void
  /**
   * 订阅「用户在浏览器列的文件预览里划词」。
   * 选区本身发生在无 preload 的沙箱 viewer 页，只能由主进程转投过来。
   */
  onAgentBrowserLocalFileSelection: (callback: (event: import('@profer/shared').BrowserLocalFileSelectionEvent) => void) => () => void
  /** 同步切换浏览器原生视图的前台会话所有权。 */
  setAgentBrowserForeground: (sessionId: string | null) => void
  hideAgentBrowser: (sessionId: string) => Promise<void>
  /**
   * 用户侧：把已授权文件在受管浏览器里打开（非 HTML 走内置 viewer 页）。
   *
   * `theme` / `tokens` 由渲染进程算好一起送来：viewer 页跑在无 preload 的沙箱
   * webContents 里，读不到 app 的主题，只能把"实际生效的 token 值"烘进 URL。
   * 不传时主进程用最近一次同步的主题兜底（Agent 打开的预览走这条路）。
   */
  openFileInBrowser: (input: {
    sessionId: string
    filePath: string
    theme?: 'light' | 'dark'
    tokens?: import('@profer/shared').OfvThemeTokens
    access?: import('@profer/shared').FileAccessOptions
  }) => Promise<import('@profer/shared').BrowserViewState>
  closeAgentBrowser: (sessionId: string) => Promise<void>
  /**
   * 把当前主题同步给已打开的本地预览，并让主进程记住它（供之后新建的预览使用）。
   *
   * 为什么是重载：viewer 页的 theme 只能在打开时烘进 URL，那一页没有修改主题的接口。
   * 返回被重载的预览个数；普通网页不受影响。
   */
  refreshBrowserPreviewTheme: (input: {
    theme: 'light' | 'dark'
    tokens?: import('@profer/shared').OfvThemeTokens
  }) => Promise<number>
  setAgentBrowserZoom: (input: import('@profer/shared').BrowserTabInput & { zoomFactor: number }) => Promise<import('@profer/shared').BrowserViewState>
  onAgentBrowserStateChanged: (callback: (state: import('@profer/shared').BrowserViewState) => void) => () => void

  // ===== 新标签页起始页 =====
  getBrowserStartPage: () => Promise<import('@profer/shared').BrowserStartPageState>
  addBrowserBookmark: (input: import('@profer/shared').BrowserAddBookmarkInput) => Promise<import('@profer/shared').BrowserStartPageState>
  removeBrowserBookmark: (id: string) => Promise<import('@profer/shared').BrowserStartPageState>
  updateBrowserHomeUrl: (url: string) => Promise<import('@profer/shared').BrowserStartPageState>
  clearBrowserHistory: () => Promise<import('@profer/shared').BrowserStartPageState>

  // ===== 通用工具 =====

  /** 在系统默认浏览器中打开外部链接 */
  openExternal: (url: string) => Promise<void>

  // ===== 窗口控制（Windows 自定义标题栏）=====

  /** 最小化窗口 */
  windowMinimize: () => Promise<void>
  /** 最大化/还原窗口 */
  windowMaximize: () => Promise<void>
  /** 关闭窗口 */
  windowClose: () => Promise<void>
  /** macOS 27+ 自绘标题栏原生拖动回归的兜底开关 */
  needsJsWindowDrag: boolean
  /** 开始自绘标题栏拖动（主进程按光标位移移动窗口） */
  windowDragStart: () => void
  /** 结束自绘标题栏拖动 */
  windowDragEnd: () => void
  /** 窗口是否处于最大化状态 */
  windowIsMaximized: () => Promise<boolean>
  /** macOS 窗口是否处于原生全屏状态 */
  windowIsFullScreen: () => Promise<boolean>
  /** 订阅窗口最大化/还原事件 */
  onWindowResize: (callback: () => void) => () => void
  /** 订阅 macOS 原生全屏状态变化 */
  onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => () => void
  /** 订阅窗口最大化/还原状态变化 */
  onWindowMaximizeChanged: (callback: (isMaximized: boolean) => void) => () => void
  /** 读取当前主应用窗口的引导信息（窗口 ID、是否主窗口、初始 Tab） */
  reportWindowSessions: (sessions: import('@profer/shared').AppWindowSession[]) => Promise<void>
  focusSessionWindow: (session: AppWindowSession, intentId: string, focusOther: boolean) => Promise<WindowNavigationResult>
  onWindowSessionNavigation: (callback: (request: WindowSessionNavigation) => boolean) => () => void
  moveSessionToThisWindow: (session: AppWindowSession) => Promise<WindowMoveResult>
  onPrepareWindowSessionMove: (callback: (request: PrepareWindowSessionMove) => PrepareWindowSessionMoveResult | Promise<PrepareWindowSessionMoveResult>) => () => void
  onAcceptWindowSessionMove: (callback: (request: AcceptWindowSessionMove) => WindowMoveResult | Promise<WindowMoveResult>) => () => void
  reportWindowPhase: (phase: 'app-ready' | 'target-meta-ready' | 'target-interactive') => Promise<void>
  ackWindowTabHandoff: (handoffId: string) => Promise<void>
  confirmWindowBootstrap: (handoffId?: string) => Promise<void>
  onWindowTabHandoff: (callback: (event: import('@profer/shared').WindowTabHandoffEvent) => void) => () => void
  onAppWindowsChanged: (callback: (windows: import('@profer/shared').AppWindowSummary[]) => void) => () => void
  getWindowBootstrap: () => Promise<import('@profer/shared').MainWindowBootstrap>
  /** 把当前窗口的会话 Tab 移动到一个新主窗口 */
  openTabInNewWindow: (tab: import('@profer/shared').MainWindowTabPayload) => Promise<import('@profer/shared').OpenTabInNewWindowResult>
  /** 独立会话窗口把当前会话移回主窗口 */
  returnTabToMain: (tab: import('@profer/shared').MainWindowTabPayload) => Promise<import('@profer/shared').OpenTabInNewWindowResult>
  /** 主窗口接收独立窗口回归的 Tab */
  onReattachTab: (callback: (tab: import('@profer/shared').MainWindowTabPayload) => void) => () => void

  // ===== 渠道管理相关 =====

  /** 获取所有渠道列表（apiKey 保持加密态） */
  listChannels: (options?: { localOnly?: boolean }) => Promise<Channel[]>
  /** 获取官方模型最近可用性 */
  getOfficialModelHealth: () => Promise<import('@profer/shared').OfficialChannelHealth[]>

  /** 创建渠道（apiKey 为明文，主进程加密） */
  createChannel: (input: ChannelCreateInput) => Promise<Channel>

  /** 更新渠道 */
  updateChannel: (id: string, input: ChannelUpdateInput) => Promise<Channel>

  /** 删除渠道 */
  deleteChannel: (id: string) => Promise<void>

  /** 解密获取明文 API Key（仅在用户查看时调用） */
  decryptApiKey: (channelId: string) => Promise<string>

  /** 测试渠道连接 */
  testChannel: (channelId: string) => Promise<ChannelTestResult>

  /** 直接测试连接（无需已保存渠道，传入明文凭证） */
  testChannelDirect: (input: FetchModelsInput) => Promise<ChannelTestResult>

  /** 从供应商拉取可用模型列表（直接传入凭证，无需已保存渠道） */
  fetchModels: (input: FetchModelsInput) => Promise<FetchModelsResult>

  /** 取消本窗口发起的渠道测试/发现请求。 */
  cancelChannelRequest: (requestId: string) => Promise<void>

  /** 查询渠道订阅 Plan 额度 */
  getChannelPlanQuota: (channelId: string) => Promise<ChannelPlanQuotaResult>

  /** 从服务端同步渠道到本地 */
  syncChannelsFromServer: (serverBaseUrl: string, accessToken: string) => Promise<void>

  /** 检查是否处于商业模式 */
  getCommercialMode: () => Promise<boolean>

  /** 获取账号能力（商业模式+自配权限+订阅等级）。force=true 时先拉服务端刷新再读，用于权限变更即时生效 */
  getAccountCapabilities: (force?: boolean) => Promise<{ commercialMode: boolean; canSelfConfig: boolean; membershipTier: string }>

  /** 获取构建目标 */
  getBuildTarget: () => Promise<'oss' | 'commercial'>
  /** xAI 订阅授权成功后创建或更新渠道。 */
  loginXaiOAuth: (input: import('@profer/shared').XaiOAuthLoginInput, scope?: CoreResourceScope) => Promise<Channel>
  /** 取消 xAI 订阅授权。 */
  cancelXaiOAuthLogin: () => Promise<void>
  /** 获取 Pi 内置 xAI 模型目录。 */
  listXaiModels: () => Promise<import('@profer/shared').ChannelModel[]>
  /** ChatGPT Codex 登录成功后才创建或更新渠道，不回传明文凭据。 */
  loginCodexOAuth: (input: import('@profer/shared').CodexOAuthLoginInput, scope?: CoreResourceScope) => Promise<Channel>
  /** 取消当前进行中的 ChatGPT Codex OAuth 登录。 */
  cancelCodexOAuthLogin: () => Promise<void>
  /** 获取 Pi 当前内置的 ChatGPT Codex 模型目录。 */
  listCodexModels: () => Promise<import('@profer/shared').ChannelModel[]>

  // ===== 对话管理相关 =====

  /** 获取对话列表；传 sessionId 时仅返回该 Agent 的侧聊 */
  listConversations: (includeArchived?: boolean, sideChatSessionId?: string) => Promise<ConversationMeta[]>

  /** 创建独立侧聊 */
  createSideChat: (sessionId: string) => Promise<ConversationMeta>

  /** 创建对话 */
  createConversation: (title?: string, modelId?: string, channelId?: string) => Promise<ConversationMeta>

  /** 获取对话消息 */
  getConversationMessages: (id: string) => Promise<ChatMessage[]>

  /** 获取对话最近 N 条消息（分页加载） */
  getRecentMessages: (id: string, limit: number) => Promise<RecentMessagesResult>

  /** 更新对话标题 */
  updateConversationTitle: (id: string, title: string) => Promise<ConversationMeta>

  /** 自动命名窗口：流结束后按前几轮有效用户消息生成/精修标题（未改名时返回 null） */
  autoTitleConversation: (input: { conversationId: string; channelId: string; modelId: string }) => Promise<ConversationMeta | null>

  /** 手动重新生成对话标题（绕过定稿锁定） */
  regenerateConversationTitle: (id: string, channelId?: string, modelId?: string) => Promise<ConversationMeta | null>

  /** 更新对话使用的模型/渠道 */
  updateConversationModel: (id: string, modelId?: string, channelId?: string) => Promise<ConversationMeta>

  /** 删除对话 */
  deleteConversation: (id: string) => Promise<void>

  /** 切换对话置顶状态 */
  togglePinConversation: (id: string) => Promise<ConversationMeta>

  /** 切换对话归档状态 */
  toggleArchiveConversation: (id: string) => Promise<ConversationMeta>

  /** 搜索对话消息内容 */
  searchConversationMessages: (query: string) => Promise<MessageSearchResult[]>

  // ===== 教程 =====

  /** 获取教程内容 */
  getTutorialContent: () => Promise<string | null>

  /** 创建欢迎对话（含教程附件） */
  createWelcomeConversation: () => Promise<ConversationMeta | null>

  /** 获取“自建 FRP 服务器”教程内容 */
  getFrpGuideContent: () => Promise<string | null>

  // ===== 消息发送 =====

  /** 发送消息（触发 AI 流式响应） */
  sendMessage: (input: ChatSendInput, scope?: CoreResourceScope) => Promise<void>
  /** 提交带持久受理回执的 Chat 请求。 */
  submitChatRequest: (input: ChatSendInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').CoreChatAdmissionV1>
  /** 显式查询原 Chat run 状态，不触发重发。 */
  getChatRequestStatus: (input: import('@profer/shared').CoreChatRequestStatusInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').CoreChatRequestStatusV1>

  /** 中止生成 */
  stopGeneration: (conversationId: string, runId?: string, scope?: CoreResourceScope) => Promise<void | { stopped: boolean }>

  /** 删除指定消息 */
  deleteMessage: (conversationId: string, messageId: string) => Promise<ChatMessage[]>

  /**
   * @deprecated 已被分支模型取代。保留仅供旧调用方使用。
   * 从指定消息开始截断（包含该消息）
   */
  truncateMessagesFrom: (
    conversationId: string,
    messageId: string,
    preserveFirstMessageAttachments?: boolean,
  ) => Promise<ChatMessage[]>

  /** 获取当前对话的"激活分支"线性消息流（root→leaf） */
  getBranch: (conversationId: string) => Promise<ChatMessage[]>

  /** 设置对话的激活分支消息 ID 序列，返回设置后的分支线性消息流 */
  setActivePath: (conversationId: string, path: string[]) => Promise<ChatMessage[]>

  /** 获取对话全量分支树快照 */
  getBranchTree: (conversationId: string) => Promise<BranchTreeSnapshot>

  /** 在指定 anchor 的兄弟位置 fork 一条新 user message */
  forkBranchAt: (
    conversationId: string,
    anchorId: string,
    payload: {
      role: 'user'
      content: string
      attachments?: ChatMessage['attachments']
    },
  ) => Promise<ChatMessage>

  /** 按 ID 取单条消息的完整 content（BranchTreeView hover 用） */
  getMessageContent: (conversationId: string, messageId: string) => Promise<string | null>

  /** 更新上下文分隔线 */
  updateContextDividers: (conversationId: string, dividers: string[]) => Promise<ConversationMeta>

  /** 生成对话标题 */
  generateTitle: (input: GenerateTitleInput) => Promise<string | null>

  // ===== 附件管理相关 =====

  /** 保存附件到本地 */
  saveAttachment: (input: AttachmentSaveInput, scope?: CoreResourceScope) => Promise<AttachmentSaveResult>

  /** 读取附件（返回 base64 字符串） */
  readAttachment: (localPath: string) => Promise<string>

  /** 复制图片到系统剪贴板（主进程 clipboard.writeImage，返回是否成功） */
  copyImage: (localPath: string) => Promise<boolean>

  /** 另存图片到用户选择的位置（原生 Save As 对话框） */
  saveImageAs: (localPath: string, defaultFilename: string) => Promise<boolean>

  /** 保存应用内置资源文件到用户选择的位置（原生 Save As 对话框） */
  saveResourceFileAs: (resourceRelativePath: string, defaultFilename: string) => Promise<boolean>

  /** 删除附件 */
  deleteAttachment: (localPath: string) => Promise<void>

  /** 打开文件选择对话框 */
  openFileDialog: () => Promise<FileDialogResult>

  /** 提取附件文档的文本内容 */
  extractAttachmentText: (localPath: string) => Promise<string>

  // ===== 用户档案相关 =====

  /** 获取用户档案 */
  getUserProfile: () => Promise<UserProfile>

  /** 更新用户档案 */
  updateUserProfile: (updates: Partial<UserProfile>) => Promise<UserProfile>

  /** 档案访问密码状态（owner 可管理；配对连接只报告是否支持） */
  getProfileAccessState: () => Promise<import('../types').ProfileAccessSupport>

  /** 设置/清除档案访问密码（仅 owner 连接） */
  setProfileAccessPassword: (password: string | null) => Promise<import('../types').ProfileAccessState>

  /** 用访问密码解锁配对连接的用户档案 */
  unlockUserProfile: (password: string) => Promise<UserProfile>

  // ===== 应用设置相关 =====

  // ===== 皮肤管理 =====
  getSkins: () => Promise<import('../types').SkinInfo[]>
  getSkinCss: (id: string) => Promise<string | null>
  getSkinPreview: (id: string) => Promise<string | null>
  selectSkinZip: () => Promise<string | null>
  selectSkinFolder: () => Promise<string | null>
  installSkinZip: (path: string, replace?: boolean) => Promise<import('../types').SkinManagerResult>
  installSkinFolder: (path: string, replace?: boolean) => Promise<import('../types').SkinManagerResult>
  deleteUserSkin: (id: string) => Promise<import('../types').SkinManagerResult>
  openUserSkinsFolder: () => Promise<void>
  openSkinTemplateFolder: () => Promise<void>
  refreshSkins: () => Promise<import('../types').SkinInfo[]>

  // ===== 第三方插件管理 =====
  setPluginCredential: (pluginId: string, id: string, secret: string | null) => Promise<void>
  authorizePlugin: (pluginId: string) => Promise<boolean>
  revokePluginPermissions: (pluginId: string) => Promise<void>
  activatePluginPage: (pluginId: string, pageId: string, reference?: ProferPluginTaskReference, placement?: ProferPluginPagePlacement) => Promise<void>
  getPluginRouting: (key: string) => Promise<ProferPluginRoutingState>
  setPluginRouting: (key: string, pluginId: string | null) => Promise<void>
  onPluginRoutingChanged: (callback: (event: { key: string; state: ProferPluginRoutingState }) => void) => () => void
  listPlugins: () => Promise<ProferInstalledPlugin[]>
  selectPluginPackage: (kind: 'zip' | 'folder') => Promise<string | null>
  installPlugin: (sourcePath: string, replace?: boolean) => Promise<ProferPluginOperationResult>
  setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<ProferPluginOperationResult>
  removePlugin: (pluginId: string) => Promise<ProferPluginOperationResult>
  openPluginsFolder: () => Promise<void>
  setPluginViewLayout: (layout: ProferPluginViewLayout) => Promise<void>
  getPluginPageIcon: (pluginId: string, pageId: string) => Promise<{ mime: string; dataBase64: string } | null>
  setPluginPagePlacement: (pluginId: string, pageId: string, preference: ProferPluginPagePlacementPreference | null) => Promise<ProferPluginOperationResult>
  hidePluginView: (pluginId: string, pageId: string, instance?: ProferPluginViewInstance) => Promise<void>
  closePluginView: (pluginId: string, pageId: string, instance?: ProferPluginViewInstance) => Promise<void>
  onPluginsChanged: (callback: () => void) => () => void

  /** 通知主进程 renderer 已完成首屏初始化 */
  notifyRendererReady: () => void

  /** 当前连接所属 Core 的设备共享状态；本机直跑返回 localDesktop。 */
  getCoreConnectionState: () => Promise<import('../types').CoreConnectionState>
  setCoreSharing: (enabled: boolean) => Promise<import('../types').CoreConnectionState>
  createCoreInvitation: (ttlSeconds?: number, bindingTtlSeconds?: number) => Promise<import('../types').CoreInvitationResult>
  revokeCoreBinding: (bindingId: string) => Promise<import('../types').CoreConnectionState>
  pairCoreInvitation: (invitation: string, tunnelUrl?: string) => Promise<import('../types').CoreTargetsSnapshot>
  pairAndSelectCoreInvitation: (invitation: string, tunnelUrl?: string) => Promise<import('../types').CoreTargetsSnapshot>

  /** 获取当前 Core 目标目录（不包含 Token）。 */
  listCoreTargets: () => Promise<import('../types').CoreTargetsSnapshot>
  getCoreCatalogCache: () => Promise<import('../types').CoreCatalogCacheSnapshot | null>
  listCoreChannels: () => Promise<Array<Omit<import('@profer/shared').Channel, 'apiKey' | 'createdAt' | 'updatedAt'>>>
  createCoreChannel: (input: import('@profer/shared').ChannelCreateInput) => Promise<Omit<import('@profer/shared').Channel, 'apiKey' | 'createdAt' | 'updatedAt'>>
  updateCoreChannel: (id: string, input: import('@profer/shared').ChannelUpdateInput) => Promise<Omit<import('@profer/shared').Channel, 'apiKey' | 'createdAt' | 'updatedAt'>>
  deleteCoreChannel: (id: string) => Promise<void>
  fetchCoreChannelModels: (input: import('@profer/shared').FetchModelsInput) => Promise<import('@profer/shared').FetchModelsResult>
  testCoreChannel: (input: import('@profer/shared').FetchModelsInput) => Promise<import('@profer/shared').ChannelTestResult>
  /** 验证远程 Core 身份与协议能力。 */
  testCoreTarget: (input: import('../types').CoreTargetInput) => Promise<{ version: string; coreId: string; capabilities: string[]; platform?: string; osId?: string }>
  /** 保存远程 Core，Token 仅在主进程加密持久化。 */
  addCoreTarget: (input: import('../types').CoreTargetInput) => Promise<import('../types').CoreTargetSummary>
  updateCoreTarget: (id: string, input: {name: string}) => Promise<import('../types').CoreTargetsSnapshot>
  saveCoreEndpoint: (id: string, input: import('../types').CoreEndpointInput) => Promise<import('../types').CoreTargetsSnapshot>
  selectCoreEndpoint: (id: string, endpointId: string) => Promise<import('../types').CoreTargetsSnapshot>
  /** 只探活指定线路并返回延迟，不切换内核或线路。 */
  testCoreEndpoint: (id: string, endpointId: string) => Promise<import('../types').CoreEndpointTestResult>
  removeCoreEndpoint: (id: string, endpointId: string) => Promise<import('../types').CoreTargetsSnapshot>
  /** 切换当前 Core 目标。 */
  selectCoreTarget: (id: string) => Promise<import('../types').CoreTargetsSnapshot>
  /** 环境：用户可见的执行目标（本地/配对/SSH），不含传输细节。 */
  listEnvironments: () => Promise<{ environments: import('@profer/shared').ProferEnvironment[]; currentId?: string }>
  createEnvironment: (input: import('@profer/shared').EnvironmentCreateInput) => Promise<import('@profer/shared').ProferEnvironment>
  updateEnvironment: (input: import('@profer/shared').EnvironmentUpdateInput) => Promise<import('@profer/shared').ProferEnvironment>
  deleteEnvironment: (id: string) => Promise<{ environments: import('@profer/shared').ProferEnvironment[]; currentId?: string }>
  openEnvironment: (id: string) => Promise<{ environment: import('@profer/shared').ProferEnvironment; targetId: string }>
  /** 移除远程 Core 目标。 */
  removeCoreTarget: (id: string) => Promise<import('../types').CoreTargetsSnapshot>
  /** 订阅当前 Core 目标/连接状态变化。 */
  onCoreChatSnapshot: (callback: (snapshot: import('../types').CoreChatSnapshot) => void) => () => void
  onCoreTargetChanged: (callback: (snapshot: import('../types').CoreTargetsSnapshot) => void) => () => void


  getSettings: () => Promise<AppSettings>

  /** 更新应用设置 */
  updateSettings: (updates: Partial<AppSettings>) => Promise<AppSettings>

  /** 同步更新应用设置（用于 beforeunload 场景） */
  updateSettingsSync: (updates: Partial<AppSettings>) => boolean

  /** 订阅开发者模式设置变化（返回清理函数） */
  onDeveloperSettingsChanged: (callback: (settings: DeveloperSettingsSnapshot) => void) => () => void

  /** 读取桌面操作（computer use）的驱动与系统授权状态 */
  getComputerStatus: () => Promise<import('../types').ComputerStatus>
  /** 打开辅助功能或屏幕录制的系统设置面板 */
  openComputerPermissionSettings: (kind: import('../types').ComputerPermissionKind) => Promise<void>
  /** 选择 Cua Driver.app 或驱动可执行文件 */
  selectComputerDriver: () => Promise<import('../types').ComputerDriverSelectionResult>
  /** 恢复自动查找驱动 */
  resetComputerDriver: () => Promise<import('../types').ComputerStatus>
  /** 重置电脑操控配置：关闭总开关、清除自定义驱动路径并停止运行时 */
  resetComputerSetup: () => Promise<import('../types').ComputerSetupResetResult>
  /** 断开驱动运行时；返回是否真的断开了一个连接，下次调用会重新启动 */
  disconnectComputer: () => Promise<boolean>
  /** 真实拉起驱动读一次应用列表，验证链路 */
  testComputer: () => Promise<import('../types').ComputerTestResult>

  /** 获取移动模式（试验版）状态与连接信息 */
  getRemotePairingQr: () => Promise<{ dataUrl: string; expiresAt: number }>
  getRemotePairingAudit: () => Promise<import('../main/lib/remote-pairing').PairingAudit[]>
  getRemoteBindings: () => Promise<Array<{ id: string; name: string; createdAt: number }>>
  revokeRemoteBinding: (id: string) => Promise<void>
  remoteFrp: (action: 'status' | 'save' | 'check' | 'install' | 'rollback' | 'start' | 'stop' | 'export' | 'test' | 'rotate-tls' | 'generate' | 'regenerate' | 'deployment-instructions' | 'deployment-instructions-text', input?: import('../main/lib/remote-frp-core').FrpConfig | string) => Promise<import('../main/lib/remote-frp-service').FrpStatus | string | null>
  getPocketModeStatus: () => Promise<PocketModeStatus>
  /** 启用或关闭移动模式（试验版） */
  setPocketModeEnabled: (enabled: boolean) => Promise<PocketModeStatus>
  /** 设置移动模式服务端口（保存并热应用，服务运行中自动重启） */
  setPocketModePort: (port: number) => Promise<PocketModeStatus>
  /** 保存手动公网连接地址（传 null 清除）；服务运行中会重启以重建 TLS 与二维码 */
  setPocketPublicEndpoint: (input: { host: string; port: number } | null) => Promise<PocketModeStatus>
  /** 获取安卓版 APK 扫码下载信息（官网地址/二维码/文件名） */
  getProferApkQr: () => Promise<{ url: string; dataUrl: string; fileName: string }>

  /** 获取系统主题（是否深色模式） */
  getSystemTheme: () => Promise<boolean>

  /** 订阅系统主题变化事件（返回清理函数） */
  onSystemThemeChanged: (callback: (isDark: boolean) => void) => () => void

  /** 获取开机自启动状态 */
  getAutoLaunch: () => Promise<boolean>

  // ===== 自定义通知音效 =====

  /** 添加自定义通知音效（sourcePath → 主进程复制 + 持久化） */
  addCustomNotificationSound: (sourcePath: string, label: string) => Promise<CustomNotificationSound>
  /** 删除自定义通知音效 */
  removeCustomNotificationSound: (id: string) => Promise<CustomNotificationSound[]>
  /** 获取自定义音效的文件 URL（用于 HTMLAudioElement 播放） */
  getCustomSoundUrl: (fileName: string) => Promise<string>

  // ===== 桌面通知（通过主进程弹出原生 Notification） =====

  /** 通过主进程弹出桌面通知（Windows 点击可靠） */
  showDesktopNotification: (title: string, body: string) => Promise<void>
  /** 注册桌面通知点击回调（返回清理函数） */
  onDesktopNotificationClicked: (callback: () => void) => () => void

  /** 设置开机自启动 */
  setAutoLaunch: (enabled: boolean) => Promise<void>

  /** 订阅用户手动切换主题事件（跨窗口同步，返回清理函数） */
  onThemeSettingsChanged: (callback: (payload: { themeMode: string; themeStyle: string; interfaceVariant?: string }) => void) => () => void

  /** 订阅皮肤安装/删除/刷新事件（多窗口同步刷新，返回清理函数） */
  onSkinsChanged: (callback: (payload: { deletedId: string | null }) => void) => () => void

  // ===== Scratch Pad =====

  /** 从磁盘加载 scratch-pad.md */
  loadScratchPad: () => Promise<string>

  /** 异步保存内容到 scratch-pad.md */
  saveScratchPad: (content: string) => Promise<boolean>

  /** 同步保存内容到 scratch-pad.md（beforeunload 场景） */
  saveScratchPadSync: (content: string) => boolean

  /** 导出 ScratchPad 内容为 Markdown 文件到指定目录 */
  exportScratchPad: (markdown: string, dirPath: string, filename: string) => Promise<string>

  /** 打开原生保存对话框，返回用户选择的路径 */
  chooseExportPath: (defaultName: string) => Promise<string | null>

  // ===== 应用图标切换 =====

  /** 设置应用图标变体（传入 variant ID，如 'blue'、'cyberpunk'，'default' 恢复默认） */
  setAppIcon: (variantId: string) => Promise<boolean>

  /** 设置 Dock/Launcher 角标数量（0 表示清除） */
  setDockBadgeCount: (count: number) => Promise<boolean>

  // ===== 环境检测相关 =====

  /** 执行环境检测 */
  checkEnvironment: () => Promise<EnvironmentCheckResult>

  // ===== 第三方安装包（Git / Node.js）相关 =====

  /** 获取安装包清单（远程，失败回退内置） */
  fetchInstallerManifest: () => Promise<InstallerManifest>

  /** 开始下载指定安装包，resolve 时文件已落地并通过 sha256 校验 */
  downloadInstaller: (req: InstallerDownloadRequest) => Promise<InstallerDownloadResult>

  /** 取消指定 key 的进行中下载 */
  cancelInstallerDownload: (key: string) => Promise<boolean>

  /** 拉起已下载的安装程序（等效双击） */
  launchInstaller: (filePath: string) => Promise<void>

  /** 订阅下载进度事件，返回取消订阅函数 */
  onInstallerProgress: (
    callback: (payload: InstallerProgressPayload) => void,
  ) => () => void

  // ===== 代理配置相关 =====

  /** 获取代理配置 */
  getProxySettings: () => Promise<ProxyConfig>

  /** 更新代理配置 */
  updateProxySettings: (config: ProxyConfig) => Promise<void>

  /** 检测系统代理 */
  detectSystemProxy: () => Promise<SystemProxyDetectResult>

  // ===== 流式事件订阅（返回清理函数） =====

  /** 订阅内容片段事件 */
  onStreamChunk: (callback: (event: StreamChunkEvent) => void) => () => void

  /** 订阅推理片段事件 */
  onStreamReasoning: (callback: (event: StreamReasoningEvent) => void) => () => void

  /** 订阅流式完成事件 */
  onStreamComplete: (callback: (event: StreamCompleteEvent) => void) => () => void

  /** 订阅流式错误事件 */
  onStreamError: (callback: (event: StreamErrorEvent) => void) => () => void

  /** 订阅流式工具活动事件 */
  onStreamToolActivity: (callback: (event: StreamToolActivityEvent) => void) => () => void

  /** 订阅用户消息已持久化事件（桌面/移动端发送的公告） */
  onStreamUser: (callback: (event: StreamUserEvent) => void) => () => void

  // ===== Agent 会话管理相关 =====

  /** 获取 Agent 会话列表（includeArchived=true 时包含已归档会话） */
  listAgentSessions: (includeArchived?: boolean) => Promise<AgentSessionMeta[]>

  /** 读取会话索引健康状态与可恢复备份；损坏时列表降级为空，UI 据此展示修复入口 */
  getSessionIndexStatus: () => Promise<SessionIndexStatus>

  /** 修复会话索引：从备份恢复或从 jsonl 重建 */
  repairSessionIndex: (input: SessionIndexRepairInput) => Promise<SessionIndexRepairResult>

  /** 获取单个 Agent 会话 meta（归档会话兜底读取；不存在返回 null） */
  getAgentSessionMeta: (id: string) => Promise<AgentSessionMeta | null>

  /** 读取某会话持久化的回合结束输入建议（重启后恢复） */
  getTurnSuggestion: (sessionId: string) => Promise<string | null>
  /** 清除某会话持久化的回合结束输入建议（接受/忽略后） */
  clearTurnSuggestion: (sessionId: string) => Promise<void>

  /** 上报当前选区是否位于可引用区域（决定右键菜单是否出现「引用到输入框」） */
  setQuoteableSelection: (enabled: boolean) => Promise<void>
  /** 用户从右键菜单点了「侧聊当前选区」 */
  onAgentSideChatSelection: (callback: () => void) => () => void
  /** 用户从右键菜单点了「引用到输入框」 */
  onAgentQuoteSelection: (callback: () => void) => () => void

  /** 轻量：对话 + Agent 会话的归档计数（不传输 meta 列表） */
  getArchivedCounts: () => Promise<{ conversations: number; agentSessions: number }>

  /** 创建 Agent 会话 */
  createAgentSession: (title?: string, channelId?: string, workspaceId?: string, modelId?: string, presetId?: string, reuseWorkspaceSession?: boolean) => Promise<AgentSessionMeta>
  /** 交接当前会话：撰写交接文档并新建沿用执行前提的会话；首轮 prompt 由渲染层发出 */
  createAgentHandoffSession: (sessionId: string) => Promise<AgentSessionHandoffResult>

  // ===== Agent 预设（工作区级） =====

  /** 获取指定工作区的全部可用 Agent 预设（内置 + 全局 + 当前工作区） */
  listAgentPresets: (workspaceSlug?: string, includeInactiveGlobal?: boolean) => Promise<AgentPreset[]>
  /** 获取全局元预设和用户全局预设。 */
  listGlobalAgentPresets: () => Promise<AgentPreset[]>
  /** 创建/更新用户全局预设。 */
  createGlobalAgentPreset: (input: AgentPresetCreateInput) => Promise<AgentPreset>
  promoteWorkspacePresetToGlobal: (workspaceSlug: string, presetId: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy?: boolean) => Promise<AgentPreset>
  updateGlobalAgentPreset: (presetId: string, updates: AgentPresetUpdateInput) => Promise<AgentPreset>
  /** 查询全局预设工作区引用并复制到工作区。 */
  getPresetReferenceReport: (reference: PresetReference) => Promise<PresetReferenceReport>
  copyPresetToWorkspace: (reference: PresetReference, workspaceSlug: string, name?: string) => Promise<AgentPreset>
  deleteGlobalAgentPreset: (reference: PresetReference) => Promise<void>
  setDefaultAgentPresetReference: (workspaceSlug: string, reference: PresetReference) => Promise<PresetReference>
  enableGlobalPresetInWorkspace: (workspaceSlug: string, reference: PresetReference) => Promise<void>
  disableGlobalPresetInWorkspace: (workspaceSlug: string, reference: PresetReference) => Promise<void>
  rebindAndDisableGlobalPresetScope: (workspaceSlug: string, source: PresetReference, replacement?: PresetReference) => Promise<PresetScopeRebindResult>
  setWorkspacePresetEnabled: (workspaceSlug: string, presetId: string, enabled: boolean) => Promise<void>
  rebindAgentSessionPresetReference: (sessionId: string, reference: PresetReference, expectedRevision?: number) => Promise<AgentSessionMeta>
  rebindAutomationPresetReference: (automationId: string, reference: PresetReference | null) => Promise<import('@profer/shared').Automation>

  /** 获取指定工作区的默认预设 ID（新建会话使用） */
  getDefaultAgentPreset: (workspaceSlug?: string) => Promise<string>

  /** 更新会话绑定的预设 */
  updateAgentSessionPreset: (sessionId: string, presetId: string, expectedRevision?: number) => Promise<AgentSessionMeta>

  /** 设置指定工作区默认预设 */
  setDefaultAgentPreset: (workspaceSlug: string, presetId: string) => Promise<string>

  /** 在指定工作区新建自定义预设 */
  createAgentPreset: (workspaceSlug: string, input: AgentPresetCreateInput) => Promise<AgentPreset>

  /** 在指定工作区复制预设为新的自定义预设 */
  copyAgentPreset: (workspaceSlug: string, fromId: string, name?: string) => Promise<AgentPreset>

  /** 更新指定工作区的自定义预设 */
  updateAgentPreset: (workspaceSlug: string, presetId: string, updates: AgentPresetUpdateInput) => Promise<AgentPreset>

  /** 删除指定工作区的自定义预设 */
  deleteAgentPreset: (workspaceSlug: string, presetId: string) => Promise<void>

  /** 获取其他工作区的自定义预设列表（按工作区分组，导入用） */
  getOtherWorkspacePresets: (currentSlug: string) => Promise<OtherWorkspacePresetsGroup[]>

  /** 从其他工作区导入预设到当前工作区 */
  importPresetFromWorkspace: (targetSlug: string, sourceSlug: string, presetId: string) => Promise<AgentPreset>

  /** 导出预设为 JSON 文件（弹出保存对话框）；presetIds 省略导出全部；用户取消返回 null */
  exportAgentPresets: (workspaceSlug: string, presetIds?: string[]) => Promise<{ filePath: string; count: number } | null>

  /** 从 JSON 文件导入预设（弹出打开对话框）；用户取消返回 null，格式非法抛错 */
  importAgentPresets: (workspaceSlug: string) => Promise<AgentPresetImportResult | null>

  /** 为项目创建或复用隐藏的 Agent 草稿会话 */
  ensureProjectDraftAgentSession: (workspaceId: string, channelId?: string, modelId?: string) => Promise<AgentSessionMeta>

  /** 上下文圆环的上次读数；没有可靠记录则为 null。 */
  getAgentContextUsageSnapshot: (id: string) => Promise<AgentContextUsageSnapshot | null>

  /** 获取 Agent 会话 SDKMessage（Phase 4 新格式）。传 opts.tail/before 时返回分页结果 */
  getAgentSessionSDKMessages: {
    (id: string): Promise<SDKMessage[]>
    (id: string, opts: { tail?: number; turns?: number; before?: number }): Promise<{ messages: SDKMessage[]; messageIndexes?: number[]; total: number; startIndex: number; endIndex: number; hasMore: boolean; revision?: string; issues?: import('@profer/shared').CoreMessagePage['issues'] }>
  }

  /** Core显示全文；revision为payload修订，不是native mutation CAS。 */
  resolveAgentSessionMessagePayload: (id: string, input: import('@profer/shared').CoreMessagePayloadInput) => Promise<import('@profer/shared').CoreMessagePayload>

  /** 获取会话「消息导航」全量轮次索引（一轮一行，覆盖整个会话；只读） */
  getAgentNavigationIndex: (id: string) => Promise<AgentNavigationIndexPayload>

  /** 更新 Agent 会话标题 */
  updateAgentSessionTitle: (id: string, title: string) => Promise<AgentSessionMeta>

  /** 手动重新生成 Agent 会话标题（绕过定稿锁定） */
  regenerateAgentSessionTitle: (id: string, channelId?: string, modelId?: string) => Promise<AgentSessionMeta | null>

  /** 更新空闲 Agent 会话的渠道与模型 */
  updateAgentSessionModel: (id: string, channelId?: string, modelId?: string) => Promise<AgentSessionMeta>

  /** 删除 Agent 会话 */
  deleteAgentSession: (id: string, scope?: CoreResourceScope) => Promise<{ requestId: string; sessionIds: string[] } | void>

  /** 某条回复是否有可用的 Pi 分叉节点（列表投影不下发 piEntryBindings） */
  hasAgentSessionPiForkEntry: (id: string, messageId: string) => Promise<boolean>

  /** 迁移 Chat 对话记录到 Agent 会话 */
  migrateChatToAgent: (conversationId: string, agentSessionId: string) => Promise<void>

  /** 切换 Agent 会话置顶状态 */
  togglePinAgentSession: (id: string) => Promise<AgentSessionMeta>

  /** 清除 Agent 会话完成状态（兼容清除旧版 manualWorking） */
  clearAgentCompletionState: (id: string) => Promise<AgentSessionMeta>

  /** 标记 Agent 会话为「未读」（持久化 completedButUnconfirmed，侧边栏「标记未读」入口） */
  setAgentCompletionState: (id: string) => Promise<AgentSessionMeta>

  /** 更新 Agent 会话中断说明状态（state 非 null 置位：点击中断记录行；null 清除：消费/移除中断 chip 时调用） */
  updateAgentInterruptionState: (input: UpdateAgentInterruptStateInput) => Promise<AgentSessionMeta>

  /** 切换 Agent 会话归档状态 */
  toggleArchiveAgentSession: (id: string) => Promise<AgentSessionMeta>

  /** 搜索 Agent 会话消息内容 */
  searchAgentSessionMessages: (query: string) => Promise<AgentMessageSearchResult[]>

  /** 搜索当前工作区可引用的 Agent 会话 */
  searchAgentSessionReferences: (input: AgentSessionReferenceSearchInput) => Promise<AgentSessionReferenceSearchResult[]>

  /** 迁移 Agent 会话到另一个工作区 */
  moveAgentSessionToWorkspace: (input: MoveSessionToWorkspaceInput) => Promise<AgentSessionMeta>
  listSessionProcesses: (input: ListSessionProcessesInput) => Promise<SessionProcessInfo[]>
  getSessionProcessCount: (sessionId: string) => Promise<number>
  killProcess: (input: KillProcessInput) => Promise<{ ok: boolean; message: string }>
  /** Pi 运行进程登记或状态变化（用于即时刷新服务栏） */
  onRuntimeProcessesChanged: (callback: (data: { sessionId: string }) => void) => () => void

  /** 分叉 Agent 会话 */
  forkAgentSession: (input: ForkSessionInput) => Promise<AgentSessionMeta>

  rewindSession: (input: RewindSessionInput) => Promise<RewindSessionResult>
  prepareRewind: (input: import('@profer/shared').PrepareRewindPlanInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').PrepareRewindPlanResult>
  refineRewind: (input: import('@profer/shared').RefineRewindPlanInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').PrepareRewindPlanResult>
  executeRewind: (input: import('@profer/shared').ExecuteRewindPlanInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').RewindResult>
  undoRewind: (input: import('@profer/shared').UndoRewindInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').RewindResult>
  listRewindRecoveries: (sessionId: string, scope: CoreResourceScope) => Promise<import('@profer/shared').CoreRewindRecoverySummary[]>
  submitAfterRewind: (input: import('@profer/shared').SubmitAfterRewindInput, scope?: CoreResourceScope) => Promise<import('@profer/shared').SubmitAfterRewindResult>

  /** 扫描所有会话的孤儿记录和文件系统不一致 */
  findOrphanSessions: () => Promise<SessionHealth[]>

  /** 生成 Agent 会话标题 */
  generateAgentTitle: (input: AgentGenerateTitleInput) => Promise<string | null>

  /** 发送 Agent 消息 */
  sendAgentMessage: (input: AgentSendInput) => Promise<void>

  /** 中止 Agent 执行；already_finished 表示主进程已无该会话运行（用于清理渲染层残留状态） */
  stopAgent: (sessionId: string, runId?: string, scope?: CoreResourceScope) => Promise<'stopped' | 'already_finished'>
  startGoal: (sessionId: string, goal: string, contract?: import('@profer/shared').AgentGoalContract) => Promise<import('@profer/shared').AgentGoalState>
  getGoal: (sessionId: string) => Promise<import('@profer/shared').AgentGoalState | null>
  updateGoal: (sessionId: string, patch: { goal?: string; contract?: import('@profer/shared').AgentGoalContract; limits?: import('@profer/shared').AgentGoalLimitsPatch }) => Promise<import('@profer/shared').AgentGoalState>
  getGoalHistory: (sessionId: string) => Promise<import('@profer/shared').AgentGoalState[]>
  listGoals: () => Promise<import('@profer/shared').AgentGoalState[]>
  /** 跨会话 Goal 总览（活跃 + 最近归档，带会话标题） */
  getGoalOverview: () => Promise<import('@profer/shared').AgentGoalOverview>
  /** 模型主动提议建立 Goal：列出待确认提议 / 批准或忽略 */
  listGoalProposals: () => Promise<import('@profer/shared').GoalProposal[]>
  respondGoalProposal: (proposalId: string, accepted: boolean) => Promise<boolean>
  pauseGoal: (sessionId: string) => Promise<import('@profer/shared').AgentGoalState>
  resumeGoal: (sessionId: string) => Promise<import('@profer/shared').AgentGoalState>
  stopGoal: (sessionId: string) => Promise<import('@profer/shared').AgentGoalState>
  clearGoal: (sessionId: string) => Promise<void>
  onGoalEvent: (callback: (event: import('@profer/shared').AgentGoalEvent) => void) => () => void

  // ===== Agent 队列消息 =====

  /** 流式追加发送 Agent 消息（Agent 运行中） */
  queueAgentMessage: (input: AgentQueueMessageInput) => Promise<string>

  // ===== Agent 后台任务管理 =====

  listBackgroundCommands: (sessionId: string) => Promise<import('@profer/shared').BackgroundCommandSnapshot[]>
  onBackgroundCommandsChanged: (callback: (sessionId: string) => void) => () => void
  /** 获取任务输出 */
  getTaskOutput: (input: GetTaskOutputInput) => Promise<GetTaskOutputResult>
  /** 获取 Claude/Pi runtime 能力快照 */
  getAgentRuntimeCapabilities: (runtime: import('@profer/shared').AgentRuntime) => Promise<import('@profer/shared').AgentRuntimeCapabilities>

  /** 停止任务 */
  stopTask: (input: StopTaskInput) => Promise<void>

  // ===== Agent 工作区管理相关 =====

  /** 获取 Agent 工作区列表 */
  listAgentWorkspaces: () => Promise<AgentWorkspace[]>

  /** 创建 Agent 工作区 */
  createAgentWorkspace: (name: string) => Promise<AgentWorkspace>

  /** 更新 Agent 工作区（改名 / 收纳切换） */
  getGlobalExecutionPreferences: () => Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot>
  updateGlobalExecutionPreferences: (preferences: import('@profer/shared').ExecutionPreferences, expectedUpdatedAt: number) => Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot>
  updateAgentWorkspace: (id: string, updates: import('@profer/shared').AgentWorkspaceUpdate) => Promise<AgentWorkspace>

  /** 删除 Agent 工作区 */
  deleteAgentWorkspace: (id: string) => Promise<void>

  /** 选择项目文件夹（系统目录选择器）；取消返回 null */
  selectProjectFolder: () => Promise<string | null>

  /** 创建项目工作区（绑定已有文件夹 + 生成骨架） */
  createProjectWorkspace: (input: ProjectWorkspaceTarget) => Promise<ProjectWorkspaceOpenResult>

  /** 打开已有项目工作区（补齐骨架，不覆盖既有文件） */
  openProjectWorkspace: (input: ProjectWorkspaceTarget) => Promise<ProjectWorkspaceOpenResult>

  /** 移除项目工作区（只删索引，不碰项目文件） */
  removeProjectWorkspace: (id: string) => Promise<void>

  /** 重新定位项目工作区（保留 id/slug，只换 rootPath；用于目录被移动/重命名后恢复绑定） */
  relocateProjectWorkspace: (input: { id: string; rootPath: string }) => Promise<ProjectWorkspaceOpenResult>

  /** 重排工作区顺序 */
  reorderAgentWorkspaces: (orderedIds: string[]) => Promise<AgentWorkspace[]>

  /** 订阅工作区列表变更（创建/删除/重命名/重排后由主进程广播），返回取消订阅函数 */
  onAgentWorkspacesChanged: (callback: () => void) => () => void

  // ===== 工作区能力（MCP + Skill） =====

  /** 获取工作区能力摘要 */
  getWorkspaceCapabilities: (workspaceSlug: string) => Promise<WorkspaceCapabilities>

  /** 获取工作区 MCP 配置 */
  getWorkspaceMcpConfig: (workspaceSlug: string) => Promise<WorkspaceMcpConfig>

  listGlobalMcpServers: () => Promise<GlobalMcpDefinition[]>
  saveGlobalMcpServer: (definition: GlobalMcpDefinition, mode: 'create' | 'update') => Promise<void>
  deleteGlobalMcpServer: (name: string) => Promise<void>
  listWorkspaceGlobalMcpServers: (workspaceSlug: string) => Promise<WorkspaceGlobalMcpSummary[]>

  /** 保存工作区 MCP 配置 */
  saveWorkspaceMcpConfig: (workspaceSlug: string, config: WorkspaceMcpConfig) => Promise<void>

  /** 测试 MCP 服务器连接；传 workspaceSlug 时结果会落盘到该工作区配置 */
  testMcpServer: (name: string, entry: import('@profer/shared').McpServerEntry, workspaceSlug?: string) => Promise<{ success: boolean; message: string; reason?: import('@profer/shared').McpProbeFailureReason; tools?: import('@profer/shared').McpToolSummary[] }>

  /** 重启单个 MCP server 的常驻连接（Pi runtime） */
  restartMcpServer: (name: string, workspaceSlug?: string) => Promise<import('@profer/shared').McpServerRestartResult>

  /** 获取当前 MCP 连接快照（不含凭据） */
  getMcpConnectionStatus: () => Promise<import('@profer/shared').McpConnectionSnapshot[]>

  /** 获取工作区 Skill 列表（含活跃和不活跃） */
  getWorkspaceSkills: (workspaceSlug: string) => Promise<SkillMeta[]>

  /** 获取工作区 Skills 目录绝对路径 */
  getWorkspaceSkillsDir: (workspaceSlug: string) => Promise<string>

  /** 创建工作区 Skill */
  createWorkspaceSkill: (workspaceSlug: string, skillSlug: string, name: string, description: string, content: string) => Promise<void>
  /** 将工作区 Skill 提升为用户全局 Skill，并按工作区范围启用。 */
  promoteWorkspaceSkillToGlobal: (workspaceSlug: string, skillSlug: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy?: boolean) => Promise<import('@profer/shared').GlobalSkillManifest>

  /** 删除工作区 Skill */
  deleteWorkspaceSkill: (workspaceSlug: string, skillSlug: string) => Promise<void>

  /** 切换工作区 Skill 启用/禁用 */
  toggleWorkspaceSkill: (workspaceSlug: string, skillSlug: string, enabled: boolean, sourceSkillId?: string) => Promise<void>

  /** 获取其他工作区的 Skill 列表 */
  getOtherWorkspaceSkills: (currentSlug: string) => Promise<OtherWorkspaceSkillsGroup[]>

  /** 获取默认 Skills 的 slug 列表（来自 ~/.profer/default-skills/） */
  getDefaultSkillSlugs: () => Promise<string[]>

  /** 从其他工作区导入 Skill */
  importSkillFromWorkspace: (targetSlug: string, sourceSlug: string, skillSlug: string) => Promise<SkillMeta>

  /** 从源工作区同步更新已导入的 Skill */
  updateSkillFromSource: (targetSlug: string, skillSlug: string) => Promise<SkillMeta>

  /** 读取 SKILL.md 全文内容 */
  readSkillContent: (workspaceSlug: string, skillSlug: string) => Promise<string>

  /** 写入 SKILL.md 全文内容 */
  writeSkillContent: (workspaceSlug: string, skillSlug: string, content: string) => Promise<void>

  /** 读取 Skill 路由卡片（SKILL.json） */
  readSkillCard: (workspaceSlug: string, skillSlug: string) => Promise<import('@profer/shared').WorkspaceSkillCardState>

  /** 合并写入 Skill 路由卡片（null / 空值 = 删除该字段） */
  writeSkillCard: (workspaceSlug: string, skillSlug: string, patch: import('@profer/shared').SkillManifestPatch) => Promise<import('@profer/shared').WorkspaceSkillCardState>
  resolveSkillCardReminder: (target: import('@profer/shared').SkillCardReminderTarget, decision: import('@profer/shared').SkillCardReminderDecision) => Promise<void>

  /** 列出 Skill 目录下的子文件树（不含 SKILL.md） */
  listSkillFiles: (workspaceSlug: string, skillSlug: string) => Promise<import('@profer/shared').SkillFileNode[]>

  /** 读取 Skill 目录下的子文件内容 */
  readSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string) => Promise<import('@profer/shared').SkillFileContent>

  /** 写入 Skill 目录下的子文件内容（文本） */
  writeSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string, content: string) => Promise<void>

  /** 在 Skill 目录下创建文件或目录 */
  createSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory') => Promise<void>

  /** 删除 Skill 目录下的文件或目录 */
  deleteSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string) => Promise<void>

  /** 重命名/移动 Skill 目录下的文件或目录 */
  renameSkillEntry: (workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string) => Promise<void>

  /** 刷新 renderer 后重新绑定并回放仍在运行的 Agent 流；多窗口下可限定本窗口拥有的会话 */
  restoreActiveAgentStreams: (sessionIds?: readonly string[]) => Promise<AgentRuntimeRestoreSnapshot[]>

  /** 向所属内核核实会话是否真的在运行；远程内核返回 Core 的权威结果 */
  getAgentSessionActivity: (sessionId: string) => Promise<boolean>

  /** 读取授权文件当前 SHA-256 revision，供正式 viewer 加载前后校验。 */
  getAgentFilePreviewRevision: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<string | null>
  /** 当前用户可见的正式 PPTX viewer 上报 ready/error。 */
  reportAgentFilePreview: (report: import('@profer/shared').AgentFilePreviewReport) => Promise<boolean>
  /** 当前用户可见的正式 PPTX viewer 上报页级观察结果。 */
  reportAgentFilePreviewInspection: (result: import('@profer/shared').AgentFilePreviewInspectResult) => Promise<boolean>

  /** 订阅 Agent 流式事件（返回清理函数） */
  onAgentStreamEvent: (callback: (event: AgentStreamEvent) => void) => () => void

  /** 订阅「会话流已转移到其他窗口」通知；本窗口应清理该会话的运行态 */
  onAgentSessionReleased: (callback: (sessionId: string) => void) => () => void

  /** 同一 Core 会话的活动状态可能变化；不携带消息/终态，不转移流归属。 */
  onAgentSessionActivityInvalidated: (callback: (data: { sessionId: string }) => void) => () => void

  /** 订阅 Agent 流式完成事件 */
  onAgentStreamComplete: (callback: (data: AgentStreamCompletePayload) => void) => () => void

  /** 订阅 Agent 流式错误事件 */
  onAgentStreamError: (callback: (data: { sessionId: string; error: string }) => void) => () => void

  /** 订阅 Agent 标题自动更新事件 */
  onAgentTitleUpdated: (callback: (data: { sessionId: string; title: string }) => void) => () => void

  /** 订阅 Agent 会话元数据更新事件 */
  onAgentSessionUpdated: (callback: (data: { session: AgentSessionMeta }) => void) => () => void

  // ===== Agent 权限系统 =====

  /** 响应权限请求 */
  respondPermission: (response: PermissionResponse) => Promise<void>

  /** 热切换指定会话的权限模式（运行中生效，仅影响该 session） */
  updateSessionPermissionMode: (sessionId: string, mode: ProferPermissionMode, expectedRevision?: number) => Promise<AgentSessionMeta>
  /** 切换当前会话的 ChatGPT Codex Fast Mode。 */
  updateSessionCodexFastMode: (sessionId: string, enabled: boolean) => Promise<AgentSessionMeta>
  /** 切换当前会话的 ChatGPT Codex 推理档位（跨会话持久化）。 */
  updateSessionOpenAIThinkingLevel: (sessionId: string, level: AgentThinkingLevel | null) => Promise<AgentSessionMeta>
  /** 切换当前会话的推理强度覆盖（Claude/Pi 通用；null=清除覆盖，运行中拒绝，下一轮生效）。 */
  updateSessionAgentEffort: (sessionId: string, effort: AgentEffort | null) => Promise<AgentSessionMeta>
  /** 查询某 Pi 模型可用的推理档位能力（renderer 思考档位菜单动态展示）。 */
  getPiReasoningCapability: (provider: ProviderType, modelId: string | undefined, baseUrl?: string) => Promise<ReasoningCapability | undefined>

  /** 首次发送前选择 Agent runtime；已运行及历史会话永久绑定。 */
  updateSessionAgentRuntime: (sessionId: string, runtime: AgentRuntime) => Promise<AgentSessionMeta>

  /** 获取工作区记忆摘要 */
  getWorkspaceMemorySummary: (workspaceSlug: string) => Promise<WorkspaceMemorySummary>
  /** 获取工作区每日 Token 消耗，用于热力图展示。团队工作区返回空数组 */
  getWorkspaceHeatmapDaily: (workspaceId: string) => Promise<Array<{ date: string; tokens: number }>>
  /** 读取 Profer 工作区资料 */
  readWorkspaceProfile: (workspaceSlug: string) => Promise<SkillFileContent>
  /** 写入 Profer 工作区资料 */
  writeWorkspaceProfile: (workspaceSlug: string, content: string) => Promise<void>
  /** 列出工作区 auto memory 文件树 */
  listWorkspaceAutoMemoryFiles: (workspaceSlug: string) => Promise<SkillFileNode[]>
  /** 读取工作区 auto memory 文件 */
  readWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string) => Promise<SkillFileContent>
  /** 写入工作区 auto memory 文件 */
  writeWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string, content: string) => Promise<void>
  /** 列出工作区 memory-archive 主题记忆文件树 */
  listWorkspaceMemoryArchiveFiles: (workspaceSlug: string) => Promise<SkillFileNode[]>
  /** 读取工作区 memory-archive 主题记忆文件 */
  readWorkspaceMemoryArchiveFile: (workspaceSlug: string, relativePath: string) => Promise<SkillFileContent>
  /** 写入工作区 memory-archive 主题记忆文件 */
  writeWorkspaceMemoryArchiveFile: (workspaceSlug: string, relativePath: string, content: string) => Promise<void>
  /** 搜索工作区 memory-archive 正文 */
  searchMemoryArchive: (workspaceSlug: string, query: string, topK?: number) => Promise<Array<{ relativePath: string; content: string; startIndex: number; endIndex: number; score: number; matchedTokens: string[] }>>
  /** 解析双链名称 → 命中记忆文件 */
  resolveMemoryWikilink: (workspaceSlug: string, name: string) => Promise<MemoryWikilinkTarget | null>
  /** 查询记忆反链：列出引用过当前文件的其它记忆文件 */
  getMemoryBacklinks: (workspaceSlug: string, currentAbsolutePath: string, currentLinkName: string) => Promise<MemoryBacklink[]>
  /** 获取全局用户记忆摘要 */
  getGlobalMemorySummary: () => Promise<import('@profer/shared').GlobalMemorySummary>
  /** 列出全局用户记忆文件树 */
  listGlobalMemoryFiles: () => Promise<SkillFileNode[]>
  /** 读取全局用户记忆文件 */
  readGlobalMemoryFile: (relativePath: string) => Promise<SkillFileContent>
  /** 写入全局用户记忆文件 */
  writeGlobalMemoryFile: (relativePath: string, content: string) => Promise<void>
  /** 删除全局用户记忆文件 */
  deleteGlobalMemoryFile: (relativePath: string) => Promise<void>
  /** 搜索全局用户记忆 */
  searchGlobalMemory: (query: string, topK?: number) => Promise<Array<{ relativePath: string; content: string; startIndex: number; endIndex: number }>>

  // ===== Chat 工具管理 =====

  /** 获取所有工具信息 */
  getChatTools: () => Promise<ChatToolInfo[]>

  /** 获取工具凭据 */
  getChatToolCredentials: (toolId: string, provider?: string) => Promise<Record<string, string>>

  /** 更新工具开关状态 */
  updateChatToolState: (toolId: string, state: ChatToolState, scope?: CoreResourceScope) => Promise<void>

  /** 更新工具凭据；Core 持有 Chat 时必须带目标和世代，防止写到切换后的 Core */
  updateChatToolCredentials: (toolId: string, credentials: Record<string, string>, scope?: CoreResourceScope) => Promise<void>

  /** 创建自定义工具 */
  createCustomChatTool: (meta: ChatToolMeta) => Promise<void>

  /** 删除自定义工具 */
  deleteCustomChatTool: (toolId: string) => Promise<void>

  /** 监听自定义工具配置变更 */
  onCustomToolChanged: (callback: () => void) => () => void

  /** 测试工具连接；Core 持有 Chat 时由 Core 发起，凭据不出 Core */
  testChatTool: (toolId: string, scope?: CoreResourceScope) => Promise<{ success: boolean; message: string }>

  // ===== AskUserQuestion 交互式问答 =====

  /** 响应 AskUser 请求 */
  respondAskUser: (response: AskUserResponse) => Promise<void>

  // ===== ExitPlanMode 计划审批 =====

  /** 响应 ExitPlanMode 请求 */
  respondExitPlanMode: (response: ExitPlanModeResponse) => Promise<void>

  /** 获取所有待处理的交互请求快照（渲染进程重载后恢复状态） */
  getPendingRequests: () => Promise<PendingRequestsSnapshot>

  // ===== Project Graph =====

  /** 获取当前会话的 Task Graph */
  getGraph: (sessionId: string) => Promise<import('@profer/project-core').TaskGraph>

  /** 获取当前会话的 Graph 摘要 */
  getGraphSummary: (sessionId: string) => Promise<import('@profer/project-core').GraphSummary>

  /** 追加 Graph 事件到 JSONL（渲染进程主动持久化） */
  appendGraphEvent: (sessionId: string, event: import('@profer/project-core').GraphEvent) => Promise<void>

  /** 回溯放弃抽取：通读会话增量轮次抽取放弃方向写进图，返回刷新后的图 */
  runRetrospective: (sessionId: string) => Promise<import('@profer/project-core').RetrospectiveResult>

  // ===== Agent 附件 =====

  /** 保存文件到 Agent session 工作目录 */
  saveFilesToAgentSession: (input: AgentSaveFilesInput) => Promise<AgentSavedFile[]>

  /** 保存文件到工作区文件目录 */
  saveFilesToWorkspaceFiles: (input: AgentSaveWorkspaceFilesInput) => Promise<AgentSavedFile[]>

  /** 获取工作区文件目录路径 */
  getWorkspaceFilesPath: (workspaceSlug: string) => Promise<string>

  /** 打开文件夹选择对话框 */
  openFolderDialog: () => Promise<{ path: string; name: string } | null>

  /** 附加外部目录到 Agent 会话 */
  attachDirectory: (input: AgentAttachDirectoryInput) => Promise<string[]>

  /** 移除会话的附加目录 */
  detachDirectory: (input: AgentAttachDirectoryInput) => Promise<string[]>

  /** 附加外部文件到 Agent 会话 */
  attachFile: (input: AgentAttachFileInput) => Promise<string[]>

  /** 移除会话的附加文件 */
  detachFile: (input: AgentAttachFileInput) => Promise<string[]>

  /** 附加外部目录到工作区（所有会话可访问） */
  attachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => Promise<string[]>

  /** 移除工作区的附加目录 */
  detachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => Promise<string[]>

  /** 附加外部文件到工作区（所有会话可访问） */
  attachWorkspaceFile: (input: WorkspaceAttachFileInput) => Promise<string[]>

  /** 移除工作区的附加文件 */
  detachWorkspaceFile: (input: WorkspaceAttachFileInput) => Promise<string[]>

  /** 获取工作区附加目录列表 */
  getWorkspaceDirectories: (workspaceSlug: string) => Promise<string[]>

  /** 获取工作区附加文件列表 */
  getWorkspaceAttachedFiles: (workspaceSlug: string) => Promise<string[]>
  /** 获取工作区 worktree 仓库配置列表 */
  getWorktreeRepos: (workspaceSlug: string) => Promise<import('@profer/shared').WorkspaceWorktreeRepo[]>
  /** 添加 worktree 仓库到工作区配置 */
  addWorktreeRepo: (workspaceSlug: string, repo: import('@profer/shared').WorkspaceWorktreeRepo) => Promise<import('@profer/shared').WorkspaceWorktreeRepo[]>
  /** 从工作区配置移除 worktree 仓库 */
  removeWorktreeRepo: (workspaceSlug: string, repoPath: string) => Promise<import('@profer/shared').WorkspaceWorktreeRepo[]>

  // ===== Agent 文件系统操作 =====

  /** 获取 session 工作路径 */
  getAgentSessionPath: (workspaceId: string, sessionId: string) => Promise<string | null>

  /**
   * 获取 session 草稿区（storageDir，只读）。
   *
   * 用于判定 Agent 私有产物（截图 / 临时文件 / `.context` 草稿）：project 下它是中央
   * runtimeDir 里的 `sessions/<sid>`，与用户可见的项目根无关。
   */
  getAgentSessionStoragePath: (workspaceId: string, sessionId: string) => Promise<string | null>

  /** 列出目录内容 */
  listDirectory: (dirPath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<FileEntry[]>

  /** 非本机内核：Core 的浏览起点（平台/主目录/根） */
  getCoreFileSystemOverview: () => Promise<import('@profer/shared').CoreFsOverview>
  /** 非本机内核：列 Core 目录（默认仅目录，includeFiles 时含文件） */
  listCoreDirectories: (dirPath: string, includeFiles?: boolean) => Promise<import('@profer/shared').CoreDirectoryListing>
  /** 非本机内核：探测 Core 上的目录状态 */
  probeCoreDirectory: (dirPath: string) => Promise<import('@profer/shared').CoreDirectoryProbe>
  /** 非本机内核：新建项目规划（父目录缺失段 + 目标文件夹状态） */
  planCoreProject: (input: { basePath: string; projectName?: string }) => Promise<import('@profer/shared').CoreProjectPlan>
  /** 非本机内核：按完整路径在 Core 上创建文件夹（中间层级一并创建） */
  createCoreDirectory: (input: { path: string }) => Promise<{ path: string }>
  /** 非本机内核：会话可浏览的文件根 */
  getCoreSessionFileRoots: (sessionId: string) => Promise<import('@profer/shared').CoreSessionFileRoots>
  /** 非本机内核：列会话授权范围内的目录 */
  listCoreSessionDirectory: (input: { sessionId: string; path: string }) => Promise<FileEntry[]>
  /** 非本机内核：系统文件操作（重命名/移动/复制/删除到回收站/预览） */
  coreFsOp: (input: import('@profer/shared').CoreFsOpInput) => Promise<{ path: string } | import('@profer/shared').CoreFilePreview | null>
  /** 非本机内核：会话授权范围内的文件操作 */
  coreSessionFsOp: (input: import('@profer/shared').CoreSessionFsOpInput) => Promise<{ path: string } | import('@profer/shared').CoreFilePreview | null>

  /** 删除文件/目录 */
  deleteFile: (filePath: string) => Promise<void>

  /** 移动文件/目录到系统回收站 */
  moveToTrash: (filePath: string) => Promise<void>

  /** 递归读取目录中所有文件 */
  readDirectoryRecursive: (dirPath: string) => Promise<Array<{ relativePath: string; data: Uint8Array }>>

  /** 打开原生文件夹选择对话框，递归读取所有文件并返回 */
  selectAndUploadFolder: () => Promise<Array<{ relativePath: string; data: Uint8Array; sourcePath?: string }> | null>

  /** 用系统默认应用打开文件 */
  openFile: (filePath: string) => Promise<void>

  /** 将剪贴板文本写入临时预览文件并返回绝对路径 */
  writeClipboardPreview: (filename: string, content: string) => Promise<string>

  /** 用系统默认应用打开任意文件（无工作区限制） */
  systemOpenFile: (filePath: string, appName?: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 扫描系统中可用的编辑器应用（仅 macOS） */
  scanEditors: () => Promise<import('@profer/shared').EditorApp[]>

  /** 查询本机为该文件类型注册的默认打开应用（含图标 dataURL） */
  getDefaultAppForFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<import('@profer/shared').DefaultAppInfo | null>

  /** 在系统文件管理器中显示文件 */
  showInFolder: (filePath: string) => Promise<void>

  /** 在系统文件管理器中显示文件（无工作区限制，支持候选基础目录） */
  showItemInFolder: (filePath: string, candidateBasePaths?: string[]) => Promise<boolean>

  /** 解析文件路径并读取内容（供内联预览使用） */
  resolveAndReadFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<{ resolvedPath: string; content: string } | null>

  /** 判断路径类型（预览面板区分目录链接、丢失路径与不可预览路径） */
  describePath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<{ kind: 'file' | 'directory' | 'missing' | 'denied' }>

  /** 写入文本文件（供 Markdown 内联编辑使用） */
  writeTextFile: (filePath: string, content: string, access?: import('@profer/shared').FileAccessOptions) => Promise<boolean>

  /** 仅解析文件路径（供 PDF/图片等用 profer-file:// 加载） */
  resolveFilePath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<import('@profer/shared').ResolvedFileUrl | null>

  /** 复制预览图到剪贴板：只接受主进程签发的 profer-file URL，走主进程剪贴板 */
  copyPreviewImage: (url: string) => Promise<boolean>

  /** 预览图另存为：只接受主进程签发的 profer-file URL，弹原生保存对话框 */
  savePreviewImageAs: (url: string, defaultFilename: string) => Promise<boolean>

  /** 在当前 Agent 会话授权范围内异步搜索一个同名候选。 */
  searchFileCandidate: (request: import('@profer/shared').FileSearchCandidateRequest) => Promise<import('@profer/shared').FileSearchCandidateResult>
  /** 取消当前文件候选搜索。 */
  cancelFileSearch: (requestId: string) => Promise<boolean>

  /** 解析 HTML 预览路径，并授权加载同目录的相对资源 */
  resolveHtmlPreviewPath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<import('@profer/shared').ResolvedFileUrl | null>

  /** 注册文件路径到 profer-file:// 协议（不做路径校验，供团队文件预览） */
  registerPreviewPath: (filePath: string) => Promise<string | null>

  /** 为内联 PDF 预览生成临时 HTML 文件，返回文件路径 */
  preparePdfPreview: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<{ tmpHtmlUrl: string } | null>

  /** 读取文件为 base64（带路径校验，供内联图片预览等） */
  readBinaryBase64: (filePath: string, access?: import('@profer/shared').FileAccessOptions, maxSize?: number) => Promise<string | null>

  /** DOCX 转 HTML（内联预览） */
  docxToHtml: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<{ resolvedPath: string; html: string } | null>

  /** XLSX/PPTX 转 HTML（内联预览） */
  officeToHtml: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<import('@profer/shared').OfficePreviewResult | null>

  /** 截图导出：将 HTML 渲染为 PNG 并复制到剪贴板或保存文件 */
  screenshotCapture: (input: { html: string; isDark: boolean; width?: number; mode: 'clipboard' | 'file'; css?: string; themeClass?: string }) => Promise<{ success: boolean; message: string; filePath?: string }>

  /** 重命名文件/目录 */
  renameFile: (filePath: string, newName: string) => Promise<void>

  /** 移动文件/目录到目标目录 */
  moveFile: (filePath: string, targetDir: string) => Promise<void>

  /** 列出附加目录内容 */
  listAttachedDirectory: (dirPath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<FileEntry[]>

  /** 读取附加目录文件内容为 base64（限制在已附加目录范围内） */
  readAttachedFile: (filePath: string, sessionId?: string, workspaceSlug?: string) => Promise<string>

  /** 在文件管理器中显示附加目录文件 */
  showAttachedInFolder: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 重命名附加目录文件/目录（无工作区路径限制） */
  renameAttachedFile: (filePath: string, newName: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 移动附加目录文件/目录（无工作区路径限制） */
  moveAttachedFile: (filePath: string, targetDir: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 删除附加目录文件/目录（无工作区路径限制） */
  deleteAttachedFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 将附加目录文件/目录移入系统回收站（无工作区路径限制） */
  moveAttachedToTrash: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => Promise<void>

  /** 检查路径类型（文件 or 目录），用于拖拽检测 */
  checkPathsType: (paths: string[]) => Promise<{ directories: string[]; files: string[] }>

  /** 获取拖拽文件的本地路径（替代已废弃的 File.path） */
  getPathForFile: (file: File) => string

  /** 搜索工作区文件（用于 @ 引用，支持附加目录） */
  searchWorkspaceFiles: (rootPath: string, query: string, limit?: number, additionalPaths?: string[], sessionPaths?: string[]) => Promise<FileSearchResult>

  // ===== 系统提示词管理 =====

  /** 获取系统提示词配置 */
  getSystemPromptConfig: () => Promise<SystemPromptConfig>

  /** 创建提示词 */
  createSystemPrompt: (input: SystemPromptCreateInput) => Promise<SystemPrompt>

  /** 更新提示词 */
  updateSystemPrompt: (id: string, input: SystemPromptUpdateInput) => Promise<SystemPrompt>

  /** 删除提示词 */
  deleteSystemPrompt: (id: string) => Promise<void>

  /** 更新追加日期时间和用户名开关 */
  updateAppendSetting: (enabled: boolean) => Promise<void>

  /** 设置默认提示词 */
  setDefaultPrompt: (id: string | null) => Promise<void>

  // ===== 自动更新 =====

  /** 更新 API */
  updater?: {
    checkForUpdates: () => Promise<void>
    getStatus: () => Promise<{
      status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'disabled' | 'error'
      version?: string
      releaseNotes?: string
      manualUrl?: string
      progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
      error?: string
    }>
    onStatusChanged: (callback: (status: {
      status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'disabled' | 'error'
      version?: string
      releaseNotes?: string
      manualUrl?: string
      progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
      error?: string
    }) => void) => () => void
    quitAndInstall: () => Promise<void>
    /** 版本更新日志（内置本地 CHANGELOG） */
    getChangelog: () => Promise<ChangelogEntry[]>
  }

  // GitHub Release
  getLatestRelease: () => Promise<GitHubRelease | null>
  listReleases: (options?: GitHubReleaseListOptions) => Promise<GitHubRelease[]>
  getReleaseByTag: (tag: string) => Promise<GitHubRelease | null>

  // 工作区文件变化通知
  onCapabilitiesChanged: (callback: () => void) => () => void
  onWorkspaceFilesChanged: (callback: () => void) => () => void

  // ===== Lark 用户云端能力 =====
  getLarkCliStatus: () => Promise<LarkCliStatus>
  refreshLarkCliStatus: () => Promise<LarkCliStatus>
  installLarkCli: () => Promise<LarkCliOperationResult>
  startLarkLogin: () => Promise<LarkLoginStartResult>
  cancelLarkLogin: () => Promise<void>
  onLarkLoginEvent: (callback: (event: LarkLoginEvent) => void) => () => void
  getLarkMcpStatus: () => Promise<LarkMcpStatus>
  saveLarkMcpCredentials: (input: LarkMcpCredentialsInput) => Promise<LarkMcpSetupResult>
  enableLarkMcpForWorkspace: (workspaceSlug: string) => Promise<LarkMcpSetupResult>
  disableLarkMcpForWorkspace: (workspaceSlug: string) => Promise<LarkMcpSetupResult>
  startLarkMcpLogin: () => Promise<LarkLoginStartResult>
  cancelLarkMcpLogin: () => Promise<void>
  testLarkMcpConnection: () => Promise<LarkMcpSetupResult>
  onLarkMcpLoginEvent: (callback: (event: LarkLoginEvent) => void) => () => void

  // ===== 飞书集成 =====

  /** 获取飞书配置 */
  getFeishuConfig: () => Promise<FeishuConfig>
  /** 获取解密后的 App Secret */
  getDecryptedFeishuSecret: () => Promise<string>
  /** 保存飞书配置（appSecret 为明文） */
  saveFeishuConfig: (input: FeishuConfigInput) => Promise<FeishuConfig>
  /** 测试飞书连接 */
  testFeishuConnection: (appId: string, appSecret: string) => Promise<FeishuTestResult>
  /** 启动飞书 Bridge */
  startFeishuBridge: () => Promise<void>
  /** 停止飞书 Bridge */
  stopFeishuBridge: () => Promise<void>
  /** 获取飞书 Bridge 状态 */
  getFeishuStatus: () => Promise<FeishuBridgeState>
  /** 获取活跃绑定列表 */
  listFeishuBindings: () => Promise<FeishuChatBinding[]>
  /** 更新绑定（修改工作区/会话） */
  updateFeishuBinding: (input: FeishuUpdateBindingInput) => Promise<FeishuChatBinding | null>
  /** 移除绑定 */
  removeFeishuBinding: (chatId: string) => Promise<boolean>
  /** 上报用户在场状态 */
  reportFeishuPresence: (report: FeishuPresenceReport) => Promise<void>
  /** 订阅飞书 Bridge 状态变化 */
  onFeishuStatusChanged: (callback: (state: FeishuBridgeState) => void) => () => void

  // --- 多 Bot v2 API ---

  /** 获取多 Bot 配置 */
  getFeishuMultiConfig: () => Promise<import('@profer/shared').FeishuMultiBotConfig>
  /** 保存单个 Bot 配置 */
  saveFeishuBotConfig: (input: import('@profer/shared').FeishuBotConfigInput) => Promise<import('@profer/shared').FeishuBotConfig>
  /** 获取单个 Bot 解密后的 App Secret */
  getDecryptedFeishuBotSecret: (botId: string) => Promise<string>
  /** 删除 Bot */
  removeFeishuBot: (botId: string) => Promise<boolean>
  /** 启动单个 Bot */
  startFeishuBot: (botId: string) => Promise<void>
  /** 停止单个 Bot */
  stopFeishuBot: (botId: string) => Promise<void>
  /** 获取多 Bot 状态 */
  getFeishuMultiStatus: () => Promise<import('@profer/shared').FeishuMultiBridgeState>

  // --- 扫码注册 ---

  /** 启动扫码注册流程，等待用户扫码 + 飞书确认后返回 App ID/Secret */
  registerFeishuApp: () => Promise<import('@profer/shared').FeishuRegisterAppResult>
  /** 取消正在进行的扫码注册流程 */
  cancelFeishuRegistration: () => Promise<void>
  /** 监听二维码 URL 生成 */
  onFeishuRegisterQrcode: (callback: (payload: import('@profer/shared').FeishuRegisterAppQRCode) => void) => () => void
  /** 监听注册流程状态变化 */
  onFeishuRegisterStatus: (callback: (payload: import('@profer/shared').FeishuRegisterAppStatus) => void) => () => void

  // ===== 钉钉集成 =====

  /** 获取钉钉配置 */
  getDingTalkConfig: () => Promise<DingTalkConfig>
  /** 获取解密后的 Client Secret */
  getDecryptedDingTalkSecret: () => Promise<string>
  /** 保存钉钉配置（clientSecret 为明文） */
  saveDingTalkConfig: (input: DingTalkConfigInput) => Promise<DingTalkConfig>
  /** 测试钉钉连接 */
  testDingTalkConnection: (clientId: string, clientSecret: string) => Promise<DingTalkTestResult>
  /** 启动钉钉 Bridge */
  startDingTalkBridge: () => Promise<void>
  /** 停止钉钉 Bridge */
  stopDingTalkBridge: () => Promise<void>
  /** 获取钉钉 Bridge 状态 */
  getDingTalkStatus: () => Promise<DingTalkBridgeState>
  /** 订阅钉钉 Bridge 状态变化 */
  onDingTalkStatusChanged: (callback: (state: DingTalkBridgeState) => void) => () => void

  // --- 钉钉多 Bot v2 API ---

  /** 获取多 Bot 配置 */
  getDingTalkMultiConfig: () => Promise<import('@profer/shared').DingTalkMultiBotConfig>
  /** 保存单个 Bot 配置 */
  saveDingTalkBotConfig: (input: import('@profer/shared').DingTalkBotConfigInput) => Promise<import('@profer/shared').DingTalkBotConfig>
  /** 获取单个 Bot 解密后的 Client Secret */
  getDecryptedDingTalkBotSecret: (botId: string) => Promise<string>
  /** 删除 Bot */
  removeDingTalkBot: (botId: string) => Promise<boolean>
  /** 启动单个 Bot */
  startDingTalkBot: (botId: string) => Promise<void>
  /** 停止单个 Bot */
  stopDingTalkBot: (botId: string) => Promise<void>
  /** 获取多 Bot 状态 */
  getDingTalkMultiStatus: () => Promise<import('@profer/shared').DingTalkMultiBridgeState>
  /** 列出钉钉聊天绑定 */
  listDingTalkBindings: () => Promise<import('@profer/shared').DingTalkChatBinding[]>
  /** 更新钉钉聊天绑定 */
  updateDingTalkBinding: (input: import('@profer/shared').DingTalkUpdateBindingInput) => Promise<import('@profer/shared').DingTalkChatBinding | null>
  /** 解除钉钉聊天绑定 */
  removeDingTalkBinding: (chatId: string) => Promise<boolean>

  // ===== 微信集成 =====

  /** 获取微信配置 */
  getWeChatConfig: () => Promise<WeChatConfig>
  /** 开始扫码登录 */
  startWeChatLogin: () => Promise<void>
  /** 登出微信 */
  logoutWeChat: () => Promise<void>
  /** 启动微信 Bridge（用已有凭证） */
  startWeChatBridge: () => Promise<void>
  /** 停止微信 Bridge */
  stopWeChatBridge: () => Promise<void>
  /** 获取微信 Bridge 状态 */
  getWeChatStatus: () => Promise<WeChatBridgeState>
  /** 订阅微信 Bridge 状态变化 */
  onWeChatStatusChanged: (callback: (state: WeChatBridgeState) => void) => () => void
  /** 列出微信聊天绑定 */
  listWeChatBindings: () => Promise<import('@profer/shared').WeChatChatBinding[]>
  /** 更新微信聊天绑定 */
  updateWeChatBinding: (input: import('@profer/shared').WeChatUpdateBindingInput) => Promise<import('@profer/shared').WeChatChatBinding | null>
  /** 解除微信聊天绑定 */
  removeWeChatBinding: (chatId: string) => Promise<boolean>

  /** 订阅菜单关闭标签页事件（Cmd+W 被菜单拦截后转发） */
  onMenuCloseTab: (callback: () => void) => () => void

  // ===== 快速任务窗口 =====

  /** 提交快速任务 */
  submitQuickTask: (input: QuickTaskSubmitInput) => Promise<void>
  /** 隐藏快速任务窗口 */
  hideQuickTask: () => Promise<void>
  /** 重新注册全局快捷键（设置变更后） */
  reregisterGlobalShortcuts: () => Promise<Record<string, boolean>>
  /** 订阅快速任务窗口聚焦事件 */
  onQuickTaskFocus: (callback: () => void) => () => void
  /** 订阅快速任务打开会话事件（主窗口接收，由渲染进程负责创建会话） */
  onQuickTaskOpenSession: (callback: (data: QuickTaskOpenSessionData) => void) => () => void

  // ===== 语音输入 =====

  /** 获取语音输入设置 */
  getVoiceDictationSettings: () => Promise<VoiceDictationSettings>
  /** 更新语音输入设置 */
  updateVoiceDictationSettings: (updates: VoiceDictationSettingsUpdate) => Promise<VoiceDictationSettings>
  /** 测试语音输入连接 */
  testVoiceDictationConnection: (updates?: VoiceDictationSettingsUpdate) => Promise<VoiceDictationTestResult>
  /** 唤起或停止语音输入浮窗 */
  toggleVoiceDictation: () => Promise<void>
  /** 开始语音输入会话 */
  startVoiceDictation: (input: VoiceDictationStartInput) => Promise<void>
  /** 发送语音音频分片 */
  sendVoiceDictationAudio: (input: VoiceDictationAudioChunkInput) => Promise<void>
  /** 停止语音输入会话 */
  stopVoiceDictation: (input: VoiceDictationStopInput) => Promise<void>
  /** 取消语音输入会话 */
  cancelVoiceDictation: (input: VoiceDictationStopInput) => Promise<void>
  /** 输出最终语音文本 */
  commitVoiceDictation: (input: VoiceDictationCommitInput) => Promise<VoiceDictationCommitResult>
  /** 隐藏语音输入窗口 */
  hideVoiceDictation: () => Promise<void>
  /** 调整语音输入窗口高度 */
  resizeVoiceDictation: (input: VoiceDictationResizeInput) => Promise<void>
  /** 订阅语音输入窗口显示事件 */
  onVoiceDictationShown: (callback: () => void) => () => void
  /** 订阅语音输入停止请求事件 */
  onVoiceDictationToggleStop: (callback: () => void) => () => void
  /** 订阅语音输入转写事件 */
  onVoiceDictationTranscript: (callback: (event: VoiceDictationTranscriptEvent) => void) => () => void
  /** 订阅语音输入状态事件 */
  onVoiceDictationState: (callback: (event: VoiceDictationStateEvent) => void) => () => void
  /** 订阅主窗口插入语音文本事件 */
  onVoiceDictationInsertText: (callback: (data: { text: string }) => void) => () => void

  /** 检查麦克风权限状态 */
  checkMicrophonePermission: () => Promise<MicPermissionResult>
  /** 请求麦克风权限（仅 macOS 有效） */
  requestMicrophonePermission: () => Promise<MicPermissionResult>

  // ===== 菜单栏 =====

  /** 订阅菜单栏打开 Agent 会话事件 */
  onTrayOpenAgentSession: (callback: (data: TrayOpenAgentSessionData) => void) => () => void
  /** 订阅菜单栏创建会话事件 */
  onTrayCreateSession: (callback: (data: TrayCreateSessionData) => void) => () => void

  // ===== 数据迁移 =====

  /** 获取工作区导出预览信息 */
  migrationGetExportPreview: (workspaceId: string) => Promise<unknown>
  /** 获取所有工作区的 Skills/MCP 预览（团队分发模式） */
  migrationGetShareExportPreview: () => Promise<unknown>
  /** 执行导出 */
  migrationExport: (options: unknown) => Promise<MigrationExportResult>
  /** 执行 v2 多工作区导出 */
  migrationExportV2: (options: unknown) => Promise<MigrationExportResult>
  /** 取消正在进行的导出（按 taskId） */
  migrationCancelExport: (taskId: string) => Promise<boolean>
  /** 解析导入文件，返回预览信息（加密备份需传口令） */
  migrationParseImportFile: (filePath: string, passphrase?: string) => Promise<unknown>
  /** 检查导入文件是否加密及体积 */
  migrationInspectImportFile: (filePath: string) => Promise<{ encrypted: boolean; bytes: number }>
  /** 订阅导出进度 */
  onMigrationProgress: (callback: (progress: { taskId?: string; phase: string; percent: number; bytesWritten: number; totalBytes: number }) => void) => () => void
  /** 确认导入 */
  migrationConfirmImport: (options: unknown) => Promise<{ success: boolean; warnings?: string[]; restored?: string[] }>
  /** 打开文件选择对话框（选择 .profer-backup 或 .profer-share） */
  migrationOpenFileDialog: () => Promise<string | null>
  /** 打开文件保存对话框（选择导出路径） */
  migrationSaveFileDialog: (mode: string) => Promise<string | null>
  /** 订阅双击迁移文件触发的导入事件 */
  onMigrationOpenImportFile: (callback: (data: { filePath: string }) => void) => () => void

  // ===== 存储管理 =====

  /** 获取各目录存储统计 */
  getStorageStats: () => Promise<unknown>
  /** 按选项清理存储 */
  cleanupStorage: (options: unknown) => Promise<unknown>
  /** 清理临时文件（快速） */
  cleanupTempStorage: () => Promise<unknown>
  /** 预览历史会话整理：只统计可收敛的超限行与体积，不写入 */
  previewSessionCompaction: () => Promise<unknown>
  /** 执行历史会话整理：就地收敛超限行，不删除任何会话 */
  applySessionCompaction: () => Promise<unknown>
  /** Core 安全回收：预览/退役/永久回收（仅 Core 拥有业务数据时可见）。 */
  previewCoreGc: () => Promise<{ complete: boolean; blockers: string[]; revision: string; eligibleCount: number; eligibleBytes: number }>
  prepareCoreGc: () => Promise<{ admissions: number; draftPins: number }>
  purgeCoreGc: (revision: string, confirmation: 'permanent') => Promise<{ freedBytes: number; deletedCount: number; errors: string[] }>
  /** 按需取回被外部化的会话消息完整内容 */
  resolveSessionMessageBlobs: (message: unknown) => Promise<unknown>
  /** 取消迁移导入（清理临时解压目录） */
  migrationCancelImport: (tempDir: string) => Promise<void>

  // ===== 任务 / 日程（Planning）=====
  /** 打开或聚焦单例独立任务/日程窗口。 */
  openPlanningWindow: () => Promise<void>
  listTodos: (input?: TodoListQuery & { workspaceId?: string }) => Promise<Todo[]>
  createTodo: (input: CreateTodoInput) => Promise<Todo>
  openTodoSession: (todoId: string, sessionId: string) => Promise<void>
  startTodoAgent: (input: StartTodoAgentInput) => Promise<StartTodoAgentResult>
  updateTodo: (input: UpdateTodoInput) => Promise<Todo | undefined>
  deleteTodo: (id: string, workspaceId?: string) => Promise<boolean>
  listCalendarEvents: (input?: CalendarEventListQuery & { workspaceId?: string }) => Promise<CalendarEvent[]>
  createCalendarEvent: (input: CreateCalendarEventInput) => Promise<CalendarEvent>
  updateCalendarEvent: (input: UpdateCalendarEventInput) => Promise<CalendarEvent | undefined>
  deleteCalendarEvent: (id: string, workspaceId?: string) => Promise<boolean>
  listPlanningGroups: (scope: PlanningGroupScope, workspaceId?: string) => Promise<PlanningGroup[]>
  createPlanningGroup: (input: CreatePlanningGroupInput) => Promise<PlanningGroup>
  updatePlanningGroup: (input: UpdatePlanningGroupInput) => Promise<PlanningGroup | undefined>
  deletePlanningGroup: (scope: PlanningGroupScope, id: string, workspaceId?: string) => Promise<boolean>
  listPlanningTags: (workspaceId?: string) => Promise<PlanningTag[]>
  createPlanningTag: (input: CreatePlanningTagInput) => Promise<PlanningTag>
  updatePlanningTag: (input: UpdatePlanningTagInput) => Promise<PlanningTag | undefined>
  deletePlanningTag: (id: string, workspaceId?: string) => Promise<boolean>
  listActivePlanningReminders: (workspaceId?: string) => Promise<ActivePlanningReminder[]>
  acknowledgePlanningReminder: (id: string, workspaceId?: string) => Promise<PlanningReminder | undefined>
  snoozePlanningReminder: (input: SnoozePlanningReminderInput, workspaceId?: string) => Promise<PlanningReminder | undefined>
  onPlanningRemindersDue: (callback: (reminders: ActivePlanningReminder[]) => void) => () => void
  onPlanningChanged: (callback: (change: PlanningChange) => void) => () => void
  onPlanningAgentOperation: (callback: (operation: PlanningAgentOperation) => void) => () => void
  /** 独立规划窗口启动 Todo Agent 时，主窗口在此接收会话交接并接管打开/发送任务。 */
  onTodoAgentSessionReady: (callback: (activation: TodoAgentSessionActivation) => void) => () => void

  // ===== 定时任务（Automation）=====
  /** 获取全部定时任务 */
  listAutomations: () => Promise<Automation[]>
  /** 创建定时任务 */
  createAutomation: (input: CreateAutomationInput) => Promise<Automation>
  /** 更新定时任务 */
  updateAutomation: (input: UpdateAutomationInput) => Promise<Automation | undefined>
  /** 删除定时任务 */
  deleteAutomation: (id: string) => Promise<boolean>
  /** 切换启用/暂停 */
  toggleAutomation: (id: string, active: boolean) => Promise<Automation | undefined>
  /** 立即运行一次 */
  automationMaintenance: (input: import('@profer/shared').AutomationMaintenanceInput) => Promise<unknown>
  runAutomationNow: (id: string) => Promise<void>
  /** 订阅任务列表变更事件 */
  onAutomationChanged: (callback: () => void) => () => void
  listRecommendations: () => Promise<import('@profer/shared').Recommendation[]>
  refreshRecommendations: () => Promise<import('@profer/shared').Recommendation[]>
  respondToRecommendation: (input: import('@profer/shared').RecommendationFeedbackInput) => Promise<import('@profer/shared').Recommendation>
  onRecommendationsChanged: (callback: () => void) => () => void

  // ===== 身份认证（Phase 1: 占位类型）=====
  auth: {
    getDeviceIdentity: () => Promise<import('../types/identity').DeviceIdentity>
    getUserIdentity: () => Promise<import('../types/identity').UserIdentity>
    updateProfile: (updates: Record<string, unknown>) => Promise<import('../types/identity').UserIdentity>
    login: (credentials: Record<string, unknown>) => Promise<unknown>
    register: (credentials: { email: string; password: string; displayName: string; inviteCode?: string; otpToken?: string; emailOtp?: string }) => Promise<unknown>
    getRegistrationOptions: () => Promise<{ openRegistration: boolean }>
    sendRegistrationOtp: (email: string) => Promise<{ success: boolean; otpToken?: string; resendAfterSec?: number; error?: string }>
    verifyRegistrationOtp: (email: string, otpToken: string, code: string) => Promise<{ success: boolean; error?: string }>
    logout: () => Promise<{ channelsCleared?: boolean; channelsBackedUp?: boolean; warning?: string }>
    listDevices: () => Promise<{ ok: boolean; devices?: Array<{ id: string; deviceId: string | null; deviceName: string; platform: string | null; appVersion?: string | null; createdAt: number; lastUsedAt: number }>; currentDeviceId?: string; error?: string }>
    revokeDevice: (slotId: string) => Promise<{ ok: boolean; error?: string }>
    getAuthStatus: () => Promise<{ isLoggedIn: boolean; teamAccountId?: string; teamEmail?: string }>
    getServerInfo: () => Promise<Array<{ baseUrl: string; email: string; isLoggedIn: boolean }>>
    getTeamAuth: () => Promise<{ baseUrl: string; token: string; teamEmail?: string; teamAccountId?: string } | null>
  }

  // ===== 全局 Skill 体系 =====
  globalSkill: {
    list: (workspaceSlug?: string) => Promise<Array<import('@profer/shared').GlobalSkillMeta>>
    read: (skillId: string) => Promise<string>
    readCard: (skillId: string) => Promise<import('@profer/shared').WorkspaceSkillCardState>
    writeCard: (skillId: string, patch: import('@profer/shared').SkillManifestPatch) => Promise<import('@profer/shared').WorkspaceSkillCardState>
    readWorkspaceCopy: (workspaceSlug: string, workspaceSkillId: string) => Promise<string>
    saveWorkspaceCopy: (workspaceSlug: string, workspaceSkillId: string, content: string) => Promise<void>
    save: (skillId: string, content: string, workspaceSlug: string | undefined, scope: 'global' | 'workspace') => Promise<import('@profer/shared').GlobalSkillManifest | import('@profer/shared').WorkspaceSkillCopyResult>
    copyToUser: (skillId: string, slug?: string) => Promise<import('@profer/shared').GlobalSkillManifest>
    createUser: (slug: string, name: string, description: string, content: string, importMarkdown?: boolean) => Promise<import('@profer/shared').GlobalSkillManifest>
    copyToWorkspace: (skillId: string, workspaceSlug: string) => Promise<import('@profer/shared').WorkspaceSkillCopyResult>
    deleteUser: (skillId: string, confirmationToken?: string) => Promise<void>
    getDeleteBlockers: (skillId: string) => Promise<import('@profer/shared').GlobalSkillDeleteBlockers>
    setEnabled: (workspaceSlug: string, skillId: string, enabled: boolean) => Promise<void>
    restore: (workspaceSlug: string, skillId: string) => Promise<void>
    getOverrides: (workspaceSlug: string) => Promise<import('@profer/shared').WorkspaceSkillOverridesFile>
  }

  // ===== 全局元 Skill（master 库）=====
  skillMaster: {
    list: () => Promise<Array<import('@profer/shared').MasterSkillMeta>>
    read: (slug: string) => Promise<string>
    save: (slug: string, content: string, note?: string) => Promise<import('@profer/shared').MasterSkillVersion>
    renameMeta: (slug: string, patches: { name?: string; description?: string }) => Promise<void>
    listHistory: (slug: string) => Promise<Array<import('@profer/shared').MasterSkillVersion>>
    rollback: (slug: string, snapshotId: string, note?: string) => Promise<import('@profer/shared').MasterSkillVersion>
    syncToWorkspaces: (slug: string, targetWorkspaceSlugs: string[], options?: { force?: boolean; forceSlugs?: string[] }) => Promise<Array<import('@profer/shared').SyncSkillResult>>
    detectConflict: (workspaceSlug: string, skillSlug: string) => Promise<import('@profer/shared').SkillConflict>
  }

}

interface MigrationExportResult {
  success: boolean
  filePath: string
  warnings?: string[]
  bytes?: number
  entries?: number
  encrypted?: boolean
  cancelled?: boolean
}

/**
 * 实现 ElectronAPI 接口
 */

/** 启动时去重：多个初始化组件同时调用 getSettings()，共享同一个 Promise */
let _settingsPromise: Promise<AppSettings> | null = null

/** 不向 renderer 暴露任意通道或 Electron 事件，回复仅绑定 main 提供的 handoffId。 */
function listenForWindowMove<T extends { handoffId: string }>(
  channel: typeof IPC_CHANNELS.WINDOW_SESSION_NAVIGATION | typeof IPC_CHANNELS.WINDOW_MOVE_PREPARE | typeof IPC_CHANNELS.WINDOW_MOVE_ACCEPT,
  callback: (request: T) => unknown,
): () => void {
  const listener = async (_event: Electron.IpcRendererEvent, request: T): Promise<void> => {
    let result: unknown
    try { result = await callback(request) } catch (error) { result = { ok: false, error: String(error) } }
    ipcRenderer.send(IPC_CHANNELS.WINDOW_MOVE_REPLY, request.handoffId, result)
  }
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

const electronAPI: ElectronAPI = {
  listVisualizations: (sessionId) => invokeScopedCoreResource(VISUALIZATION_IPC.LIST, sessionId),
  composer: createComposerApi(ipcRenderer, invokeScopedCoreResource),

  readVisualization: (input) => invokeScopedCoreResource(VISUALIZATION_IPC.READ, input),
  readVisualizationViewState: (input) => invokeScopedCoreResource(VISUALIZATION_IPC.VIEW_STATE, input),
  saveVisualizationViewState: (input) => invokeScopedCoreResource(VISUALIZATION_IPC.SAVE_VIEW_STATE, input),
  exportVisualization: (input) => invokeScopedCoreResource(VISUALIZATION_IPC.EXPORT, input),

  getPlatformInfo: () => ({ platform: process.platform, arch: process.arch }),

  recognizeHandwriting: (pngBase64: string) => ipcRenderer.invoke('pen:recognize', pngBase64),

  // 运行时
  getRuntimeStatus: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_RUNTIME_STATUS)
  },

  reinitRuntime: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.REINIT_RUNTIME)
  },

  getGitRepoStatus: (dirPath: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_GIT_REPO_STATUS, dirPath)
  },

  getUnstagedChanges: (dirPath: string, sessionPath?: string, workspaceFilesPath?: string, extraPaths?: string[], sessionId?: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_UNSTAGED_CHANGES, dirPath, sessionPath, workspaceFilesPath, extraPaths, sessionId)
  },

  getFileDiff: (input: import('@profer/shared').GetFileDiffInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_FILE_DIFF, input)
  },

  getUntrackedContent: (input: import('@profer/shared').GetFileDiffInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_UNTRACKED_CONTENT, input)
  },

  revertFile: (input: import('@profer/shared').RevertFileInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.REVERT_FILE, input)
  },

  invalidateGitDiffCache: (changedPath?: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.INVALIDATE_GIT_DIFF_CACHE, changedPath)
  },

  getDiffContents: (input: import('@profer/shared').GetFileDiffInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_DIFF_CONTENTS, input)
  },

  listWorktrees: (repoPath: string, sessionId: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.LIST_WORKTREES, repoPath, sessionId)
  },

  getWorktreeChanges: (worktreePath: string, baseBranch: string, sessionId: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_WORKTREE_CHANGES, worktreePath, baseBranch, sessionId)
  },

  openDetachedPreview: (input: DetachedPreviewWindowInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_DETACHED_PREVIEW, input) as Promise<string | null>
  },

  getDetachedPreviewData: (previewId: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_DETACHED_PREVIEW_DATA, previewId) as Promise<DetachedPreviewWindowData | null>
  },

  connectBrowserGuestHost: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CONNECT_BROWSER_GUEST_HOST),
  bindBrowserGuest: (claim: import('@profer/shared').BrowserGuestClaim) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.BIND_BROWSER_GUEST, claim),
  getBrowserGuests: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_BROWSER_GUESTS),
  onBrowserGuestsChanged: (callback: (requests: import('@profer/shared').BrowserGuestRequest[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, requests: import('@profer/shared').BrowserGuestRequest[]) => callback(requests)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_GUESTS_CHANGED, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_GUESTS_CHANGED, listener)
  },
  setBrowserGuestVisibility: (pages: import('@profer/shared').BrowserGuestVisibility[]) => ipcRenderer.send(AGENT_IPC_CHANNELS.SET_BROWSER_GUEST_VISIBILITY, pages),
  onBrowserGuestFocused: (callback: (page: import('@profer/shared').BrowserGuestFocusEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, page: import('@profer/shared').BrowserGuestFocusEvent) => callback(page)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_GUEST_FOCUSED, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_GUEST_FOCUSED, listener)
  },
  setBrowserShortcutContext: (context: import('@profer/shared').BrowserShortcutContext) => ipcRenderer.send(AGENT_IPC_CHANNELS.SET_BROWSER_SHORTCUT_CONTEXT, context),
  onBrowserShortcut: (callback: (event: import('@profer/shared').BrowserShortcutEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, input: import('@profer/shared').BrowserShortcutEvent) => callback(input)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_SHORTCUT, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_SHORTCUT, listener)
  },
  openAgentBrowser: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_BROWSER, sessionId)
  },
  setAgentBrowserForeground: (sessionId: string | null) => {
    ipcRenderer.send(AGENT_IPC_CHANNELS.SET_BROWSER_FOREGROUND, sessionId)
  },
  listAgentBrowserTabs: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_BROWSER_TABS, sessionId),
  createAgentBrowserTab: (input: import('@profer/shared').BrowserCreateTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_BROWSER_TAB, input),
  setAgentBrowserManualControl: (input: import('@profer/shared').BrowserManualControlInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_BROWSER_MANUAL_CONTROL, input),
  selectAgentBrowserTab: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.SELECT_BROWSER_TAB, input),
  closeAgentBrowserTab: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLOSE_BROWSER_TAB, input),
  getAgentBrowserState: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_BROWSER_STATE, sessionId)
  },
  navigateAgentBrowser: (input: import('@profer/shared').BrowserNavigateInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.NAVIGATE_BROWSER, input)
  },
  goBackAgentBrowser: (sessionId: string, tabId?: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GO_BACK_BROWSER, sessionId, tabId),
  goForwardAgentBrowser: (sessionId: string, tabId?: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GO_FORWARD_BROWSER, sessionId, tabId),
  reloadAgentBrowser: (sessionId: string, tabId?: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.RELOAD_BROWSER, sessionId, tabId),
  stopBrowserPage: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_BROWSER_PAGE, input),
  findBrowserPage: (input: import('@profer/shared').BrowserTabInput & import('@profer/shared').BrowserFindInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.FIND_BROWSER_PAGE, input),
  clearBrowserFind: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_BROWSER_FIND, input),
  respondBrowserDialog: (input: import('@profer/shared').BrowserTabInput & import('@profer/shared').BrowserDialogResponse) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESPOND_BROWSER_DIALOG, input),
  translateAgentBrowser: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.TRANSLATE_BROWSER, input),
  pasteAgentBrowserClipboard: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.PASTE_BROWSER_CLIPBOARD, input),
  openBrowserInSystemBrowser: (input: import('@profer/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_BROWSER_IN_SYSTEM, input),
  onAgentBrowserDownloadStatus: (callback: (event: import('@profer/shared').BrowserDownloadEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: import('@profer/shared').BrowserDownloadEvent) => callback(payload)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_DOWNLOAD_STATUS, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_DOWNLOAD_STATUS, listener)
  },
  onAgentBrowserLocalFileSelection: (
    callback: (event: import('@profer/shared').BrowserLocalFileSelectionEvent) => void,
  ) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: import('@profer/shared').BrowserLocalFileSelectionEvent) => callback(payload)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_LOCAL_FILE_SELECTION, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_LOCAL_FILE_SELECTION, listener)
  },
  hideAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.HIDE_BROWSER, sessionId),
  openFileInBrowser: (input: {
    sessionId: string
    filePath: string
    theme?: 'light' | 'dark'
    tokens?: import('@profer/shared').OfvThemeTokens
    access?: import('@profer/shared').FileAccessOptions
  }) =>
    ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FILE_IN_BROWSER, input),
  closeAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLOSE_BROWSER, sessionId),
  refreshBrowserPreviewTheme: (input: {
    theme: 'light' | 'dark'
    tokens?: import('@profer/shared').OfvThemeTokens
  }) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REFRESH_BROWSER_PREVIEW_THEME, input),
  setAgentBrowserZoom: (input: import('@profer/shared').BrowserTabInput & { zoomFactor: number }) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_BROWSER_ZOOM, input),
  onAgentBrowserStateChanged: (callback: (state: import('@profer/shared').BrowserViewState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import('@profer/shared').BrowserViewState) => callback(state)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_STATE_CHANGED, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_STATE_CHANGED, listener)
  },
  getBrowserStartPage: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_BROWSER_START_PAGE),
  addBrowserBookmark: (input: import('@profer/shared').BrowserAddBookmarkInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.ADD_BROWSER_BOOKMARK, input),
  removeBrowserBookmark: (id: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REMOVE_BROWSER_BOOKMARK, id),
  updateBrowserHomeUrl: (url: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_BROWSER_HOME_URL, url),
  clearBrowserHistory: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_BROWSER_HISTORY),

  // 通用工具
  openExternal: (url: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url)
  },

  // 窗口控制
  windowMinimize: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE)
  },

  windowMaximize: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE)
  },

  windowClose: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE)
  },

  /** macOS 27+ 自绘标题栏原生拖动回归的兜底开关（渲染进程据此接管拖动） */
  needsJsWindowDrag:
    process.platform === 'darwin' &&
    Number.parseInt(process.getSystemVersion().split('.')[0] ?? '0', 10) >= 27,

  windowDragStart: () => {
    ipcRenderer.send(IPC_CHANNELS.WINDOW_DRAG_START)
  },

  windowDragEnd: () => {
    ipcRenderer.send(IPC_CHANNELS.WINDOW_DRAG_END)
  },

  windowIsMaximized: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED)
  },

  windowIsFullScreen: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FULL_SCREEN)
  },

  onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isFullScreen: boolean): void => callback(isFullScreen)
    ipcRenderer.on(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, handler)
  },

  onWindowMaximizeChanged: (callback: (isMaximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isMaximized: boolean): void => callback(isMaximized)
    ipcRenderer.on(IPC_CHANNELS.WINDOW_MAXIMIZE_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_MAXIMIZE_CHANGED, handler)
  },

  onWindowResize: (callback: () => void) => {
    const handler = (): void => callback()
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  },

  reportWindowSessions: (sessions: import('@profer/shared').AppWindowSession[]) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_REPORT_SESSIONS, sessions),
  focusSessionWindow: (session, intentId, focusOther) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_FOCUS_SESSION, session, intentId, focusOther),
  onWindowSessionNavigation: callback => listenForWindowMove(IPC_CHANNELS.WINDOW_SESSION_NAVIGATION, callback),
  moveSessionToThisWindow: session => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MOVE_SESSION_HERE, session),
  onPrepareWindowSessionMove: callback => listenForWindowMove(IPC_CHANNELS.WINDOW_MOVE_PREPARE, callback),
  onAcceptWindowSessionMove: callback => listenForWindowMove(IPC_CHANNELS.WINDOW_MOVE_ACCEPT, callback),
  reportWindowPhase: (phase: 'app-ready' | 'target-meta-ready' | 'target-interactive') => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_REPORT_PHASE, phase),
  ackWindowTabHandoff: (handoffId: string) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_ACK_TAB_HANDOFF, handoffId),
  confirmWindowBootstrap: (handoffId?: string) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CONFIRM_BOOTSTRAP, handoffId),
  onWindowTabHandoff: (callback: (event: import('@profer/shared').WindowTabHandoffEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: import('@profer/shared').WindowTabHandoffEvent): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.WINDOW_TAB_HANDOFF, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_TAB_HANDOFF, listener) }
  },
  onAppWindowsChanged: (callback: (windows: import('@profer/shared').AppWindowSummary[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, windows: import('@profer/shared').AppWindowSummary[]): void => callback(windows)
    ipcRenderer.on(IPC_CHANNELS.WINDOW_APP_WINDOWS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_APP_WINDOWS_CHANGED, listener) }
  },
  getWindowBootstrap: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_GET_BOOTSTRAP)
  },

  openTabInNewWindow: (tab: import('@profer/shared').MainWindowTabPayload) => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_OPEN_TAB_IN_NEW_WINDOW, tab)
  },

  returnTabToMain: (tab: import('@profer/shared').MainWindowTabPayload) => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_RETURN_TO_MAIN, tab)
  },

  onReattachTab: (callback: (tab: import('@profer/shared').MainWindowTabPayload) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, tab: import('@profer/shared').MainWindowTabPayload): void => callback(tab)
    ipcRenderer.on(IPC_CHANNELS.WINDOW_REATTACH_TAB, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_REATTACH_TAB, listener) }
  },

  // 渠道管理
  listChannels: (options?: { localOnly?: boolean }) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.LIST, options)
  },
  getOfficialModelHealth: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_OFFICIAL_HEALTH)
  },

  createChannel: (input: ChannelCreateInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CREATE, input)
  },

  updateChannel: (id: string, input: ChannelUpdateInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.UPDATE, id, input)
  },

  deleteChannel: (id: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.DELETE, id)
  },

  decryptApiKey: (channelId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.DECRYPT_KEY, channelId)
  },

  testChannel: (channelId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.TEST, channelId)
  },

  testChannelDirect: (input: FetchModelsInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.TEST_DIRECT, input)
  },

  fetchModels: (input: FetchModelsInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.FETCH_MODELS, input)
  },

  cancelChannelRequest: (requestId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CANCEL_REQUEST, requestId)
  },

  getChannelPlanQuota: (channelId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_PLAN_QUOTA, channelId)
  },

  syncChannelsFromServer: (serverBaseUrl: string, accessToken: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.SYNC_FROM_SERVER, serverBaseUrl, accessToken)
  },

  getCommercialMode: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_COMMERCIAL_MODE)
  },

  getAccountCapabilities: (force?: boolean) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_ACCOUNT_CAPABILITIES, force)
  },

  getBuildTarget: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_BUILD_TARGET)
  },

  loginXaiOAuth: (input: import('@profer/shared').XaiOAuthLoginInput, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.XAI_LOGIN, input, scope)
  },
  cancelXaiOAuthLogin: () => ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.XAI_LOGIN_CANCEL),
  listXaiModels: () => ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.XAI_MODELS),
  loginCodexOAuth: (input: import('@profer/shared').CodexOAuthLoginInput, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CODEX_LOGIN, input, scope)
  },
  cancelCodexOAuthLogin: () => ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CODEX_LOGIN_CANCEL),
  listCodexModels: () => ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CODEX_MODELS),

  // 对话管理
  listConversations: (includeArchived?: boolean, sideChatSessionId?: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, includeArchived, sideChatSessionId)
  },

  /** 轻量归档计数（对话 + Agent 会话） */
  getArchivedCounts: () => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_ARCHIVED_COUNTS)
  },

  createSideChat: (sessionId: string) => invokeScopedCoreResource(CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, sessionId),

  createConversation: (title?: string, modelId?: string, channelId?: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.CREATE_CONVERSATION, title, modelId, channelId)
  },

  getConversationMessages: (id: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_MESSAGES, id)
  },

  getRecentMessages: (id: string, limit: number) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_RECENT_MESSAGES, id, limit)
  },

  updateConversationTitle: (id: string, title: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.UPDATE_TITLE, id, title)
  },

  autoTitleConversation: (input: { conversationId: string; channelId: string; modelId: string }) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.AUTO_TITLE, input)
  },

  regenerateConversationTitle: (id: string, channelId?: string, modelId?: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.REGENERATE_TITLE, id, channelId, modelId)
  },

  updateConversationModel: (id: string, modelId?: string, channelId?: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.UPDATE_MODEL, id, modelId, channelId)
  },

  deleteConversation: (id: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.DELETE_CONVERSATION, id)
  },

  togglePinConversation: (id: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.TOGGLE_PIN, id)
  },

  toggleArchiveConversation: (id: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.TOGGLE_ARCHIVE, id)
  },

  searchConversationMessages: (query: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.SEARCH_MESSAGES, query)
  },

  // 教程
  getTutorialContent: () => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_TUTORIAL_CONTENT)
  },

  createWelcomeConversation: () => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.CREATE_WELCOME_CONVERSATION)
  },

  getFrpGuideContent: () => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_FRP_GUIDE_CONTENT)
  },

  // 消息发送
  sendMessage: (input: ChatSendInput, scope?: CoreResourceScope) => {
    return invokeScopedCoreResourceAt(CHAT_IPC_CHANNELS.SEND_MESSAGE, scope, input)
  },
  submitChatRequest: (input: ChatSendInput, scope?: CoreResourceScope) => {
    return invokeScopedCoreResourceAt(CHAT_IPC_CHANNELS.SUBMIT_REQUEST, scope, input)
  },
  getChatRequestStatus: (input: import('@profer/shared').CoreChatRequestStatusInput, scope?: CoreResourceScope) => {
    return invokeScopedCoreResourceAt(CHAT_IPC_CHANNELS.REQUEST_STATUS, scope, input)
  },

  stopGeneration: (conversationId: string, runId?: string, scope?: CoreResourceScope) => {
    return invokeScopedCoreResourceAt(CHAT_IPC_CHANNELS.STOP_GENERATION, scope, conversationId, runId)
  },

  deleteMessage: (conversationId: string, messageId: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.DELETE_MESSAGE, conversationId, messageId)
  },

  truncateMessagesFrom: (
    conversationId: string,
    messageId: string,
    preserveFirstMessageAttachments = false,
  ) => {
    return invokeScopedCoreResource(
      CHAT_IPC_CHANNELS.TRUNCATE_MESSAGES_FROM,
      conversationId,
      messageId,
      preserveFirstMessageAttachments,
    )
  },

  getBranch: (conversationId: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_BRANCH, conversationId)
  },

  setActivePath: (conversationId: string, path: string[]) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.SET_ACTIVE_PATH, conversationId, path)
  },

  getBranchTree: (conversationId: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_BRANCH_TREE, conversationId)
  },

  forkBranchAt: (
    conversationId: string,
    anchorId: string,
    payload: {
      role: 'user'
      content: string
      attachments?: ChatMessage['attachments']
    },
  ) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.FORK_BRANCH_AT, conversationId, anchorId, payload)
  },

  getMessageContent: (conversationId: string, messageId: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GET_MESSAGE_CONTENT, conversationId, messageId)
  },

  updateContextDividers: (conversationId: string, dividers: string[]) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.UPDATE_CONTEXT_DIVIDERS, conversationId, dividers)
  },

  generateTitle: (input: GenerateTitleInput) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.GENERATE_TITLE, input)
  },

  // 附件管理
  saveAttachment: (input: AttachmentSaveInput, scope?: CoreResourceScope) => {
    return invokeScopedCoreResourceAt(CHAT_IPC_CHANNELS.SAVE_ATTACHMENT, scope, input)
  },

  readAttachment: (localPath: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.READ_ATTACHMENT, localPath)
  },

  copyImage: (localPath: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.COPY_IMAGE, localPath)
  },

  saveImageAs: (localPath: string, defaultFilename: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.SAVE_IMAGE_AS, localPath, defaultFilename)
  },

  saveResourceFileAs: (resourceRelativePath: string, defaultFilename: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.SAVE_RESOURCE_FILE_AS, resourceRelativePath, defaultFilename)
  },

  deleteAttachment: (localPath: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.DELETE_ATTACHMENT, localPath)
  },

  openFileDialog: () => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.OPEN_FILE_DIALOG)
  },

  extractAttachmentText: (localPath: string) => {
    return invokeScopedCoreResource(CHAT_IPC_CHANNELS.EXTRACT_ATTACHMENT_TEXT, localPath)
  },

  // 用户档案
  getUserProfile: () => {
    return invokeScopedCoreResource(USER_PROFILE_IPC_CHANNELS.GET)
  },

  updateUserProfile: (updates: Partial<UserProfile>) => {
    return invokeScopedCoreResource(USER_PROFILE_IPC_CHANNELS.UPDATE, updates)
  },

  getProfileAccessState: () => {
    return invokeScopedCoreResource(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE)
  },

  setProfileAccessPassword: (password: string | null) => {
    return invokeScopedCoreResource(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, password)
  },

  unlockUserProfile: (password: string) => {
    return invokeScopedCoreResource(USER_PROFILE_IPC_CHANNELS.UNLOCK, password)
  },

  // 皮肤管理
  getSkins: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.GET_SKINS),
  getSkinCss: (id: string) => ipcRenderer.invoke(SKIN_IPC_CHANNELS.GET_SKIN_CSS, id),
  getSkinPreview: (id: string) => ipcRenderer.invoke(SKIN_IPC_CHANNELS.GET_SKIN_PREVIEW, id),
  selectSkinZip: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.SELECT_ZIP),
  selectSkinFolder: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.SELECT_FOLDER),
  installSkinZip: (path: string, replace = false) => ipcRenderer.invoke(SKIN_IPC_CHANNELS.INSTALL_ZIP, path, replace),
  installSkinFolder: (path: string, replace = false) => ipcRenderer.invoke(SKIN_IPC_CHANNELS.INSTALL_FOLDER, path, replace),
  deleteUserSkin: (id: string) => ipcRenderer.invoke(SKIN_IPC_CHANNELS.DELETE_USER_SKIN, id),
  openUserSkinsFolder: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.OPEN_USER_FOLDER),
  openSkinTemplateFolder: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.OPEN_TEMPLATE_FOLDER),
  refreshSkins: () => ipcRenderer.invoke(SKIN_IPC_CHANNELS.REFRESH),

  // 第三方插件管理
  setPluginCredential: (pluginId, id, secret) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.SET_CREDENTIAL, pluginId, id, secret),
  authorizePlugin: (pluginId) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.AUTHORIZE, pluginId),
  revokePluginPermissions: (pluginId) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.REVOKE, pluginId),
  activatePluginPage: (pluginId, pageId, reference, placement) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.ACTIVATE, pluginId, pageId, reference, placement),
  getPluginRouting: (key) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.ROUTING_GET, key),
  setPluginRouting: (key, pluginId) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.ROUTING_SET, key, pluginId),
  onPluginRoutingChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: { key: string; state: ProferPluginRoutingState }): void => callback(value)
    ipcRenderer.on(PROFER_PLUGIN_IPC_CHANNELS.ROUTING_CHANGED, listener)
    return () => { ipcRenderer.removeListener(PROFER_PLUGIN_IPC_CHANNELS.ROUTING_CHANGED, listener) }
  },
  listPlugins: () => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.LIST),
  selectPluginPackage: (kind: 'zip' | 'folder') => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.SELECT_PACKAGE, kind),
  installPlugin: (sourcePath: string, replace = false) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.INSTALL, sourcePath, replace),
  setPluginEnabled: (pluginId: string, enabled: boolean) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.SET_ENABLED, pluginId, enabled),
  removePlugin: (pluginId: string) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.REMOVE, pluginId),
  openPluginsFolder: () => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.OPEN_FOLDER),
  setPluginViewLayout: (layout: ProferPluginViewLayout) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.SET_VIEW_LAYOUT, layout),
  getPluginPageIcon: (pluginId: string, pageId: string) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.READ_PAGE_ICON, pluginId, pageId),
  setPluginPagePlacement: (pluginId: string, pageId: string, preference: ProferPluginPagePlacementPreference | null) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.SET_PAGE_PLACEMENT, pluginId, pageId, preference),
  hidePluginView: (pluginId: string, pageId: string, instance?: ProferPluginViewInstance) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.HIDE_VIEW, pluginId, pageId, instance),
  closePluginView: (pluginId: string, pageId: string, instance?: ProferPluginViewInstance) => ipcRenderer.invoke(PROFER_PLUGIN_IPC_CHANNELS.CLOSE_VIEW, pluginId, pageId, instance),
  onPluginsChanged: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(PROFER_PLUGIN_IPC_CHANNELS.CHANGED, listener)
    return () => ipcRenderer.removeListener(PROFER_PLUGIN_IPC_CHANNELS.CHANGED, listener)
  },

  getCoreConnectionState: () => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.STATE),
  setCoreSharing: enabled => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.SET_SHARING, enabled),
  createCoreInvitation: (ttlSeconds, bindingTtlSeconds) => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.INVITE, ttlSeconds, bindingTtlSeconds),
  revokeCoreBinding: id => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.REVOKE, id),
  pairAndSelectCoreInvitation: (invitation, tunnelUrl) => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.PAIR_AND_SELECT, invitation, tunnelUrl),
  pairCoreInvitation: (invitation, tunnelUrl) => ipcRenderer.invoke(CORE_CONNECTION_IPC_CHANNELS.PAIR, invitation, tunnelUrl),
  listCoreTargets: () => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.LIST),
  getCoreCatalogCache: () => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.CATALOG_CACHE),
  listCoreChannels: () => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.CHANNELS),
  createCoreChannel: input => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.CREATE_CHANNEL, input),
  updateCoreChannel: (id, input) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.UPDATE_CHANNEL, id, input),
  deleteCoreChannel: id => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.DELETE_CHANNEL, id),
  fetchCoreChannelModels: input => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.FETCH_MODELS, input),
  testCoreChannel: input => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.TEST_CHANNEL, input),
  testCoreTarget: (input) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.TEST, input),
  addCoreTarget: (input) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.ADD, input),
  updateCoreTarget: (id, input) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.UPDATE, id, input),
  saveCoreEndpoint: (id, input) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.SAVE_ENDPOINT, id, input),
  selectCoreEndpoint: (id, endpointId) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.SELECT_ENDPOINT, id, endpointId),
  testCoreEndpoint: (id, endpointId) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.TEST_ENDPOINT, id, endpointId),
  removeCoreEndpoint: (id, endpointId) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.REMOVE_ENDPOINT, id, endpointId),
  selectCoreTarget: (id) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.SELECT, id),
  listEnvironments: () => ipcRenderer.invoke(EXECUTION_ENVIRONMENT_IPC_CHANNELS.LIST),
  createEnvironment: (input) => ipcRenderer.invoke(EXECUTION_ENVIRONMENT_IPC_CHANNELS.CREATE, input),
  updateEnvironment: (input) => ipcRenderer.invoke(EXECUTION_ENVIRONMENT_IPC_CHANNELS.UPDATE, input),
  deleteEnvironment: (id) => ipcRenderer.invoke(EXECUTION_ENVIRONMENT_IPC_CHANNELS.DELETE, id),
  openEnvironment: (id) => ipcRenderer.invoke(EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN, id),
  removeCoreTarget: (id) => ipcRenderer.invoke(CORE_TARGET_IPC_CHANNELS.REMOVE, id),
  onCoreChatSnapshot: callback => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: import('../types').CoreChatSnapshot): void => {
      if (resourceTarget?.targetId !== snapshot.targetId || resourceTarget.generation !== snapshot.generation) return
      callback(snapshot)
    }
    ipcRenderer.on('core-chat:snapshot', listener)
    return () => { ipcRenderer.removeListener('core-chat:snapshot', listener) }
  },
  onCoreTargetChanged: callback => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: import('../types').CoreTargetsSnapshot): void => callback(snapshot)
    ipcRenderer.on('core-target:changed', listener)
    return () => ipcRenderer.removeListener('core-target:changed', listener)
  },

  // 桌面操作状态
  getComputerStatus: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.STATUS),
  openComputerPermissionSettings: (kind) => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.OPEN_SETTINGS, kind),
  selectComputerDriver: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.SELECT_DRIVER),
  resetComputerDriver: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.RESET_DRIVER),
  resetComputerSetup: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.RESET_SETUP),
  disconnectComputer: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.DISCONNECT),
  testComputer: () => ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.TEST),

  // 应用设置
  notifyRendererReady: () => { ipcRenderer.send(SETTINGS_IPC_CHANNELS.RENDERER_READY) },
  getSettings: () => {
    // 启动时去重：多个初始化组件同时调用 getSettings()，共享同一个 Promise
    if (!_settingsPromise) {
      _settingsPromise = ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET) as Promise<AppSettings>
      _settingsPromise.finally(() => {
        _settingsPromise = null
      })
    }
    return _settingsPromise
  },

  updateSettings: (updates: Partial<AppSettings>) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.UPDATE, updates)
  },

  updateSettingsSync: (updates: Partial<AppSettings>) => {
    return ipcRenderer.sendSync(SETTINGS_IPC_CHANNELS.UPDATE_SYNC, updates)
  },

  onDeveloperSettingsChanged: (callback: (settings: DeveloperSettingsSnapshot) => void) => {
    const listener = (_: unknown, settings: DeveloperSettingsSnapshot): void => callback(settings)
    ipcRenderer.on(SETTINGS_IPC_CHANNELS.ON_DEVELOPER_SETTINGS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_IPC_CHANNELS.ON_DEVELOPER_SETTINGS_CHANGED, listener) }
  },

  getRemotePairingQr: () => ipcRenderer.invoke('remote:pairing-qr'),
  getRemotePairingAudit: () => ipcRenderer.invoke('remote:pairing-audit'),
  getRemoteBindings: () => ipcRenderer.invoke('remote:bindings'),
  revokeRemoteBinding: (id) => ipcRenderer.invoke('remote:revoke', id),
  remoteFrp: (action, input) => ipcRenderer.invoke('remote:frp', action, input),
  getPocketModeStatus: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET_POCKET_MODE_STATUS) as Promise<PocketModeStatus>
  },

  setPocketModeEnabled: (enabled: boolean) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.SET_POCKET_MODE_ENABLED, enabled) as Promise<PocketModeStatus>
  },
  setPocketModePort: (port: number) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.SET_POCKET_MODE_PORT, port) as Promise<PocketModeStatus>
  },
  setPocketPublicEndpoint: (input) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.SET_POCKET_PUBLIC_ENDPOINT, input) as Promise<PocketModeStatus>
  },
  getProferApkQr: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET_APK_QR) as Promise<{ url: string; dataUrl: string; fileName: string }>
  },

  getSystemTheme: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET_SYSTEM_THEME)
  },

  getAutoLaunch: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET_AUTO_LAUNCH)
  },

  setAutoLaunch: (enabled: boolean) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.SET_AUTO_LAUNCH, enabled)
  },

  onSystemThemeChanged: (callback: (isDark: boolean) => void) => {
    const listener = (_: unknown, isDark: boolean): void => callback(isDark)
    ipcRenderer.on(SETTINGS_IPC_CHANNELS.ON_SYSTEM_THEME_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_IPC_CHANNELS.ON_SYSTEM_THEME_CHANGED, listener) }
  },

  onThemeSettingsChanged: (callback: (payload: { themeMode: string; themeStyle: string; interfaceVariant?: string }) => void) => {
    const listener = (_: unknown, payload: { themeMode: string; themeStyle: string; interfaceVariant?: string }): void => callback(payload)
    ipcRenderer.on(SETTINGS_IPC_CHANNELS.ON_THEME_SETTINGS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_IPC_CHANNELS.ON_THEME_SETTINGS_CHANGED, listener) }
  },

  onSkinsChanged: (callback: (payload: { deletedId: string | null }) => void) => {
    const listener = (_: unknown, payload: { deletedId: string | null }): void => callback(payload)
    ipcRenderer.on(SKIN_IPC_CHANNELS.ON_SKINS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SKIN_IPC_CHANNELS.ON_SKINS_CHANGED, listener) }
  },

  // 自定义通知音效
  addCustomNotificationSound: (sourcePath: string, label: string) => {
    return ipcRenderer.invoke(NOTIFICATION_SOUND_IPC_CHANNELS.ADD, sourcePath, label)
  },
  removeCustomNotificationSound: (id: string) => {
    return ipcRenderer.invoke(NOTIFICATION_SOUND_IPC_CHANNELS.REMOVE, id)
  },
  getCustomSoundUrl: (fileName: string) => {
    return ipcRenderer.invoke(NOTIFICATION_SOUND_IPC_CHANNELS.GET_URL, fileName)
  },

  // 桌面通知（通过主进程弹出原生 Notification，Windows 点击可靠）
  showDesktopNotification: (title: string, body: string) => {
    return ipcRenderer.invoke(DESKTOP_NOTIFICATION_IPC_CHANNELS.SHOW, { title, body })
  },
  onDesktopNotificationClicked: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on(DESKTOP_NOTIFICATION_IPC_CHANNELS.CLICKED, listener)
    return () => { ipcRenderer.removeListener(DESKTOP_NOTIFICATION_IPC_CHANNELS.CLICKED, listener) }
  },

  // Scratch Pad 持久化
  loadScratchPad: () => {
    return ipcRenderer.invoke(SCRATCH_PAD_IPC_CHANNELS.LOAD)
  },

  saveScratchPad: (content: string) => {
    return ipcRenderer.invoke(SCRATCH_PAD_IPC_CHANNELS.SAVE, content)
  },

  saveScratchPadSync: (content: string) => {
    return ipcRenderer.sendSync(SCRATCH_PAD_IPC_CHANNELS.SAVE_SYNC, content)
  },

  exportScratchPad: (markdown: string, dirPath: string, filename: string) => {
    return ipcRenderer.invoke(SCRATCH_PAD_IPC_CHANNELS.EXPORT, markdown, dirPath, filename)
  },

  chooseExportPath: (defaultName: string) => {
    return ipcRenderer.invoke(SCRATCH_PAD_IPC_CHANNELS.CHOOSE_EXPORT_PATH, defaultName)
  },

  // 应用图标切换
  setAppIcon: (variantId: string) => {
    return ipcRenderer.invoke(APP_ICON_IPC_CHANNELS.SET, variantId)
  },

  // Dock/Launcher 角标
  setDockBadgeCount: (count: number) => {
    return ipcRenderer.invoke(DOCK_BADGE_IPC_CHANNELS.SET_COUNT, count)
  },

  // 环境检测
  checkEnvironment: () => {
    return ipcRenderer.invoke(ENVIRONMENT_IPC_CHANNELS.CHECK)
  },

  // 第三方安装包（Git / Node.js）
  fetchInstallerManifest: () => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.MANIFEST)
  },
  downloadInstaller: (req: InstallerDownloadRequest) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.DOWNLOAD, req)
  },
  cancelInstallerDownload: (key: string) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.CANCEL, key)
  },
  launchInstaller: (filePath: string) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.LAUNCH, filePath)
  },
  onInstallerProgress: (callback: (payload: InstallerProgressPayload) => void) => {
    const listener = (_: unknown, payload: InstallerProgressPayload) => callback(payload)
    ipcRenderer.on(INSTALLER_IPC_CHANNELS.PROGRESS, listener)
    return () => ipcRenderer.off(INSTALLER_IPC_CHANNELS.PROGRESS, listener)
  },

  // 代理配置
  getProxySettings: () => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.GET_SETTINGS)
  },

  updateProxySettings: (config: ProxyConfig) => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.UPDATE_SETTINGS, config)
  },

  detectSystemProxy: () => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.DETECT_SYSTEM)
  },

  // 流式事件订阅
  onStreamChunk: (callback: (event: StreamChunkEvent) => void) => {
    const listener = (_: unknown, event: StreamChunkEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_CHUNK, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_CHUNK, listener) }
  },

  onStreamReasoning: (callback: (event: StreamReasoningEvent) => void) => {
    const listener = (_: unknown, event: StreamReasoningEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_REASONING, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_REASONING, listener) }
  },

  onStreamComplete: (callback: (event: StreamCompleteEvent) => void) => {
    const listener = (_: unknown, event: StreamCompleteEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_COMPLETE, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_COMPLETE, listener) }
  },

  onStreamError: (callback: (event: StreamErrorEvent) => void) => {
    const listener = (_: unknown, event: StreamErrorEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_ERROR, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_ERROR, listener) }
  },

  onStreamToolActivity: (callback: (event: StreamToolActivityEvent) => void) => {
    const listener = (_: unknown, event: StreamToolActivityEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_TOOL_ACTIVITY, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_TOOL_ACTIVITY, listener) }
  },

  onStreamUser: (callback: (event: StreamUserEvent) => void) => {
    const listener = (_: unknown, event: StreamUserEvent): void => callback(event)
    ipcRenderer.on(CHAT_IPC_CHANNELS.STREAM_USER, listener)
    return () => { ipcRenderer.removeListener(CHAT_IPC_CHANNELS.STREAM_USER, listener) }
  },

  // Agent 会话管理
  listAgentSessions: (includeArchived?: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_SESSIONS, includeArchived)
  },

  getSessionIndexStatus: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_INDEX_STATUS)
  },

  repairSessionIndex: (input: SessionIndexRepairInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REPAIR_SESSION_INDEX, input)
  },

  getAgentSessionMeta: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_META, id)
  },

  getTurnSuggestion: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_TURN_SUGGESTION, sessionId)
  },

  clearTurnSuggestion: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_TURN_SUGGESTION, sessionId)
  },

  createAgentSession: (title?: string, channelId?: string, workspaceId?: string, modelId?: string, presetId?: string, reuseWorkspaceSession?: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_SESSION, title, channelId, workspaceId, modelId, presetId, reuseWorkspaceSession)
  },

  createAgentHandoffSession: (sessionId: string) => {
    const request: AgentSessionHandoffRequest = { sessionId }
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.CREATE_HANDOFF_SESSION, request)
  },

  setQuoteableSelection: (enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_QUOTEABLE_SELECTION, enabled)
  },

  onAgentSideChatSelection: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.SIDE_CHAT_SELECTION_REQUEST, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.SIDE_CHAT_SELECTION_REQUEST, listener)
  },
  onAgentQuoteSelection: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.QUOTE_SELECTION_REQUEST, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.QUOTE_SELECTION_REQUEST, listener)
  },

  // Agent 预设
  listAgentPresets: (workspaceSlug?: string, includeInactiveGlobal?: boolean) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.LIST_PRESETS, workspaceSlug, includeInactiveGlobal)
  },
  listGlobalAgentPresets: () => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.LIST_GLOBAL_PRESETS),
  createGlobalAgentPreset: (input: AgentPresetCreateInput) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.CREATE_GLOBAL_PRESET, input),
  promoteWorkspacePresetToGlobal: (workspaceSlug: string, presetId: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy = true) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.PROMOTE_WORKSPACE_PRESET_TO_GLOBAL, workspaceSlug, presetId, targetWorkspaceSlugs, keepWorkspaceCopy),
  updateGlobalAgentPreset: (presetId: string, updates: AgentPresetUpdateInput) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.UPDATE_GLOBAL_PRESET, presetId, updates),
  getPresetReferenceReport: (reference: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.GET_REFERENCE_REPORT, reference),
  copyPresetToWorkspace: (reference: PresetReference, workspaceSlug: string, name?: string) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.COPY_TO_WORKSPACE, reference, workspaceSlug, name),
  deleteGlobalAgentPreset: (reference: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.DELETE_GLOBAL_PRESET, reference),
  setDefaultAgentPresetReference: (workspaceSlug: string, reference: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.SET_DEFAULT_REFERENCE, workspaceSlug, reference),
  enableGlobalPresetInWorkspace: (workspaceSlug: string, reference: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.ENABLE_GLOBAL_IN_WORKSPACE, workspaceSlug, reference),
  disableGlobalPresetInWorkspace: (workspaceSlug: string, reference: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.DISABLE_GLOBAL_IN_WORKSPACE, workspaceSlug, reference),
  rebindAndDisableGlobalPresetScope: (workspaceSlug: string, source: PresetReference, replacement?: PresetReference) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.REBIND_AND_DISABLE_GLOBAL_SCOPE, workspaceSlug, source, replacement),
  setWorkspacePresetEnabled: (workspaceSlug: string, presetId: string, enabled: boolean) => invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.SET_WORKSPACE_ENABLED, workspaceSlug, presetId, enabled),
  rebindAgentSessionPresetReference: (sessionId: string, reference: PresetReference, expectedRevision?: number) => ipcRenderer.invoke(AGENT_PRESET_IPC_CHANNELS.REBIND_SESSION_REFERENCE, sessionId, reference, expectedRevision),
  rebindAutomationPresetReference: (automationId: string, reference: PresetReference | null) => ipcRenderer.invoke(AGENT_PRESET_IPC_CHANNELS.REBIND_AUTOMATION_REFERENCE, automationId, reference),

  getDefaultAgentPreset: (workspaceSlug?: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.GET_DEFAULT_PRESET, workspaceSlug)
  },

  updateAgentSessionPreset: (sessionId: string, presetId: string, expectedRevision?: number) => {
    return ipcRenderer.invoke(AGENT_PRESET_IPC_CHANNELS.UPDATE_SESSION_PRESET, sessionId, presetId, expectedRevision)
  },

  setDefaultAgentPreset: (workspaceSlug: string, presetId: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.SET_DEFAULT_PRESET, workspaceSlug, presetId)
  },

  createAgentPreset: (workspaceSlug: string, input: AgentPresetCreateInput) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.CREATE_PRESET, workspaceSlug, input)
  },

  copyAgentPreset: (workspaceSlug: string, fromId: string, name?: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.COPY_PRESET, workspaceSlug, fromId, name)
  },

  updateAgentPreset: (workspaceSlug: string, presetId: string, updates: AgentPresetUpdateInput) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.UPDATE_PRESET, workspaceSlug, presetId, updates)
  },

  deleteAgentPreset: (workspaceSlug: string, presetId: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.DELETE_PRESET, workspaceSlug, presetId)
  },

  getOtherWorkspacePresets: (currentSlug: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.GET_OTHER_WORKSPACE_PRESETS, currentSlug)
  },

  importPresetFromWorkspace: (targetSlug: string, sourceSlug: string, presetId: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.IMPORT_PRESET_FROM_WORKSPACE, targetSlug, sourceSlug, presetId)
  },

  exportAgentPresets: (workspaceSlug: string, presetIds?: string[]) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.EXPORT_PRESETS, workspaceSlug, presetIds)
  },

  importAgentPresets: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_PRESET_IPC_CHANNELS.IMPORT_PRESETS, workspaceSlug)
  },

  ensureProjectDraftAgentSession: (workspaceId: string, channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ENSURE_PROJECT_DRAFT_SESSION, workspaceId, channelId, modelId)
  },

  getAgentSessionSDKMessages: (id: string, opts?: { tail?: number; turns?: number; before?: number }) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, id, opts)
  },

  resolveAgentSessionMessagePayload: (id: string, input: import('@profer/shared').CoreMessagePayloadInput) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD, id, input)
  },

  getAgentContextUsageSnapshot: (id: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_CONTEXT_USAGE_SNAPSHOT, id),

  getAgentNavigationIndex: (id: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_NAVIGATION_INDEX, id)
  },

  restoreActiveAgentStreams: (sessionIds?: readonly string[]) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.RESTORE_ACTIVE_STREAMS, sessionIds ? [...sessionIds] : undefined)
  },

  getAgentSessionActivity: (sessionId: string): Promise<boolean> => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_ACTIVITY, sessionId)
  },

  getAgentFilePreviewRevision: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FILE_PREVIEW_REVISION, filePath, access)
  },

  reportAgentFilePreview: (report: import('@profer/shared').AgentFilePreviewReport) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FILE_PREVIEW_REPORT, report)
  },

  reportAgentFilePreviewInspection: (result: import('@profer/shared').AgentFilePreviewInspectResult) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FILE_PREVIEW_INSPECTION_RESULT, result)
  },

  updateAgentSessionTitle: (id: string, title: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_TITLE, id, title)
  },

  regenerateAgentSessionTitle: (id: string, channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REGENERATE_TITLE, id, channelId, modelId)
  },

  updateAgentSessionModel: (id: string, channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_MODEL, id, channelId, modelId)
  },

  deleteAgentSession: (id: string, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_SESSION, id, scope)
  },

  hasAgentSessionPiForkEntry: (id: string, messageId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.HAS_PI_FORK_ENTRY, id, messageId)
  },

  migrateChatToAgent: (conversationId: string, agentSessionId: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.MIGRATE_CHAT_TO_AGENT, conversationId, agentSessionId)
  },

  togglePinAgentSession: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_PIN, id)
  },

  clearAgentCompletionState: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_COMPLETION_STATE, id)
  },

  setAgentCompletionState: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_COMPLETION_STATE, id)
  },

  updateAgentInterruptionState: (input: UpdateAgentInterruptStateInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_INTERRUPTION_STATE, input)
  },

  toggleArchiveAgentSession: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_ARCHIVE, id)
  },

  searchAgentSessionMessages: (query: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.SEARCH_MESSAGES, query)
  },

  searchAgentSessionReferences: (input: AgentSessionReferenceSearchInput) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.SEARCH_SESSION_REFERENCES, input)
  },

  moveAgentSessionToWorkspace: (input: MoveSessionToWorkspaceInput) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE, input)
  },

  listSessionProcesses: (input: ListSessionProcessesInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_SESSION_PROCESSES, input)
  },

  getSessionProcessCount: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_PROCESS_COUNT, sessionId)
  },

  killProcess: (input: KillProcessInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.KILL_PROCESS, input)
  },

  onRuntimeProcessesChanged: (callback: (data: { sessionId: string }) => void) => {
    const listener = (_: unknown, data: { sessionId: string }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.RUNTIME_PROCESSES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.RUNTIME_PROCESSES_CHANGED, listener) }
  },

  forkAgentSession: (input: ForkSessionInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FORK_SESSION, input)
  },

  prepareRewind: (input: import('@profer/shared').PrepareRewindPlanInput, scope?: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_PREPARE, input, scope),
  refineRewind: (input: import('@profer/shared').RefineRewindPlanInput, scope?: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_REFINE, input, scope),
  executeRewind: (input: import('@profer/shared').ExecuteRewindPlanInput, scope?: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_EXECUTE, input, scope),
  undoRewind: (input: import('@profer/shared').UndoRewindInput, scope?: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_UNDO, input, scope),
  listRewindRecoveries: (sessionId: string, scope: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_RECOVERIES, sessionId, scope),
  submitAfterRewind: (input: import('@profer/shared').SubmitAfterRewindInput, scope?: CoreResourceScope) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_SUBMIT, input, scope),
  rewindSession: (input: RewindSessionInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_SESSION, input),

  findOrphanSessions: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FIND_ORPHAN_SESSIONS)
  },

  generateAgentTitle: (input: AgentGenerateTitleInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GENERATE_TITLE, input)
  },

  sendAgentMessage: (input: AgentSendInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEND_MESSAGE, input)
  },

  stopAgent: (sessionId: string, runId?: string, scope?: CoreResourceScope): Promise<'stopped' | 'already_finished'> => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_AGENT, sessionId, runId, scope)
  },
  startGoal: (sessionId: string, goal: string, contract?: import('@profer/shared').AgentGoalContract) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.START_GOAL, sessionId, goal, contract),
  getGoal: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_GOAL, sessionId),
  updateGoal: (sessionId, patch) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_GOAL, sessionId, patch),
  getGoalHistory: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_GOAL_HISTORY, sessionId),
  listGoals: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_GOALS),
  getGoalOverview: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GOAL_OVERVIEW),
  listGoalProposals: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_GOAL_PROPOSALS),
  respondGoalProposal: (proposalId: string, accepted: boolean) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESPOND_GOAL_PROPOSAL, proposalId, accepted),
  pauseGoal: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.PAUSE_GOAL, sessionId),
  resumeGoal: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESUME_GOAL, sessionId),
  stopGoal: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_GOAL, sessionId),
  clearGoal: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_GOAL, sessionId),
  onGoalEvent: (callback: (event: import('@profer/shared').AgentGoalEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: import('@profer/shared').AgentGoalEvent) => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.GOAL_EVENT, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.GOAL_EVENT, listener)
  },

  // Agent 队列消息
  queueAgentMessage: (input: AgentQueueMessageInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.QUEUE_MESSAGE, input)
  },

  // Agent 后台任务管理
  listBackgroundCommands: (sessionId) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_BACKGROUND_COMMANDS, sessionId),
  onBackgroundCommandsChanged: (callback) => {
    const listener = (_: unknown, sessionId: string): void => callback(sessionId)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BACKGROUND_COMMANDS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BACKGROUND_COMMANDS_CHANGED, listener) }
  },

  getTaskOutput: (input: GetTaskOutputInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_TASK_OUTPUT, input)
  },

  getAgentRuntimeCapabilities: (runtime: import('@profer/shared').AgentRuntime) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_RUNTIME_CAPABILITIES, runtime)
  },

  stopTask: (input: StopTaskInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_TASK, input)
  },

  // Agent 工作区管理
  listAgentWorkspaces: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_WORKSPACES)
  },

  createAgentWorkspace: (name: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_WORKSPACE, name)
  },

  getGlobalExecutionPreferences: () => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_GLOBAL_EXECUTION_PREFERENCES),
  updateGlobalExecutionPreferences: (preferences: import('@profer/shared').ExecutionPreferences, expectedUpdatedAt: number) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_GLOBAL_EXECUTION_PREFERENCES, preferences, expectedUpdatedAt),
  updateAgentWorkspace: (id: string, updates: import('@profer/shared').AgentWorkspaceUpdate) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_WORKSPACE, id, updates)
  },

  deleteAgentWorkspace: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_WORKSPACE, id)
  },

  selectProjectFolder: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SELECT_PROJECT_FOLDER)
  },

  createProjectWorkspace: (input: ProjectWorkspaceTarget) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_PROJECT_WORKSPACE, input)
  },

  openProjectWorkspace: (input: ProjectWorkspaceTarget) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_PROJECT_WORKSPACE, input)
  },

  removeProjectWorkspace: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REMOVE_PROJECT_WORKSPACE, id)
  },

  relocateProjectWorkspace: (input: { id: string; rootPath: string }) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RELOCATE_PROJECT_WORKSPACE, input)
  },

  reorderAgentWorkspaces: (orderedIds: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REORDER_WORKSPACES, orderedIds)
  },

  onAgentWorkspacesChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.WORKSPACES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.WORKSPACES_CHANGED, listener) }
  },

  // 工作区能力（MCP + Skill）
  getWorkspaceCapabilities: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_CAPABILITIES, workspaceSlug)
  },

  listGlobalMcpServers: () => invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_GLOBAL_MCP),
  saveGlobalMcpServer: (definition, mode) => invokeScopedCoreResource(AGENT_IPC_CHANNELS.SAVE_GLOBAL_MCP, definition, mode),
  deleteGlobalMcpServer: (name) => invokeScopedCoreResource(AGENT_IPC_CHANNELS.DELETE_GLOBAL_MCP, name),
  listWorkspaceGlobalMcpServers: (workspaceSlug) => invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_WORKSPACE_GLOBAL_MCP, workspaceSlug),

  getWorkspaceMcpConfig: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_MCP_CONFIG, workspaceSlug)
  },

  saveWorkspaceMcpConfig: (workspaceSlug: string, config: WorkspaceMcpConfig) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.SAVE_MCP_CONFIG, workspaceSlug, config)
  },

  testMcpServer: (name: string, entry: import('@profer/shared').McpServerEntry, workspaceSlug?: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.TEST_MCP_SERVER, name, entry, workspaceSlug) as Promise<{ success: boolean; message: string; reason?: import('@profer/shared').McpProbeFailureReason; tools?: import('@profer/shared').McpToolSummary[] }>
  },

  restartMcpServer: (name: string, workspaceSlug?: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.RESTART_MCP_SERVER, name, workspaceSlug) as Promise<import('@profer/shared').McpServerRestartResult>
  },

  getMcpConnectionStatus: () => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_MCP_CONNECTION_STATUS) as Promise<import('@profer/shared').McpConnectionSnapshot[]>
  },

  getWorkspaceSkills: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_SKILLS, workspaceSlug)
  },

  getWorkspaceSkillsDir: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_SKILLS_DIR, workspaceSlug)
  },

  createWorkspaceSkill: (workspaceSlug: string, skillSlug: string, name: string, description: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.CREATE_SKILL, workspaceSlug, skillSlug, name, description, content)
  },
  promoteWorkspaceSkillToGlobal: (workspaceSlug: string, skillSlug: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy = true) => invokeScopedCoreResource(AGENT_IPC_CHANNELS.PROMOTE_SKILL_TO_GLOBAL, workspaceSlug, skillSlug, targetWorkspaceSlugs, keepWorkspaceCopy),

  deleteWorkspaceSkill: (workspaceSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.DELETE_SKILL, workspaceSlug, skillSlug)
  },

  toggleWorkspaceSkill: (workspaceSlug: string, skillSlug: string, enabled: boolean, sourceSkillId?: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.TOGGLE_SKILL, workspaceSlug, skillSlug, enabled, sourceSkillId)
  },

  getOtherWorkspaceSkills: (currentSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_OTHER_WORKSPACE_SKILLS, currentSlug)
  },

  getDefaultSkillSlugs: () => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_DEFAULT_SKILL_SLUGS)
  },

  importSkillFromWorkspace: (targetSlug: string, sourceSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.IMPORT_SKILL_FROM_WORKSPACE,
      targetSlug,
      sourceSlug,
      skillSlug,
    )
  },

  updateSkillFromSource: (targetSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.UPDATE_SKILL_FROM_SOURCE,
      targetSlug,
      skillSlug,
    )
  },

  readSkillContent: (workspaceSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.READ_SKILL_CONTENT,
      workspaceSlug,
      skillSlug,
    )
  },

  writeSkillContent: (workspaceSlug: string, skillSlug: string, content: string) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.WRITE_SKILL_CONTENT,
      workspaceSlug,
      skillSlug,
      content,
    )
  },

  readSkillCard: (workspaceSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.READ_SKILL_CARD,
      workspaceSlug,
      skillSlug,
    )
  },

  writeSkillCard: (workspaceSlug: string, skillSlug: string, patch: import('@profer/shared').SkillManifestPatch) => {
    return invokeScopedCoreResource(
      AGENT_IPC_CHANNELS.WRITE_SKILL_CARD,
      workspaceSlug,
      skillSlug,
      patch,
    )
  },

  resolveSkillCardReminder: (target: import('@profer/shared').SkillCardReminderTarget, decision: import('@profer/shared').SkillCardReminderDecision) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.RESOLVE_SKILL_CARD_REMINDER, target, decision)
  },

  listSkillFiles: (workspaceSlug: string, skillSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_SKILL_FILES, workspaceSlug, skillSlug)
  },

  readSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.READ_SKILL_FILE, workspaceSlug, skillSlug, relativePath)
  },

  writeSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.WRITE_SKILL_FILE, workspaceSlug, skillSlug, relativePath, content)
  },

  createSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory') => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.CREATE_SKILL_ENTRY, workspaceSlug, skillSlug, relativePath, type)
  },

  deleteSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.DELETE_SKILL_ENTRY, workspaceSlug, skillSlug, relativePath)
  },

  renameSkillEntry: (workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.RENAME_SKILL_ENTRY, workspaceSlug, skillSlug, fromRelative, toRelative)
  },

  onAgentStreamEvent: (callback: (event: AgentStreamEvent) => void) => {
    const listener = (_: unknown, event: AgentStreamEvent): void => callback(event)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_EVENT, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_EVENT, listener) }
  },

  onAgentSessionActivityInvalidated: (callback: (data: { sessionId: string }) => void) => {
    const listener = (_: unknown, data: { sessionId: string }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.SESSION_ACTIVITY_INVALIDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.SESSION_ACTIVITY_INVALIDATED, listener) }
  },

  onAgentSessionReleased: (callback: (sessionId: string) => void) => {
    const listener = (_: unknown, sessionId: string): void => callback(sessionId)
    ipcRenderer.on(AGENT_IPC_CHANNELS.SESSION_RELEASED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.SESSION_RELEASED, listener) }
  },

  onAgentStreamComplete: (callback: (data: AgentStreamCompletePayload) => void) => {
    const listener = (_: unknown, data: AgentStreamCompletePayload): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_COMPLETE, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_COMPLETE, listener) }
  },

  onAgentStreamError: (callback: (data: { sessionId: string; error: string }) => void) => {
    const listener = (_: unknown, data: { sessionId: string; error: string }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_ERROR, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_ERROR, listener) }
  },

  // 标题自动更新通知
  onAgentTitleUpdated: (callback: (data: { sessionId: string; title: string }) => void) => {
    const listener = (_: unknown, data: { sessionId: string; title: string }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.TITLE_UPDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.TITLE_UPDATED, listener) }
  },

  onAgentSessionUpdated: (callback: (data: { session: AgentSessionMeta }) => void) => {
    const listener = (_: unknown, data: { session: AgentSessionMeta }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.SESSION_UPDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.SESSION_UPDATED, listener) }
  },

  // Agent 权限系统
  respondPermission: (response: PermissionResponse) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.PERMISSION_RESPOND, response)
  },

  updateSessionPermissionMode: (sessionId: string, mode: ProferPermissionMode, expectedRevision?: number) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_PERMISSION_MODE, sessionId, mode, expectedRevision)
  },

  updateSessionCodexFastMode: (sessionId: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_CODEX_FAST_MODE, sessionId, enabled)
  },

  updateSessionOpenAIThinkingLevel: (sessionId: string, level: AgentThinkingLevel | null) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_OPENAI_THINKING, sessionId, level)
  },

  updateSessionAgentEffort: (sessionId: string, effort: AgentEffort | null) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_AGENT_EFFORT, sessionId, effort)
  },

  getPiReasoningCapability: (provider: ProviderType, modelId: string | undefined, baseUrl?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_PI_REASONING_CAPABILITY, provider, modelId, baseUrl)
  },

  updateSessionAgentRuntime: (sessionId: string, runtime: AgentRuntime) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_AGENT_RUNTIME, sessionId, runtime)
  },

  getWorkspaceMemorySummary: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_WORKSPACE_MEMORY_SUMMARY, workspaceSlug)
  },

  /** 获取工作区每日活跃会话数（用于热力图）。团队工作区返回空数组 */
  getWorkspaceHeatmapDaily: (workspaceId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_HEATMAP_DAILY, workspaceId) as Promise<Array<{ date: string; tokens: number }>>
  },

  readWorkspaceProfile: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.READ_WORKSPACE_PROFILE, workspaceSlug)
  },

  writeWorkspaceProfile: (workspaceSlug: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.WRITE_WORKSPACE_PROFILE, workspaceSlug, content)
  },

  listWorkspaceAutoMemoryFiles: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_WORKSPACE_AUTO_MEMORY_FILES, workspaceSlug)
  },

  readWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.READ_WORKSPACE_AUTO_MEMORY_FILE, workspaceSlug, relativePath)
  },

  writeWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AUTO_MEMORY_FILE, workspaceSlug, relativePath, content)
  },

  listWorkspaceMemoryArchiveFiles: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_WORKSPACE_MEMORY_ARCHIVE_FILES, workspaceSlug)
  },

  readWorkspaceMemoryArchiveFile: (workspaceSlug: string, relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.READ_WORKSPACE_MEMORY_ARCHIVE_FILE, workspaceSlug, relativePath)
  },

  writeWorkspaceMemoryArchiveFile: (workspaceSlug: string, relativePath: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.WRITE_WORKSPACE_MEMORY_ARCHIVE_FILE, workspaceSlug, relativePath, content)
  },

  searchMemoryArchive: (workspaceSlug: string, query: string, topK?: number) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.SEARCH_MEMORY_ARCHIVE, workspaceSlug, query, topK)
  },

  resolveMemoryWikilink: (workspaceSlug: string, name: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESOLVE_MEMORY_WIKILINK, workspaceSlug, name)
  },

  getMemoryBacklinks: (workspaceSlug: string, currentAbsolutePath: string, currentLinkName: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_MEMORY_BACKLINKS, workspaceSlug, currentAbsolutePath, currentLinkName)
  },

  getGlobalMemorySummary: () => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_GLOBAL_MEMORY_SUMMARY)
  },

  listGlobalMemoryFiles: () => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.LIST_GLOBAL_MEMORY_FILES)
  },

  readGlobalMemoryFile: (relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.READ_GLOBAL_MEMORY_FILE, relativePath)
  },

  writeGlobalMemoryFile: (relativePath: string, content: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.WRITE_GLOBAL_MEMORY_FILE, relativePath, content)
  },

  deleteGlobalMemoryFile: (relativePath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.DELETE_GLOBAL_MEMORY_FILE, relativePath)
  },

  searchGlobalMemory: (query: string, topK?: number) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.SEARCH_GLOBAL_MEMORY, query, topK)
  },

  // Chat 工具管理
  getChatTools: () => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.GET_ALL_TOOLS)
  },

  getChatToolCredentials: (toolId: string, provider?: string) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.GET_TOOL_CREDENTIALS, toolId, provider)
  },

  updateChatToolState: (toolId: string, state: ChatToolState, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.UPDATE_TOOL_STATE, toolId, state, scope)
  },

  updateChatToolCredentials: (toolId: string, credentials: Record<string, string>, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.UPDATE_TOOL_CREDENTIALS, toolId, credentials, scope)
  },

  createCustomChatTool: (meta: ChatToolMeta) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.CREATE_CUSTOM_TOOL, meta)
  },

  deleteCustomChatTool: (toolId: string) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.DELETE_CUSTOM_TOOL, toolId)
  },

  onCustomToolChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(CHAT_TOOL_IPC_CHANNELS.CUSTOM_TOOL_CHANGED, listener)
    return () => { ipcRenderer.removeListener(CHAT_TOOL_IPC_CHANNELS.CUSTOM_TOOL_CHANGED, listener) }
  },

  testChatTool: (toolId: string, scope?: CoreResourceScope) => {
    return ipcRenderer.invoke(CHAT_TOOL_IPC_CHANNELS.TEST_TOOL, toolId, scope)
  },

  // AskUserQuestion 交互式问答
  respondAskUser: (response: AskUserResponse) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ASK_USER_RESPOND, response)
  },

  // ExitPlanMode 计划审批
  respondExitPlanMode: (response: ExitPlanModeResponse) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.EXIT_PLAN_MODE_RESPOND, response)
  },

  // 待处理请求恢复
  getPendingRequests: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_PENDING_REQUESTS)
  },

  // ===== Project Graph =====
  getGraph: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_GRAPH, sessionId)
  },

  getGraphSummary: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_GRAPH_SUMMARY, sessionId)
  },

  appendGraphEvent: (sessionId: string, event: import('@profer/project-core').GraphEvent) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.APPEND_GRAPH_EVENT, sessionId, event)
  },

  runRetrospective: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RUN_RETROSPECTIVE, sessionId)
  },

  // 工作区文件变化通知
  onCapabilitiesChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED, listener) }
  },

  onWorkspaceFilesChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED, listener) }
  },

  // Agent 附件
  saveFilesToAgentSession: (input: AgentSaveFilesInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_FILES_TO_SESSION, input)
  },

  saveFilesToWorkspaceFiles: (input: AgentSaveWorkspaceFilesInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_FILES_TO_WORKSPACE, input)
  },

  getWorkspaceFilesPath: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_FILES_PATH, workspaceSlug)
  },

  openFolderDialog: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FOLDER_DIALOG)
  },

  attachDirectory: (input: AgentAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_DIRECTORY, input)
  },

  detachDirectory: (input: AgentAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_DIRECTORY, input)
  },

  attachFile: (input: AgentAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_FILE, input)
  },

  detachFile: (input: AgentAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_FILE, input)
  },

  attachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_DIRECTORY, input)
  },

  detachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_WORKSPACE_DIRECTORY, input)
  },

  attachWorkspaceFile: (input: WorkspaceAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_FILE, input)
  },

  detachWorkspaceFile: (input: WorkspaceAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_WORKSPACE_FILE, input)
  },

  getWorkspaceDirectories: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_DIRECTORIES, workspaceSlug)
  },

  getWorkspaceAttachedFiles: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_ATTACHED_FILES, workspaceSlug)
  },

  getWorktreeRepos: (workspaceSlug: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.GET_WORKTREE_REPOS, workspaceSlug)
  },

  addWorktreeRepo: (workspaceSlug: string, repo: import('@profer/shared').WorkspaceWorktreeRepo) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.ADD_WORKTREE_REPO, workspaceSlug, repo)
  },

  removeWorktreeRepo: (workspaceSlug: string, repoPath: string) => {
    return invokeScopedCoreResource(AGENT_IPC_CHANNELS.REMOVE_WORKTREE_REPO, workspaceSlug, repoPath)
  },

  // Agent 文件系统操作
  getAgentSessionPath: (workspaceId: string, sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_PATH, workspaceId, sessionId)
  },

  getAgentSessionStoragePath: (workspaceId: string, sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_STORAGE_PATH, workspaceId, sessionId)
  },

  listDirectory: (dirPath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_DIRECTORY, dirPath, access)
  },

  getCoreFileSystemOverview: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_OVERVIEW)
  },

  listCoreDirectories: (dirPath: string, includeFiles?: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_LIST, dirPath, includeFiles === true)
  },

  probeCoreDirectory: (dirPath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_PROBE, dirPath)
  },

  planCoreProject: (input: { basePath: string; projectName?: string }) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_PLAN, input)
  },

  createCoreDirectory: (input: { path: string }) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_CREATE_DIR, input)
  },

  getCoreSessionFileRoots: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_SESSION_FILE_ROOTS, sessionId)
  },

  listCoreSessionDirectory: (input: { sessionId: string; path: string }) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_SESSION_LIST_DIRECTORY, input)
  },

  coreFsOp: (input: import('@profer/shared').CoreFsOpInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_FS_OP, input)
  },

  coreSessionFsOp: (input: import('@profer/shared').CoreSessionFsOpInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CORE_SESSION_FS_OP, input)
  },

  deleteFile: (filePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_FILE, filePath)
  },

  moveToTrash: (filePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_TO_TRASH, filePath)
  },

  /** 打开文件夹选择对话框，递归读取所有文件 */
  selectAndUploadFolder: async (): Promise<Array<{ relativePath: string; data: Uint8Array; sourcePath?: string }> | null> => {
    return ipcRenderer.invoke('agent:select-and-upload-folder')
  },

  /** 递归读取目录中所有文件 */
  readDirectoryRecursive: (dirPath: string): Promise<Array<{ relativePath: string; data: Uint8Array }>> => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.READ_DIRECTORY_RECURSIVE, dirPath)
  },

  openFile: (filePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FILE, filePath)
  },

  writeClipboardPreview: (filename: string, content: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WRITE_CLIPBOARD_PREVIEW, filename, content)
  },

  systemOpenFile: (filePath: string, appName?: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_FILE, filePath, appName, access)
  },

  scanEditors: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.SCAN_EDITORS)
  },

  getDefaultAppForFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_DEFAULT_APP_FOR_FILE, filePath, access) as Promise<import('@profer/shared').DefaultAppInfo | null>
  },

  showInFolder: (filePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SHOW_IN_FOLDER, filePath)
  },

  /** 在系统文件管理器中显示文件（无工作区限制，支持候选基础目录） */
  showItemInFolder: (filePath: string, candidateBasePaths?: string[]): Promise<boolean> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SHOW_ITEM_IN_FOLDER, filePath, candidateBasePaths)
  },

  resolveAndReadFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-and-read', filePath, access) as Promise<{ resolvedPath: string; content: string } | null>
  },

  describePath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:describe-path', filePath, access) as Promise<{ kind: 'file' | 'directory' | 'missing' | 'denied' }>
  },

  writeTextFile: (filePath: string, content: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:write-text', filePath, content, access) as Promise<boolean>
  },

  resolveFilePath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-path', filePath, access) as Promise<import('@profer/shared').ResolvedFileUrl | null>
  },

  copyPreviewImage: (url: string) => {
    return ipcRenderer.invoke('file:copy-preview-image', url) as Promise<boolean>
  },

  savePreviewImageAs: (url: string, defaultFilename: string) => {
    return ipcRenderer.invoke('file:save-preview-image-as', url, defaultFilename) as Promise<boolean>
  },

  searchFileCandidate: (request: import('@profer/shared').FileSearchCandidateRequest) => {
    return ipcRenderer.invoke('file:search-candidate', request) as Promise<import('@profer/shared').FileSearchCandidateResult>
  },

  cancelFileSearch: (requestId: string) => {
    return ipcRenderer.invoke('file:cancel-search', requestId) as Promise<boolean>
  },

  resolveHtmlPreviewPath: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-html-preview-path', filePath, access) as Promise<import('@profer/shared').ResolvedFileUrl | null>
  },

  registerPreviewPath: (filePath: string) => {
    return ipcRenderer.invoke('file:register-preview-path', filePath) as Promise<string | null>
  },

  preparePdfPreview: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:prepare-pdf-preview', filePath, access) as Promise<{ tmpHtmlUrl: string } | null>
  },

  readBinaryBase64: (filePath: string, access?: import('@profer/shared').FileAccessOptions, maxSize?: number) => {
    return ipcRenderer.invoke('file:read-binary-base64', filePath, access, maxSize) as Promise<string | null>
  },

  docxToHtml: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:docx-to-html', filePath, access) as Promise<{ resolvedPath: string; html: string } | null>
  },

  officeToHtml: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:office-to-html', filePath, access) as Promise<import('@profer/shared').OfficePreviewResult | null>
  },

  screenshotCapture: (input: { html: string; isDark: boolean; width?: number; mode: 'clipboard' | 'file'; css?: string; themeClass?: string }) => {
    return ipcRenderer.invoke(IPC_CHANNELS.SCREENSHOT_CAPTURE, input) as Promise<{ success: boolean; message: string; filePath?: string }>
  },

  renameFile: (filePath: string, newName: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RENAME_FILE, filePath, newName)
  },

  moveFile: (filePath: string, targetDir: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_FILE, filePath, targetDir)
  },

  listAttachedDirectory: (dirPath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_ATTACHED_DIRECTORY, dirPath, access)
  },

  readAttachedFile: (filePath: string, sessionId?: string, workspaceSlug?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.READ_ATTACHED_FILE, filePath, sessionId, workspaceSlug)
  },

  showAttachedInFolder: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SHOW_ATTACHED_IN_FOLDER, filePath, access)
  },

  renameAttachedFile: (filePath: string, newName: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RENAME_ATTACHED_FILE, filePath, newName, access)
  },

  moveAttachedFile: (filePath: string, targetDir: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_ATTACHED_FILE, filePath, targetDir, access)
  },

  deleteAttachedFile: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_ATTACHED_FILE, filePath, access)
  },

  moveAttachedToTrash: (filePath: string, access?: import('@profer/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_ATTACHED_TO_TRASH, filePath, access)
  },

  checkPathsType: (paths: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CHECK_PATHS_TYPE, paths)
  },

  getPathForFile: (file: File) => {
    return webUtils.getPathForFile(file)
  },

  searchWorkspaceFiles: (rootPath: string, query: string, limit = 20, additionalPaths?: string[], sessionPaths?: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEARCH_WORKSPACE_FILES, rootPath, query, limit, additionalPaths, sessionPaths)
  },

  // 系统提示词管理
  getSystemPromptConfig: () => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.GET_CONFIG)
  },

  createSystemPrompt: (input: SystemPromptCreateInput) => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.CREATE, input)
  },

  updateSystemPrompt: (id: string, input: SystemPromptUpdateInput) => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.UPDATE, id, input)
  },

  deleteSystemPrompt: (id: string) => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.DELETE, id)
  },

  updateAppendSetting: (enabled: boolean) => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.UPDATE_APPEND_SETTING, enabled)
  },

  setDefaultPrompt: (id: string | null) => {
    return ipcRenderer.invoke(SYSTEM_PROMPT_IPC_CHANNELS.SET_DEFAULT, id)
  },

  // 自动更新
  updater: {
    checkForUpdates: () => ipcRenderer.invoke('updater:check'),
    getStatus: () => ipcRenderer.invoke('updater:get-status'),
    onStatusChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, status: Parameters<typeof callback>[0]): void => callback(status)
      ipcRenderer.on('updater:status-changed', listener)
      return () => { ipcRenderer.removeListener('updater:status-changed', listener) }
    },
    quitAndInstall: () => ipcRenderer.invoke('updater:quit-and-install'),
    getChangelog: () => ipcRenderer.invoke(CHANGELOG_IPC_CHANNELS.GET),
  },

  // GitHub Release
  getLatestRelease: () => {
    return ipcRenderer.invoke(GITHUB_RELEASE_IPC_CHANNELS.GET_LATEST_RELEASE)
  },

  listReleases: (options) => {
    return ipcRenderer.invoke(GITHUB_RELEASE_IPC_CHANNELS.LIST_RELEASES, options)
  },

  getReleaseByTag: (tag) => {
    return ipcRenderer.invoke(GITHUB_RELEASE_IPC_CHANNELS.GET_RELEASE_BY_TAG, tag)
  },

  // ===== Lark 用户云端能力 =====
  getLarkCliStatus: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.GET_STATUS),
  refreshLarkCliStatus: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.REFRESH_STATUS),
  installLarkCli: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.INSTALL_CLI),
  startLarkLogin: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.START_LOGIN),
  cancelLarkLogin: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.CANCEL_LOGIN),
  onLarkLoginEvent: (callback: (event: LarkLoginEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: LarkLoginEvent): void => callback(payload)
    ipcRenderer.on(LARK_IPC_CHANNELS.LOGIN_EVENT, listener)
    return () => { ipcRenderer.removeListener(LARK_IPC_CHANNELS.LOGIN_EVENT, listener) }
  },
  getLarkMcpStatus: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.GET_MCP_STATUS),
  saveLarkMcpCredentials: (input: LarkMcpCredentialsInput) => ipcRenderer.invoke(LARK_IPC_CHANNELS.SAVE_MCP_CREDENTIALS, input),
  enableLarkMcpForWorkspace: (workspaceSlug: string) => ipcRenderer.invoke(LARK_IPC_CHANNELS.ENABLE_MCP_FOR_WORKSPACE, workspaceSlug),
  disableLarkMcpForWorkspace: (workspaceSlug: string) => ipcRenderer.invoke(LARK_IPC_CHANNELS.DISABLE_MCP_FOR_WORKSPACE, workspaceSlug),
  startLarkMcpLogin: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.START_MCP_LOGIN),
  cancelLarkMcpLogin: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.CANCEL_MCP_LOGIN),
  testLarkMcpConnection: () => ipcRenderer.invoke(LARK_IPC_CHANNELS.TEST_MCP_CONNECTION),
  onLarkMcpLoginEvent: (callback: (event: LarkLoginEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: LarkLoginEvent): void => callback(payload)
    ipcRenderer.on(LARK_IPC_CHANNELS.MCP_LOGIN_EVENT, listener)
    return () => { ipcRenderer.removeListener(LARK_IPC_CHANNELS.MCP_LOGIN_EVENT, listener) }
  },

  // ===== 飞书集成 =====

  getFeishuConfig: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_CONFIG)
  },

  getDecryptedFeishuSecret: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_DECRYPTED_SECRET)
  },

  saveFeishuConfig: (input: FeishuConfigInput) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.SAVE_CONFIG, input)
  },

  testFeishuConnection: (appId: string, appSecret: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.TEST_CONNECTION, appId, appSecret)
  },

  startFeishuBridge: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.START_BRIDGE)
  },

  stopFeishuBridge: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.STOP_BRIDGE)
  },

  getFeishuStatus: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_STATUS)
  },

  listFeishuBindings: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.LIST_BINDINGS)
  },

  updateFeishuBinding: (input: FeishuUpdateBindingInput) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.UPDATE_BINDING, input)
  },

  removeFeishuBinding: (chatId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REMOVE_BINDING, chatId)
  },

  reportFeishuPresence: (report: FeishuPresenceReport) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REPORT_PRESENCE, report)
  },

  onFeishuStatusChanged: (callback: (state: FeishuBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: FeishuBridgeState): void => callback(state)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // --- 多 Bot v2 API ---

  getFeishuMultiConfig: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_MULTI_CONFIG)
  },

  saveFeishuBotConfig: (input: import('@profer/shared').FeishuBotConfigInput) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.SAVE_BOT_CONFIG, input)
  },

  getDecryptedFeishuBotSecret: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET, botId)
  },

  removeFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REMOVE_BOT, botId)
  },

  startFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.START_BOT, botId)
  },

  stopFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.STOP_BOT, botId)
  },

  getFeishuMultiStatus: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_MULTI_STATUS)
  },

  // --- 扫码注册 ---

  registerFeishuApp: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REGISTER_APP_START)
  },

  cancelFeishuRegistration: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REGISTER_APP_CANCEL)
  },

  onFeishuRegisterQrcode: (callback: (payload: import('@profer/shared').FeishuRegisterAppQRCode) => void) => {
    const listener = (_: unknown, payload: import('@profer/shared').FeishuRegisterAppQRCode) => callback(payload)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, listener) }
  },

  onFeishuRegisterStatus: (callback: (payload: import('@profer/shared').FeishuRegisterAppStatus) => void) => {
    const listener = (_: unknown, payload: import('@profer/shared').FeishuRegisterAppStatus) => callback(payload)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.REGISTER_APP_STATUS, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.REGISTER_APP_STATUS, listener) }
  },

  // ===== 微信集成 =====

  getWeChatConfig: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.GET_CONFIG)
  },

  startWeChatLogin: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.START_LOGIN)
  },

  logoutWeChat: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.LOGOUT)
  },

  startWeChatBridge: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.START_BRIDGE)
  },

  stopWeChatBridge: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.STOP_BRIDGE)
  },

  getWeChatStatus: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.GET_STATUS)
  },

  onWeChatStatusChanged: (callback: (state: WeChatBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: WeChatBridgeState): void => callback(state)
    ipcRenderer.on(WECHAT_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(WECHAT_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  listWeChatBindings: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.LIST_BINDINGS)
  },

  updateWeChatBinding: (input) => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.UPDATE_BINDING, input)
  },

  removeWeChatBinding: (chatId: string) => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.REMOVE_BINDING, chatId)
  },

  // ===== 钉钉集成 =====

  getDingTalkConfig: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_CONFIG)
  },

  getDecryptedDingTalkSecret: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_DECRYPTED_SECRET)
  },

  saveDingTalkConfig: (input: DingTalkConfigInput) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.SAVE_CONFIG, input)
  },

  testDingTalkConnection: (clientId: string, clientSecret: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.TEST_CONNECTION, clientId, clientSecret)
  },

  startDingTalkBridge: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.START_BRIDGE)
  },

  stopDingTalkBridge: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.STOP_BRIDGE)
  },

  getDingTalkStatus: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_STATUS)
  },

  onDingTalkStatusChanged: (callback: (state: DingTalkBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: DingTalkBridgeState): void => callback(state)
    ipcRenderer.on(DINGTALK_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(DINGTALK_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // --- 钉钉多 Bot v2 API ---

  getDingTalkMultiConfig: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_MULTI_CONFIG)
  },

  saveDingTalkBotConfig: (input: import('@profer/shared').DingTalkBotConfigInput) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.SAVE_BOT_CONFIG, input)
  },

  getDecryptedDingTalkBotSecret: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET, botId)
  },

  removeDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.REMOVE_BOT, botId)
  },

  startDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.START_BOT, botId)
  },

  stopDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.STOP_BOT, botId)
  },

  getDingTalkMultiStatus: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_MULTI_STATUS)
  },

  listDingTalkBindings: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.LIST_BINDINGS)
  },

  updateDingTalkBinding: (input) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.UPDATE_BINDING, input)
  },

  removeDingTalkBinding: (chatId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.REMOVE_BINDING, chatId)
  },

  onMenuCloseTab: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('menu:close-tab', listener)
    return () => { ipcRenderer.removeListener('menu:close-tab', listener) }
  },

  // ===== 快速任务窗口 =====

  submitQuickTask: (input: QuickTaskSubmitInput) => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.SUBMIT, input)
  },

  hideQuickTask: () => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.HIDE)
  },

  reregisterGlobalShortcuts: () => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.REREGISTER_GLOBAL_SHORTCUTS)
  },

  onQuickTaskFocus: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(QUICK_TASK_IPC_CHANNELS.FOCUS, listener)
    return () => { ipcRenderer.removeListener(QUICK_TASK_IPC_CHANNELS.FOCUS, listener) }
  },

  onQuickTaskOpenSession: (callback: (data: QuickTaskOpenSessionData) => void) => {
    const listener = (_: unknown, data: QuickTaskOpenSessionData): void => callback(data)
    ipcRenderer.on('quick-task:open-session', listener)
    return () => { ipcRenderer.removeListener('quick-task:open-session', listener) }
  },

  // ===== 语音输入 =====

  getVoiceDictationSettings: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.GET_SETTINGS)
  },

  updateVoiceDictationSettings: (updates: VoiceDictationSettingsUpdate) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.UPDATE_SETTINGS, updates)
  },

  testVoiceDictationConnection: (updates?: VoiceDictationSettingsUpdate) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.TEST_CONNECTION, updates)
  },

  toggleVoiceDictation: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.TOGGLE)
  },

  startVoiceDictation: (input: VoiceDictationStartInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.START, input)
  },

  sendVoiceDictationAudio: (input: VoiceDictationAudioChunkInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.SEND_AUDIO, input)
  },

  stopVoiceDictation: (input: VoiceDictationStopInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.STOP, input)
  },

  cancelVoiceDictation: (input: VoiceDictationStopInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.CANCEL, input)
  },

  commitVoiceDictation: (input: VoiceDictationCommitInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.COMMIT, input)
  },

  hideVoiceDictation: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.HIDE)
  },

  resizeVoiceDictation: (input: VoiceDictationResizeInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.RESIZE, input)
  },

  onVoiceDictationShown: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.SHOWN, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.SHOWN, listener) }
  },

  onVoiceDictationToggleStop: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.TOGGLE_STOP, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.TOGGLE_STOP, listener) }
  },

  onVoiceDictationTranscript: (callback: (event: VoiceDictationTranscriptEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationTranscriptEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.TRANSCRIPT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.TRANSCRIPT, listener) }
  },

  onVoiceDictationState: (callback: (event: VoiceDictationStateEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationStateEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.STATE, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.STATE, listener) }
  },

  onVoiceDictationInsertText: (callback: (data: { text: string }) => void) => {
    const listener = (_: unknown, data: { text: string }): void => callback(data)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.INSERT_TEXT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.INSERT_TEXT, listener) }
  },

  checkMicrophonePermission: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.CHECK_MIC_PERMISSION)
  },

  requestMicrophonePermission: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.REQUEST_MIC_PERMISSION)
  },

  onTrayOpenAgentSession: (callback: (data: TrayOpenAgentSessionData) => void) => {
    const listener = (_: unknown, data: TrayOpenAgentSessionData): void => callback(data)
    ipcRenderer.on(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, listener)
    return () => { ipcRenderer.removeListener(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, listener) }
  },

  onTrayCreateSession: (callback: (data: TrayCreateSessionData) => void) => {
    const listener = (_: unknown, data: TrayCreateSessionData): void => callback(data)
    ipcRenderer.on(TRAY_IPC_CHANNELS.CREATE_SESSION, listener)
    return () => { ipcRenderer.removeListener(TRAY_IPC_CHANNELS.CREATE_SESSION, listener) }
  },

  migrationGetExportPreview: (workspaceId: string) => {
    return invokeScopedCoreResource('migration:getExportPreview', workspaceId)
  },

  migrationGetShareExportPreview: () => {
    return invokeScopedCoreResource('migration:getShareExportPreview')
  },

  migrationExport: (options: unknown) => {
    return invokeScopedCoreResource('migration:export', options)
  },

  migrationExportV2: (options: unknown) => {
    return invokeScopedCoreResource('migration:exportV2', options)
  },

  migrationCancelExport: (taskId: string) => {
    return invokeScopedCoreResource('migration:cancelExport', taskId)
  },

  migrationParseImportFile: (filePath: string, passphrase?: string) => {
    return invokeScopedCoreResource('migration:parseImportFile', filePath, passphrase)
  },

  migrationInspectImportFile: (filePath: string) => {
    return invokeScopedCoreResource('migration:inspectImportFile', filePath)
  },

  onMigrationProgress: (callback: (progress: { taskId?: string; phase: string; percent: number; bytesWritten: number; totalBytes: number }) => void) => {
    const listener = (_: unknown, progress: Parameters<typeof callback>[0]): void => callback(progress)
    ipcRenderer.on('migration:progress', listener)
    return () => { ipcRenderer.removeListener('migration:progress', listener) }
  },

  migrationConfirmImport: (options: unknown) => {
    return invokeScopedCoreResource('migration:confirmImport', options)
  },

  migrationOpenFileDialog: () => {
    return ipcRenderer.invoke('migration:openFileDialog')
  },

  migrationSaveFileDialog: (mode: string) => {
    return ipcRenderer.invoke('migration:saveFileDialog', mode)
  },

  onMigrationOpenImportFile: (callback: (data: { filePath: string }) => void) => {
    const listener = (_: unknown, data: { filePath: string }): void => callback(data)
    ipcRenderer.on('migration:open-import-file', listener)
    return () => { ipcRenderer.removeListener('migration:open-import-file', listener) }
  },

  // ===== 存储管理 =====

  getStorageStats: () => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.GET_STATS)
  },

  cleanupStorage: (options: unknown) => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.CLEANUP, options)
  },

  cleanupTempStorage: () => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.CLEANUP_TEMP)
  },

  previewSessionCompaction: () => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_PREVIEW)
  },

  applySessionCompaction: () => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_APPLY)
  },
  previewCoreGc: () => {
    return invokeScopedCoreResource('core-domain:storage-gc-preview')
  },
  prepareCoreGc: () => {
    return invokeScopedCoreResource('core-domain:storage-gc-prepare')
  },
  purgeCoreGc: (revision: string, confirmation: 'permanent') => {
    return invokeScopedCoreResource('core-domain:storage-gc-purge', revision, confirmation)
  },

  resolveSessionMessageBlobs: (message: unknown) => {
    return invokeScopedCoreResource(STORAGE_IPC_CHANNELS.SESSION_RESOLVE_BLOBS, message)
  },

  migrationCancelImport: (tempDir: string) => {
    return ipcRenderer.invoke('migration:cancelImport', tempDir)
  },

  // ===== 任务 / 日程（Planning）=====
  openPlanningWindow: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.OPEN_WINDOW),
  listTodos: (input?: TodoListQuery & { workspaceId?: string }) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_TODOS, input),
  createTodo: (input: CreateTodoInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_TODO, input),
  openTodoSession: (todoId, sessionId) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.OPEN_TODO_SESSION, todoId, sessionId),
  startTodoAgent: (input: StartTodoAgentInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.START_TODO_AGENT, input),
  updateTodo: (input: UpdateTodoInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_TODO, input),
  deleteTodo: (id: string, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_TODO, id, workspaceId),
  listCalendarEvents: (input?: CalendarEventListQuery & { workspaceId?: string }) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_CALENDAR_EVENTS, input),
  createCalendarEvent: (input: CreateCalendarEventInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_CALENDAR_EVENT, input),
  updateCalendarEvent: (input: UpdateCalendarEventInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_CALENDAR_EVENT, input),
  deleteCalendarEvent: (id: string, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_CALENDAR_EVENT, id, workspaceId),
  listPlanningGroups: (scope: PlanningGroupScope, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_GROUPS, scope, workspaceId),
  createPlanningGroup: (input: CreatePlanningGroupInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_GROUP, input),
  updatePlanningGroup: (input: UpdatePlanningGroupInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_GROUP, input),
  deletePlanningGroup: (scope: PlanningGroupScope, id: string, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_GROUP, scope, id, workspaceId),
  listPlanningTags: (workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_TAGS, workspaceId),
  createPlanningTag: (input: CreatePlanningTagInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_TAG, input),
  updatePlanningTag: (input: UpdatePlanningTagInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_TAG, input),
  deletePlanningTag: (id: string, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_TAG, id, workspaceId),
  listActivePlanningReminders: (workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_ACTIVE_REMINDERS, workspaceId),
  acknowledgePlanningReminder: (id: string, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.ACKNOWLEDGE_REMINDER, id, workspaceId),
  snoozePlanningReminder: (input: SnoozePlanningReminderInput, workspaceId?: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.SNOOZE_REMINDER, input, workspaceId),
  onPlanningRemindersDue: (callback: (reminders: ActivePlanningReminder[]) => void) => {
    const listener = (_: unknown, reminders: ActivePlanningReminder[]): void => callback(reminders)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.REMINDER_DUE, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.REMINDER_DUE, listener) }
  },
  onPlanningChanged: (callback: (change: PlanningChange) => void) => {
    const listener = (_: unknown, change: PlanningChange): void => callback(change)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.CHANGED, listener) }
  },
  onPlanningAgentOperation: (callback: (operation: PlanningAgentOperation) => void) => {
    const listener = (_: unknown, operation: PlanningAgentOperation): void => callback(operation)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.AGENT_OPERATION, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.AGENT_OPERATION, listener) }
  },
  onTodoAgentSessionReady: (callback: (activation: TodoAgentSessionActivation) => void) => {
    const listener = (_: unknown, activation: TodoAgentSessionActivation): void => callback(activation)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.TODO_AGENT_SESSION_READY, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.TODO_AGENT_SESSION_READY, listener) }
  },

  // ===== 定时任务（Automation）=====
  automationMaintenance: (input: import('@profer/shared').AutomationMaintenanceInput) => ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.MAINTENANCE, input),
  listAutomations: () => ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.LIST),
  createAutomation: (input: CreateAutomationInput) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.CREATE, input),
  updateAutomation: (input: UpdateAutomationInput) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.UPDATE, input),
  deleteAutomation: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.DELETE, id),
  toggleAutomation: (id: string, active: boolean) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.TOGGLE, id, active),
  runAutomationNow: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.RUN_NOW, id),
  onAutomationChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AUTOMATION_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(AUTOMATION_IPC_CHANNELS.CHANGED, listener) }
  },
  // ===== 本地终端（命令行 Tab）=====
  createTerminal: (input: TerminalCreateInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.CREATE, input),
  writeTerminal: (input: TerminalInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.INPUT, input),
  resizeTerminal: (input: TerminalResizeInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.RESIZE, input),
  killTerminal: (terminalId: string) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.KILL, terminalId),
  getTerminalSnapshot: (terminalId: string) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.SNAPSHOT, terminalId),
  listTerminals: () => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.LIST),
  onTerminalOutput: (callback: (event: TerminalOutputEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: TerminalOutputEvent): void => callback(payload)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.OUTPUT, listener)
    return () => { ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.OUTPUT, listener) }
  },
  onTerminalExit: (callback: (event: TerminalExitEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: TerminalExitEvent): void => callback(payload)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.EXIT, listener)
    return () => { ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.EXIT, listener) }
  },

  listRecommendations: () => ipcRenderer.invoke(RECOMMENDATION_IPC_CHANNELS.LIST),
  refreshRecommendations: () => ipcRenderer.invoke(RECOMMENDATION_IPC_CHANNELS.REFRESH),
  respondToRecommendation: (input: import('@profer/shared').RecommendationFeedbackInput) => ipcRenderer.invoke(RECOMMENDATION_IPC_CHANNELS.FEEDBACK, input),
  onRecommendationsChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(RECOMMENDATION_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(RECOMMENDATION_IPC_CHANNELS.CHANGED, listener) }
  },

  // ===== 身份认证（Phase 1: 占位）=====
  auth: {
    getDeviceIdentity: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_DEVICE_IDENTITY),
    getUserIdentity: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_USER_IDENTITY),
    updateProfile: (updates: Record<string, unknown>) =>
      ipcRenderer.invoke(AUTH_IPC_CHANNELS.UPDATE_PROFILE, updates),
    login: (credentials: Record<string, unknown>) =>
      ipcRenderer.invoke(AUTH_IPC_CHANNELS.LOGIN, credentials),
    register: (credentials: { email: string; password: string; displayName: string; inviteCode?: string; otpToken?: string; emailOtp?: string }) =>
      ipcRenderer.invoke(AUTH_IPC_CHANNELS.REGISTER, credentials),
    getRegistrationOptions: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_REGISTRATION_OPTIONS),
    sendRegistrationOtp: (email: string) => ipcRenderer.invoke(AUTH_IPC_CHANNELS.SEND_REGISTRATION_OTP, email),
    verifyRegistrationOtp: (email: string, otpToken: string, code: string) =>
      ipcRenderer.invoke(AUTH_IPC_CHANNELS.VERIFY_REGISTRATION_OTP, email, otpToken, code),
    logout: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.LOGOUT),
    listDevices: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.LIST_DEVICES),
    revokeDevice: (slotId: string) => ipcRenderer.invoke(AUTH_IPC_CHANNELS.REVOKE_DEVICE, slotId),
    getAuthStatus: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_AUTH_STATUS),
    getServerInfo: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_SERVER_INFO),
    getTeamAuth: () => ipcRenderer.invoke(AUTH_IPC_CHANNELS.GET_TEAM_AUTH) as Promise<{ baseUrl: string; token: string } | null>,
  },

  // ===== 全局 Skill 体系 =====
  // ===== 全局 Skill 体系 =====
  globalSkill: {
    list: (workspaceSlug?: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.LIST, workspaceSlug),
    read: (skillId: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.READ, skillId),
    readCard: (skillId: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.READ_CARD, skillId),
    writeCard: (skillId: string, patch: import('@profer/shared').SkillManifestPatch) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.WRITE_CARD, skillId, patch),
    readWorkspaceCopy: (workspaceSlug: string, workspaceSkillId: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.READ_WORKSPACE_COPY, workspaceSlug, workspaceSkillId),
    saveWorkspaceCopy: (workspaceSlug: string, workspaceSkillId: string, content: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.SAVE_WORKSPACE_COPY, workspaceSlug, workspaceSkillId, content),
    save: (skillId: string, content: string, workspaceSlug: string | undefined, scope: 'global' | 'workspace') => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.SAVE, skillId, content, workspaceSlug ?? '', scope),
    copyToUser: (skillId: string, slug?: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.COPY_TO_USER, skillId, slug),
    createUser: (slug: string, name: string, description: string, content: string, importMarkdown?: boolean) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.CREATE_USER, slug, name, description, content, importMarkdown),
    copyToWorkspace: (skillId: string, workspaceSlug: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.COPY_TO_WORKSPACE, skillId, workspaceSlug),
    getDeleteBlockers: (skillId: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.GET_DELETE_BLOCKERS, skillId),
    deleteUser: (skillId: string, confirmationToken?: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.DELETE_USER, skillId, confirmationToken),
    setEnabled: (workspaceSlug: string, skillId: string, enabled: boolean) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.SET_ENABLED, workspaceSlug, skillId, enabled),
    restore: (workspaceSlug: string, skillId: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.RESTORE, workspaceSlug, skillId),
    getOverrides: (workspaceSlug: string) => invokeScopedCoreResource(GLOBAL_SKILL_IPC_CHANNELS.GET_OVERRIDES, workspaceSlug),
  },

  // ===== 全局元 Skill（master 库）=====
  skillMaster: {
    list: () =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.LIST),
    read: (slug: string) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.READ, slug),
    save: (slug: string, content: string, note?: string) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.SAVE, slug, content, note),
    renameMeta: (slug: string, patches: { name?: string; description?: string }) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.RENAME_META, slug, patches),
    listHistory: (slug: string) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.LIST_HISTORY, slug),
    rollback: (slug: string, snapshotId: string, note?: string) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.ROLLBACK, slug, snapshotId, note),
    syncToWorkspaces: (slug: string, targetWorkspaceSlugs: string[], options?: { force?: boolean; forceSlugs?: string[] }) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.SYNC_TO_WORKSPACES, slug, targetWorkspaceSlugs, options),
    detectConflict: (workspaceSlug: string, skillSlug: string) =>
      invokeScopedCoreResource(SKILL_MASTER_IPC_CHANNELS.DETECT_CONFLICT, workspaceSlug, skillSlug),
  },

}

// 将 API 暴露到渲染进程的 window 对象上
contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// 扩展 Window 接口的类型定义
declare global {
  interface Window {
    electronAPI: ElectronAPI
    agentPreviewAPI?: {
      onRender: (callback: (task: import('@profer/shared').AgentPreviewRenderTask) => void) => () => void
      sendResult: (id: string, result: import('@profer/shared').AgentPreviewRenderOutput) => void
      sendError: (id: string, payload: { code?: string; message?: string }) => void
      notifyReady: () => void
      capture: (id: string) => Promise<{ data: string; mediaType: 'image/jpeg' | 'image/png' }>
    }
  }
}

const agentPreviewAPI = {
  onRender: (callback: (task: import('@profer/shared').AgentPreviewRenderTask) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, task: import('@profer/shared').AgentPreviewRenderTask) => callback(task)
    ipcRenderer.on('agent-preview:render', listener)
    return () => ipcRenderer.removeListener('agent-preview:render', listener)
  },
  sendResult: (id: string, result: import('@profer/shared').AgentPreviewRenderOutput) => {
    ipcRenderer.send('agent-preview:result', id, result)
  },
  sendError: (id: string, payload: { code?: string; message?: string }) => {
    ipcRenderer.send('agent-preview:error', id, payload)
  },
  notifyReady: () => ipcRenderer.send('agent-preview:ready'),
  capture: (id: string) => ipcRenderer.invoke('agent-preview:capture', id) as Promise<{ data: string; mediaType: 'image/jpeg' | 'image/png' }>,
}

// iframe 内容（HTML/PDF）不需要也不能获得主进程预览控制能力。
if (process.isMainFrame) contextBridge.exposeInMainWorld('agentPreviewAPI', agentPreviewAPI)
