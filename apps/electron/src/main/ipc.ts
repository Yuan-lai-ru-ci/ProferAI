import { readGlobalExecutionPreferences, writeGlobalExecutionPreferences } from '@profer/session-store'
import { captureCoreDomainRoute, registerCoreDomainHandler } from './lib/core-domain-routing'
import { logLifecycle } from './lib/lifecycle-diagnostics'
import { isLocalCoreEnabled } from './lib/core-local-mode'
import { routeCoreChatTools, routeCoreChatToolTest } from './lib/core-chat-tool-routing'
import { localCoreOwnsBusinessData } from './lib/core-business-ownership'
import { routeAutomationToCore } from './lib/automation-core-routing'
import { captureCorePayloadRoute, readCorePayloadPage } from './lib/core-payload-routing'
import { registerCoreResourceHandler, routeCoreResourceOrFallback } from './lib/core-resource-routing'
import { resolveSkillCardReminder } from './lib/skill-card-reminder'
import type { SkillCardReminderDecision, SkillCardReminderTarget } from '@profer/shared'
import { registerCoreChatHandler } from './lib/core-chat-routing'
import { invokeCoreNative, forkCoreNative, captureCoreNativeRoute } from './lib/core-native-routing'
/**
 * IPC 处理器模块
 *
 * 负责注册主进程和渲染进程之间的通信处理器
 */

import { ipcMain, nativeTheme, shell, dialog, BrowserWindow, app, Notification } from 'electron'
import type { WebContents } from 'electron'
import { isAbsolute, join, relative, resolve, sep, dirname, basename, extname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import { buildAgentSessionUiProjection, IPC_CHANNELS, CHANNEL_IPC_CHANNELS, CHAT_IPC_CHANNELS, AGENT_IPC_CHANNELS, AGENT_PRESET_IPC_CHANNELS, INSTALLER_IPC_CHANNELS, CHAT_TOOL_IPC_CHANNELS, AUTOMATION_IPC_CHANNELS, RECOMMENDATION_IPC_CHANNELS, PLANNING_IPC_CHANNELS, AUTH_IPC_CHANNELS, assertPiExecution, classifyAgentHistory, isAgentRuntime, isChannelEnabledForRuntime, isProferPermissionMode, normalizePathForCompare, DEFAULT_PRESET_ID, type AgentThinkingLevel, type AgentEffort, PLANNING_CONFLICT_ERROR, type Todo, type TodoListQuery, type CalendarEvent, type CalendarEventListQuery, type CreateTodoInput, type UpdateTodoInput, type CreateCalendarEventInput, type UpdateCalendarEventInput, type StartTodoAgentInput, type StartTodoAgentResult, type CreatePlanningGroupInput, type UpdatePlanningGroupInput, type PlanningGroup, type PlanningGroupScope, type PlanningTag, type PlanningReminder, type ActivePlanningReminder, type SnoozePlanningReminderInput, type TodoAgentSessionActivation, type ProviderType, type ReasoningCapability, type AgentPreset, type AgentPresetCreateInput, type AgentPresetUpdateInput, type AgentPresetImportResult, type OtherWorkspacePresetsGroup, type PresetReference, type PresetReferenceReport, type PresetScopeRebindResult, TERMINAL_IPC_CHANNELS, type TerminalCreateInput, type TerminalInput, type TerminalResizeInput, type TerminalSnapshot, type TerminalState } from '@profer/shared'
import { SETTINGS_IPC_CHANNELS, SKIN_IPC_CHANNELS, DEFAULT_AGENT_RUNTIME } from '../types'
import { registerRuntimeGitIpc } from './lib/runtime-git-ipc'
import { getBuildTarget } from './lib/build-target'
import { agentFilePreviewSessionManager } from './lib/agent-file-preview-session'
import { resolvePiReasoningCapability } from './lib/adapters/pi-model-registry'
import type {
  RuntimeStatus,
  GitRepoStatus,
  Channel,
  ConversationMeta,
  ChatMessage,
  ChatSendInput,
  GenerateTitleInput,
  AttachmentSaveInput,
  AttachmentSaveResult,
  FileDialogResult,
  RecentMessagesResult,
  AgentSessionMeta,
  AgentRuntime,
  AgentSendInput,
  AgentSessionHandoffRequest,
  AgentSessionHandoffResult,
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
  SkillMeta,
  WorkspaceCapabilities,
  WorkspaceMemorySummary,
  GlobalMemorySummary,
  SkillFileContent,
  SkillFileNode,
  MasterSkillMeta,
  MasterSkillVersion,
  SyncSkillResult,
  SkillConflict,
  FileEntry,
  FileSearchResult,
  InstallerManifest,
  InstallerSource,
  PermissionResponse,
  ProferPermissionMode,
  AskUserResponse,
  ExitPlanModeResponse,
  ChatToolInfo,
  ChatToolState,
  ChatToolMeta,
  MoveSessionToWorkspaceInput,
  ForkSessionInput,
  ListSessionProcessesInput,
  KillProcessInput,
  SessionProcessInfo,
  SDKBackgroundTaskSummary,
  RewindSessionInput,
  RewindSessionResult,
  AgentSessionReferenceSearchInput,
  SDKMessage,
  GetFileDiffInput,
  DetachedPreviewWindowInput,
  RevertFileInput,
  FileAccessOptions,
  ResolvedFileUrl,
  Automation,
  CreateAutomationInput,
  UpdateAutomationInput,
  BrowserStartPageState,
  BrowserAddBookmarkInput,
} from '@profer/shared'
import type { AppSettings } from '../types'
import { browserWindows } from './lib/browser-controller'
import { registerBrowserWindowIpc } from './lib/browser-window-ipc'
import { createTerminal, getTerminalSnapshot, killTerminal, killTerminalsBySession, listTerminalsForOwner, resizeTerminal, writeTerminal } from './lib/terminal-service'
import type { ViewerPreviewTheme } from './lib/browser-preview-service'
import { listBookmarks, addBookmark, removeBookmark, listHistory, clearHistory } from './lib/browser-start-page-store'
import { getMainRepoRoot } from './lib/git-diff-service'
import { registerProferDirectoryPath, registerProferFilePath } from './lib/local-file-protocol'
import { isPathInsideAnyRoot, isPathInsideRoot, isReadOnlyPreviewPathAllowed } from './lib/preview-path-policy'
import { registerUpdaterIpc } from './lib/updater/updater-ipc'
import { registerChannelIpc } from './lib/channel-ipc'
import { listChannels,
  createChannel,
  updateChannel,
  deleteChannel,
  getChannelById,
} from './lib/channel-manager'
import { ChannelNetworkRequests } from './lib/channel-network-requests'
import { listChannelsWithBackgroundSync } from './lib/local-first-channel-listing'
import { cancelXaiOAuthLogin } from './lib/xai-oauth-service'
import { cancelCodexOAuthLogin } from './lib/codex-oauth-service'
import { listCodexModels, listXaiModels } from './lib/adapters/pi-model-registry'
import {
  listConversations,
  createConversation,
  appendMessage,
  getConversationMessagesFull,
  getConversationBranch,
  setActivePath,
  getBranchTree,
  forkBranchAt,
  appendBranchTail,
  getMessageContentFull,
  getRecentMessagesFull,
  updateConversationMeta,
  deleteConversation,
  deleteMessage,
  truncateMessagesFrom,
  updateContextDividers,
  autoArchiveConversations,
  searchConversationMessages,
  countArchivedConversations,
} from './lib/conversation-manager'
import { sendMessage, stopGeneration, generateTitle, autoTitleConversation, regenerateConversationTitle, type AutoTitleConversationInput } from './lib/chat-service'
import {
  saveAttachment,
  readAttachmentAsBase64,
  deleteAttachment,
  openFileDialog,
} from './lib/attachment-service'
import { extractTextFromAttachment } from './lib/document-parser'
import { getTutorialContent, createWelcomeConversation, getFrpGuideContent } from './lib/tutorial-service'
import { registerUserProfileIpc } from './lib/user-profile-ipc'
import { registerStorageIpc } from './lib/storage-ipc'
import { registerQuickTaskIpc } from './lib/quick-task-ipc'
import { registerVoiceDictationIpc } from './lib/voice-dictation-ipc'
import { registerMigrationIpc } from './lib/migration-ipc'
import { registerWindowIpc } from './lib/window-ipc'
import { registerPlanningIpc } from './lib/planning-ipc'
import { editionProviders } from './lib/edition'
import { registerLarkIpc } from './lib/lark-ipc'
import { registerWeChatIpc } from './lib/wechat-ipc'
import { registerDingTalkIpc } from './lib/dingtalk-ipc'
import { registerFeishuIpc } from './lib/feishu-ipc'
import { registerGlobalMcpIpc } from './lib/global-mcp-ipc'
import { registerGlobalSkillIpc } from './lib/global-skill-ipc'
import { registerDesktopNotificationIpc } from './lib/desktop-notification-ipc'
import { getSettings, updateSettings } from './lib/settings-service'
import { registerSkinIpc } from './lib/skin-ipc'
import { registerInstallerIpc } from './lib/installer-ipc'
import { registerProxyIpc } from './lib/proxy-ipc'
import { getRemoteServiceStatus, setRemoteServiceEnabled, restartRemoteService, getRemotePairingQr, getRemoteBindings, removeRemoteBinding, getRemoteProfile, getRemotePairingAudit, startRemoteFrp, rotateRemoteTls, getRemoteTlsCertificate } from './lib/remote-service'
import { getFrpStatus, saveFrpConfig, checkFrpReleases, installFrp, rollbackFrp, startFrp, stopFrp, exportFrpDeployment, copyFrpDeploymentInstructions, getFrpDeploymentInstructions, generateFrpMaterial, regenerateFrpMaterial, testFrpEndpoint, type FrpConfig } from './lib/remote-frp-service'
import { updateWindowFrameAppearance } from './lib/titlebar-overlay'

import { listAutomations,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  pauseAutomationsForWorkspace,
  ensureProjectAutomationMirrors,
} from './lib/automation-manager'
import { runAutomationNow, broadcastChanged as broadcastAutomationsChanged } from './lib/automation-scheduler'
import { applyRecommendationFeedback, listRecommendations } from './lib/recommendation-manager'
import { refreshAutomationRecommendations } from './lib/recommendation-engine'
import {
  listPlanningGroups,
  createPlanningGroup,
  updatePlanningGroup,
  deletePlanningGroup,
  listPlanningTags,
  createPlanningTag,
  updatePlanningTag,
  deletePlanningTag,
  listActivePlanningReminders,
  acknowledgePlanningReminder,
  snoozePlanningReminder,
  listTodos,
  createTodo,
  getTodo,
  updateTodo,
  deleteTodo,
  listCalendarEvents,
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
} from './lib/planning-manager'
import { broadcastPlanningChanged } from './lib/planning-events'
import {
  listAgentSessions,
  toAgentSessionSummary,
  backfillPiSessionFiles,
  migrateProjectSessionLayouts,
  ensureProjectSessionPortability,
  ensureProjectSessionMirrors,
  createAgentSession,
  ensureProjectDraftAgentSession,
  getAgentSessionMeta,
  resolveAgentSessionUiRootPath,
  resolveAgentSessionStoragePath,
  getAgentSessionSDKMessages,
  appendSDKMessages,
  updateAgentSessionMeta,
  migrateChatToAgentSession,
  moveSessionToWorkspace,
  reconcileProjectSessionIndexesNow,
  forkAgentSession,
  searchAgentSessionMessages,
  searchAgentSessionReferences,
  createDelegatedChildSessionMeta,
  findOrphanSessions,
  countArchivedAgentSessions,
  getAgentSessionIndexStatus,
  repairAgentSessionIndex,
} from './lib/agent-session-manager'
import { listAgentPresets, listGlobalAgentPresets, getDefaultPresetId, setDefaultPresetId, setDefaultPresetReference, enableGlobalPresetInWorkspace, disableGlobalPresetInWorkspace, rebindAndDisableGlobalPresetScope, setWorkspacePresetEnabled, rebindAgentSessionPreset, rebindAutomationPreset, createAgentPreset, createGlobalAgentPreset, promoteWorkspacePresetToGlobal, copyAgentPreset, copyPresetToWorkspace, updateAgentPreset, updateGlobalAgentPreset, deleteAgentPreset, deleteGlobalAgentPreset, getAgentPreset, getPresetReferenceReport, serializeAgentPresetsForExport, importAgentPresets } from './lib/agent-preset-manager'
import { getAgentSessionNavigationIndex } from './lib/agent-navigation-index'
import type { SessionIndexRepairInput, SessionIndexStatus } from './lib/agent-session-index'
import { createHandoffSession } from './lib/session-handoff-service'
import { getAgentWorkPolicy, getAgentContextUsageSnapshot, onAgentRunComplete, runAgent, stopAgent, stopAgentAndWait, stopGoalRunAndWait, isGoalRunActive, generateAgentTitle, regenerateAgentTitle, saveFilesToAgentSession, saveFilesToWorkspaceFiles, isAgentSessionActive, detachParkedAgentSession, prepareAgentSessionConfigurationChange, queueAgentMessage, updateAgentPermissionMode, restoreActiveAgentStreams, registerWebContents, getSessionWebContents, getAgentRuntimeCapabilities, getAgentTaskOutput, stopAgentTask, emitSessionStreamEvent, agentCatalogInvalidationPublisher, type AgentStopOutcome } from './lib/agent-service'
import { registerTurnSuggestionService, getPersistedTurnSuggestion, clearPersistedTurnSuggestion } from './lib/turn-suggestion-service'
import { publishAgentSessionProjection, setAgentSessionUnread, updateAgentSessionUiMeta } from './lib/agent-session-ui-projection-publisher'
import { requestSessionDeletion, requestSessionDeletions, resumePendingSessionDeletions, waitForSessionDeletions } from './lib/agent-session-deletion-service'
import { setQuoteableSelection } from './menu'
import { buildArchiveToggleUpdates } from './lib/agent-unread-policy'
import { getAgentUnreadPolicyMode } from './lib/agent-unread-mode'
import { mapSdkShellTasks, isSameProcess, terminateProcessTreeGracefully, type MonitoredProcess } from './lib/process-monitor'
import { piBackgroundTaskManager } from './lib/pi-background-task-manager'
import { listOwnedRuntimeProcesses, markOwnedRuntimeProcessExited, onRuntimeProcessRegistryChanged } from './lib/runtime-process-registry'
import { isProcessHandleOwnedBySession, processHandleFromRuntimeRecord } from './lib/process-handle'
import { normalizeUserSendInput } from './lib/agent-input-origin'
import { coordinateAgentSend } from './lib/agent-send-coordinator'
import { GoalSessionService } from './lib/goal-session-service'
import { loadGoalStates, saveGoalStates, archiveGoalState, loadGoalHistory, loadGoalOverview } from './lib/goal-store'
import { resolveEffectivePermissionMode, turnResourceOptions } from '@profer/shared'
import type { AgentGoalContract, AgentGoalLimitsPatch, AgentGoalOverview, AgentGoalOverviewEntry, AgentGoalState, McpConnectionSnapshot, McpProbeFailureReason, McpServerRestartResult, McpToolSummary } from '@profer/shared'
import { getAgentPresetByReference, presetReferenceForId, resolveSessionPresetReference } from './lib/agent-preset-manager'
import { permissionService } from './lib/agent-permission-service'
import { askUserService } from './lib/agent-ask-user-service'
import { goalProposalService, normalizeGoalProposalPolicy } from './lib/goal-proposal-service'
import { exitPlanService } from './lib/agent-exit-plan-service'
import { assertMainWindowSender } from './lib/ipc-sender-guard'
import { prepareAgentRewind, refineAgentRewind, executeAgentRewind, undoAgentRewind, submitAgentAfterRewind, legacyConversationRewind } from './lib/agent-rewind-gateway'
import { registerVisualizationIpc } from './lib/visualization-ipc'
import { createVisualizationCoreRoute } from './lib/visualization-core-routing'
import { registerAutomationIpc } from './lib/automation-ipc'
import { registerSettingsIpc } from './lib/settings-ipc'
import { registerComputerIpc } from './lib/computer-ipc'
import { getLocalCoreClient, getLocalCoreStartFailure } from './lib/core-local-bridge'
import { readCatalogPresets, saveCatalogPresets, saveCatalogSessions, saveCatalogWorkspaces } from './lib/core-catalog-cache'
import { ensureCoreSessionMirror, startCoreSessionMirror, stopCoreSessionMirror } from './lib/core-session-mirror'

/** 本机 Core 不可用时，把启动失败原因一并带出，避免只剩“未就绪”。 */
function localCoreNotReadyMessage(): string {
  const reason = getLocalCoreStartFailure()
  return reason ? `本机Core尚未就绪：${reason}` : '本机Core尚未就绪'
}

/** 目录缓存跟随当前目标；coreId 已知时写入/校验，未知时按 targetId 先复用。 */
function catalogCacheTarget(): { id: string; coreId?: string } {
  const snapshot = listCoreTargets()
  const target = snapshot.targets.find(item => item.id === snapshot.currentId)
  return { id: snapshot.currentId, ...(target?.coreId ? { coreId: target.coreId } : {}) }
}
import { routeGoalToCore } from './lib/goal-core-routing'
import { registerCoreTargetIpc } from './lib/core-target-ipc'
import { registerExecutionEnvironmentIpc } from './lib/execution-environment-ipc'
import { getActiveCoreClient, getCurrentCoreTargetId, getCoreTargetGeneration, currentCoreId, namespaceCoreSessionId, parseCoreSessionId, listCoreTargets, ownsCoreAgentStream } from './lib/core-target-service'
import { projectRemoteRunEvent } from './lib/core-run-projection'
import { createAgentRunContext } from '@profer/agent-runtime'
import { registerHeatmapMigrationIpc } from './lib/heatmap-migration-ipc'
import type { MainWindowGetter } from './lib/ipc-sender-guard'
import { getMainWindow } from './lib/main-window-state'
import { getReportedAgentSessionIds, isMainAppWindowSender } from './lib/main-app-windows'
import { registerAppIconIpc } from './lib/app-icon-ipc'
import { registerPenOcrIpc } from './lib/pen-ocr-ipc'
import { registerDockBadgeIpc } from './lib/dock-badge-ipc'
import { registerEnvironmentIpc } from './lib/environment-ipc'
import { registerNotificationSoundIpc } from './lib/notification-sound-ipc'
import { registerScratchPadIpc } from './lib/scratch-pad-ipc'
import { getConfigDir, getAgentSessionWorkspacePath, getAgentWorkspacesDir, getWorkspaceSkillsDir, getWorkspaceFilesDir, getAgentWorkspacePath, resolveWorkspaceFilesUiRootPath } from './lib/config-paths'
import { isProjectWorkspaceRootPath, listProjectWorkspaceRoots, resolveWorkspaceLocation } from './lib/workspace-locator'
import { resolveProjectInternalEntryDir, scanWorkspaceRoot } from './lib/remote-workspace-file-search'
import { assertProjectFileDeletionAllowed } from './lib/workspace-delete-guard'
import {
  listAgentWorkspaces,
  createAgentWorkspace,
  updateAgentWorkspace,
  deleteAgentWorkspace,
  createProjectWorkspace,
  openProjectWorkspace,
  removeProjectWorkspace,
  relocateProjectWorkspace,
  ProjectWorkspaceError,
  reorderAgentWorkspaces,
  ensureDefaultWorkspace,
  ensureProjectWorkspaceGitignores,
  getWorkspaceMcpConfig,
  getEffectiveWorkspaceMcpConfig,
  saveWorkspaceMcpConfig,
  saveMcpServerTestResult,
  getAllWorkspaceSkills,
  promoteWorkspaceSkillToGlobal,
  getOtherWorkspaceSkills,
  getOtherWorkspacePresets,
  importPresetFromWorkspace,
  getDefaultSkillSlugs,
  getWorkspaceCapabilities,
  getWorkspaceMemorySummary,
  getAgentWorkspace,
  createWorkspaceSkill,
  deleteWorkspaceSkill,
  importSkillFromWorkspace,
  updateSkillFromSource,
  readWorkspaceSkillContent,
  writeWorkspaceSkillContent,
  readWorkspaceSkillCard,
  writeWorkspaceSkillCard,
  toggleWorkspaceSkill,
  listSkillFiles,
  readSkillFile,
  writeSkillFile,
  createSkillEntry,
  deleteSkillEntry,
  renameSkillEntry,
  getWorkspaceAttachedDirectories,
  getWorkspaceAttachedFiles,
  attachWorkspaceDirectory,
  attachWorkspaceFile,
  detachWorkspaceDirectory,
  detachWorkspaceFile,
  getWorktreeRepos,
  addWorktreeRepo,
  removeWorktreeRepo,
  cleanupStaleWorkspaceAttachedPaths,
  readWorkspaceProfile,
  writeWorkspaceProfile,
  listWorkspaceAutoMemoryFiles,
  readWorkspaceAutoMemoryFile,
  writeWorkspaceAutoMemoryFile,
  listWorkspaceMemoryArchiveFiles,
  readWorkspaceMemoryArchiveFile,
  writeWorkspaceMemoryArchiveFile,
  getWorkspaceMemoryArchivePath,
  getLegacyMemoryArchivePath,
  getWorkspaceAutoMemoryDir,
} from './lib/agent-workspace-manager'
import { getGlobalMemorySummary, listGlobalMemoryFiles, readGlobalMemoryFile, writeGlobalMemoryFile, deleteGlobalMemoryFile, searchGlobalMemory } from './lib/global-memory-service'
import { resolveMemoryWikilink, findMemoryBacklinks } from './lib/memory-wikilink-service'
import { assertSafeSkillSegment } from './lib/skill-path-security'
import { searchFileCandidate, type FileSearchResult as FileCandidateSearchResult } from './lib/file-search-service'
import { createMemoryArchiveSearcher } from './lib/memory-archive-search'
import type { MemoryWikilinkTarget, MemoryBacklink } from '@profer/shared'
import { getAllToolInfos } from './lib/chat-tool-registry'
import { updateToolState, updateToolCredentials, getToolCredentials, addCustomTool, deleteCustomTool } from './lib/chat-tool-config'
import { registerSystemPromptIpc } from './lib/system-prompt-ipc'
import { registerGitHubReleaseIpc } from './lib/github-release-ipc'
import { watchAttachedDirectory, unwatchAttachedDirectory } from './lib/workspace-watcher'
import { feishuBridgeManager } from './lib/feishu-bridge-manager'

/** 文件浏览器中需要隐藏的系统文件 */
const HIDDEN_FS_ENTRIES = new Set(['.DS_Store', 'Thumbs.db'])
const channelNetworkRequests = new ChannelNetworkRequests()

/** 同一会话的并发删除合并为一条 stop-and-wait 生命周期。 */

const GOAL_STORE_PATH = () => join(app.getPath('userData'), 'goals.json')

/** 会话当前是否处于计划模式（Goal 等待判定与 Goal 提议共用同一口径）。 */
const isSessionPlanMode = (sessionId: string): boolean => {
  const session = getAgentSessionMeta(sessionId)
  const workspaceSlug = session?.workspaceId ? getAgentWorkspace(session.workspaceId)?.slug : undefined
  const reference = resolveSessionPresetReference(session, workspaceSlug)
  if (!reference) return false
  const preset = getAgentPresetByReference(reference, workspaceSlug)
  return resolveEffectivePermissionMode(preset.permissionMode, session?.permissionMode) === 'plan'
}

const goalSessionService = new GoalSessionService({
  getSession: (sessionId) => getAgentSessionMeta(sessionId),
  isSessionActive: isAgentSessionActive,
  isPlanMode: isSessionPlanMode,
  run: async (input) => {
    // 多窗口：优先把 Goal 本轮事件发给该会话当前绑定的窗口；
    // 没有绑定（例如从未在本进程跑过）时回退主窗口。
    const bound = getSessionWebContents(input.sessionId)
    const mainWindow = getMainWindow()
    const target = bound ?? (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null)
    if (!target) throw new Error('Profer 窗口不可用，Goal 已停止')
    await runAgent(input, target)
  },
  stopRun: stopGoalRunAndWait,
  readStates: () => loadGoalStates(GOAL_STORE_PATH()),
  saveStates: (states) => saveGoalStates(GOAL_STORE_PATH(), states),
  archive: (state) => archiveGoalState(GOAL_STORE_PATH(), state),
  history: (sessionId) => loadGoalHistory(GOAL_STORE_PATH(), sessionId),
  readMessages: getAgentSessionSDKMessages,
  appendMessages: appendSDKMessages,
  createBlockedTodo: (state, session) => createTodo({
    title: `[Goal 受阻] ${state.goal.slice(0, 60)}`,
    notes: `会话：${session?.title || state.sessionId}\n阻塞原因：${state.stopReason || state.lastSummary || '需要输入'}\n处理后可回到该会话执行 /goal resume 继续。`,
    priority: 'high',
    workspaceId: session?.workspaceId,
  }).id,
  updateBlockedTodo: (id, status, notes) => { updateTodo({ id, status, notes }) },
  publish: (state) => {
    // 多窗口：Goal 状态跟着会话绑定窗口走；未绑定时回退主窗口，
    // 避免向所有窗口广播导致每个窗口都弹一次完成/受阻提示。
    const target = getSessionWebContents(state.sessionId) ?? getMainWindow()?.webContents
    if (target && !target.isDestroyed()) {
      target.send(AGENT_IPC_CHANNELS.GOAL_EVENT, { sessionId: state.sessionId, state })
    }
  },
  logError: (error) => { console.error('[goal] 会话状态同步失败', error) },
  // 空闲自检：轮次结束后隔一段时间自动续跑，连续达到上限后等用户发消息。
  // 默认 0（关闭）：常规 Goal 应立即续跑，开启后才会按间隔节流。
  idleCheckin: () => {
    try {
      const settings = getSettings()
      const minutes = settings.goalIdleCheckinMinutes ?? 0
      if (!Number.isFinite(minutes) || minutes <= 0) return undefined
      const maxCount = Math.max(1, Math.floor(settings.goalIdleCheckinMaxCount ?? 3))
      // 对齐 Claude Code 的 7 天上限：超大值会让 setTimeout 溢出成 1ms，变成立即连跑。
      const clampedMinutes = Math.min(minutes, 7 * 24 * 60)
      return { intervalMs: Math.round(clampedMinutes * 60_000), maxCount }
    } catch {
      return undefined
    }
  },
})

// 人发起的运行结束后，受阻 / 被中断的 Goal 自动续上（桌面、Pocket、IM 入口共用）。
onAgentRunComplete((sessionId, initiator) => {
  if (!isLocalCoreEnabled() && !getLocalCoreClient()) void goalSessionService.onRunFinished(sessionId, initiator)
})

// 回合结束后的输入建议：独立于 Plan 模式的「请执行该计划」建议。
registerTurnSuggestionService()

function restoreGoalStatesOnce(): void {
  if (isLocalCoreEnabled() || getLocalCoreClient()) return
  try { goalSessionService.restore() } catch (error) { console.error('[goal] 状态恢复失败', error) }
}

/** 应用进程退出前暂停所有 Goal，并保存完整状态供下次恢复。 */
export function stopAllGoalsForProcessExit(): void {
  goalSessionService.stopAll()
}

/** 已知编辑器应用名称白名单（macOS） */
const KNOWN_EDITORS = [
  'Visual Studio Code', 'Cursor', 'Sublime Text', 'Windsurf',
  'Zed', 'CotEditor', 'IntelliJ IDEA', 'Xcode', 'TextEdit',
]

/**
 * 检查路径是否在允许的目录范围内（解析 symlink）
 *
 * extraAllowedPaths 来自 renderer 的 basePaths（用户通过 UI 附加的目录），
 * 虽然 renderer 不可信，但附加目录功能本身就允许用户授权 workspaces 外的路径访问。
 * 攻击者需要先控制 renderer 才能伪造 basePaths，此时已有更大的攻击面。
 */
function realpathOrResolve(path: string): string {
  try {
    return realpathSync(resolve(path))
  } catch {
    return resolve(path)
  }
}

function getAuthorizedRoots(options?: FileAccessOptions): string[] {
  const roots: string[] = [
    getAgentWorkspacesDir(),
    join(tmpdir(), 'profer-preview'),
  ]

  // 添加用户常用目录授权（Desktop、Documents、Downloads 等）
  // 这些目录通常包含用户希望与 Agent 交互的文件
  // 注意：不包含用户主目录本身，防止 Agent 访问 ~/.ssh、~/.aws 等敏感目录
  const userHome = homedir()
  const commonUserDirs = [
    join(userHome, 'Desktop'),
    join(userHome, 'Documents'),
    join(userHome, 'Downloads'),
    join(userHome, 'Pictures'),
    join(userHome, 'Videos'),
  ]
  roots.push(...commonUserDirs)

  const workspaceSlugs = new Set<string>()

  if (options?.sessionId) {
    const meta = getAgentSessionMeta(options.sessionId)
    if (meta?.attachedDirectories) {
      roots.push(...meta.attachedDirectories)
    }
    if (meta?.attachedFiles) {
      roots.push(...meta.attachedFiles)
    }
    if (meta?.workspaceId) {
      const workspace = getAgentWorkspace(meta.workspaceId)
      if (workspace?.slug) workspaceSlugs.add(workspace.slug)
    }
  }

  if (options?.workspaceSlug) {
    workspaceSlugs.add(options.workspaceSlug)
  }

  for (const slug of workspaceSlugs) {
    roots.push(getWorkspaceFilesDir(slug))
    roots.push(...getWorkspaceAttachedDirectories(slug))
    roots.push(...getWorkspaceAttachedFiles(slug))
  }

  return roots
}

function isResolvedPathInsideRoot(targetPath: string, root: string): boolean {
  const relativePath = relative(resolve(root), resolve(targetPath))
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))
}

function assertInsideAgentWorkspaces(targetPath: string): void {
  if (isResolvedPathInsideRoot(targetPath, getAgentWorkspacesDir())) return

  // project 模式：`<rootPath>` 及其内部也是合法操作区（文件浏览器、上传、预览）。
  // 删除 / 改名 / 移动的额外限制不在本函数里做，而由 `assertFileTreeMutationAllowed` 逐次检查，
  // 否则会平白得到「能删项目根」的能力。
  const resolvedTarget = realpathOrResolve(targetPath)
  for (const project of listProjectWorkspaceRoots()) {
    if (isPathInsideRoot(resolvedTarget, project.rootPath)) return
  }

  throw new Error('访问路径超出 Agent 工作区范围')
}

/** 用户点击打开/定位：Core 工作台由所属 Core 确认，不把旧目录守卫扩大到写操作。 */
async function resolveAgentShellPath(filePath: string): Promise<string> {
  assertLocalWorkspaceFiles()
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !isAbsolute(filePath)) {
    throw new Error('打开路径无效，必须是绝对路径')
  }
  const requested = resolve(filePath)
  const workbenches = realpathOrResolve(join(getConfigDir(), 'session-workspaces'))
  const resolved = realpathSync(requested)
  const isWorkbenchPath = isResolvedPathInsideRoot(requested, workbenches) || isResolvedPathInsideRoot(resolved, workbenches)
  if (!isWorkbenchPath) {
    assertInsideAgentWorkspaces(requested)
    return requested
  }
  // 从真实路径取得身份，根目录本身以及逃出工作台的链接都不能当作会话授权。
  const parts = relative(workbenches, resolved).split(sep)
  const sessionId = parts[0]
  if (!sessionId || sessionId === '..' || isAbsolute(relative(workbenches, resolved))) throw new Error('路径不属于有效的 Core 会话工作台')
  const route = captureCoreNativeRoute(sessionId)
  if (!route) throw new Error('当前会话未由 Core 管理')
  const roots = await route.client.getSessionFileRoots(route.sessionId)
  route.assertCurrent()
  const workbench = realpathSync(roots.workbench)
  if (workbench !== resolve(workbenches, sessionId) || !isResolvedPathInsideRoot(resolved, workbench)) {
    throw new Error('路径不属于当前 Core 会话工作台')
  }
  return resolved
}

/**
 * 破坏性文件操作（删除 / 移入回收站 / 改名 / 移动）的项目守卫。
 *
 * 允许普通项目文件；拒绝项目根、项目根的祖先、整个 `<rootPath>/.profer`。
 * managed 工作区不受影响（不命中任何 project root 时直接返回）。
 */
function assertFileTreeMutationAllowed(targetPath: string): void {
  const resolvedTarget = realpathOrResolve(targetPath)
  for (const project of listProjectWorkspaceRoots()) {
    // 目标在项目内，或目标是项目根的祖先 —— 两种情况都交给窄守卫判定
    if (!isPathInsideRoot(resolvedTarget, project.rootPath) && !isPathInsideRoot(project.rootPath, resolvedTarget)) continue
    assertProjectFileDeletionAllowed(targetPath, { ...project, storageMode: 'project' })
    return
  }
}

/**
 * 通过 Windows Restart Manager (Rstrtmgr.dll) 查询占用指定文件/目录的进程名（友好名，如 "Microsoft Word"）。
 * 经 PowerShell P/Invoke 调用（零额外依赖），路径通过环境变量传入避免命令行引号转义。
 * 仅在删除/重命名失败（被占用）时触发，属低频操作。
 */
const RM_QUERY_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$src = @'
using System;
using System.Runtime.InteropServices;
public static class RM {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint pSessionHandle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);
}
'@
Add-Type -TypeDefinition $src
$handle = [uint32]0
[void][RM]::RmStartSession([ref]$handle, 0, [Guid]::NewGuid().ToString('N'))
try {
  [void][RM]::RmRegisterResources($handle, 1, @($env:PROFER_QUERY_PATH), 0, $null, 0, $null)
  $needed = [uint32]0
  $count = [uint32]0
  $reboot = [uint32]0
  [void][RM]::RmGetList($handle, [ref]$needed, [ref]$count, $null, [ref]$reboot)
  if ($needed -gt 0) {
    $procs = New-Object 'RM+RM_PROCESS_INFO[]' $needed
    $count = $needed
    [void][RM]::RmGetList($handle, [ref]$needed, [ref]$count, $procs, [ref]$reboot)
    for ($i = 0; $i -lt $count; $i++) {
      $p = $procs[$i]
      Write-Output ("{0}|{1}" -f $p.Process.dwProcessId, $p.strAppName)
    }
  }
} finally {
  [void][RM]::RmEndSession($handle)
}
`

/** 查询占用指定文件/目录的进程名列表 */
function findLockingProcesses(filePath: string): Promise<string[]> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (names: string[]) => { if (!settled) { settled = true; resolve(names) } }
    const timer = setTimeout(() => finish([]), 3000)

    // -EncodedCommand 用 UTF-16LE Base64 传脚本，避免 here-string 换行/引号在命令行传参时被破坏
    const encoded = Buffer.from(RM_QUERY_SCRIPT, 'utf16le').toString('base64')

    let ps: ChildProcessWithoutNullStreams
    try {
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        env: { ...process.env, PROFER_QUERY_PATH: filePath },
        windowsHide: true,
      })
    } catch {
      clearTimeout(timer)
      return finish([])
    }

    let out = ''
    ps.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    ps.stderr.on('data', () => {})
    ps.on('error', () => { clearTimeout(timer); finish([]) })
    ps.on('close', () => {
      clearTimeout(timer)
      const names: string[] = []
      for (const line of out.split(/\r?\n/)) {
        const name = line.trim().split('|')[1]
        if (name) names.push(name)
      }
      finish(names)
    })
  })
}

/**
 * 把删除/回收站/重命名的底层错误规整成人类可读、无路径乱码的文案。
 * 底层错误（如 rmSync 抛出的 EPERM）的 message 里带完整路径，经 Electron IPC 序列化后
 * 中文路径会乱码，code 字段也会丢失——所以必须在主进程端就转换成干净文案再抛给渲染层。
 */
async function toFsErrorMessage(
  err: unknown,
  action: '删除' | '移入回收站' | '重命名',
  filePath?: string,
): Promise<string> {
  const code = (err as { code?: string })?.code ?? ''
  if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'ENOTEMPTY') {
    // 递归删除目录时 EPERM 通常指向具体被占用的子文件，用 err.path 更精确
    const failedPath = (err as { path?: string })?.path ?? filePath
    if (failedPath) {
      const names = await findLockingProcesses(failedPath)
      if (names.length > 0) {
        const unique = [...new Set(names)]
        return `文件或文件夹正被 ${unique.join('、')} 占用，请先关闭后再${action}`
      }
    }
    return '文件或文件夹正被其他程序占用，请先关闭占用它的程序后重试'
  }
  if (code === 'ENOENT') {
    return '文件或文件夹已不存在'
  }
  const raw = err instanceof Error ? err.message : String(err ?? '')
  // shell.trashItem 在文件被占用/操作被取消时抛 "Operation was aborted"
  if (/aborted|cancel/i.test(raw)) {
    if (filePath) {
      const names = await findLockingProcesses(filePath)
      if (names.length > 0) {
        const unique = [...new Set(names)]
        return `文件或文件夹正被 ${unique.join('、')} 占用，请先关闭后再${action}`
      }
    }
    return '操作被中止'
  }
  return `无法${action}`
}

function parseHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    // SSRF 防护：阻止打开本地/私有网络地址，防止攻击者探测内网服务
    const hostname = parsed.hostname.toLowerCase()
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '[::1]' ||
      hostname === '[::]' ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
      hostname.startsWith('169.254.') ||
      hostname.endsWith('.local')
    ) {
      console.warn('[IPC] parseHttpUrl 拒绝本地/私有地址:', hostname)
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function isPathAllowed(filePath: string, options?: FileAccessOptions): boolean {
  // deny-by-default：渲染进程不可信，未提供访问选项时拒绝越权访问。
  // 调用方必须显式传递 sessionId 或 workspaceSlug 来声明授权上下文；即使有 sessionId，
  // 也只能访问该上下文的显式授权根，不能把“普通文件”当成授权凭证。
  if (!options) {
    console.warn('[IPC] isPathAllowed 拒绝：未提供 FileAccessOptions')
    return false
  }
  let resolved: string
  try {
    resolved = realpathSync(resolve(filePath))
  } catch {
    return false
  }

  // 1. 优先检查标准授权根目录（工作区 + 常用用户目录）
  if (isPathInsideAnyRoot(resolved, getAuthorizedRoots(options))) {
    return true
  }

  // 不再提供“有 sessionId 就放行工作区外任意普通文件”的 fallback。
  // sessionId 只用于解析会话/工作区的显式授权根；它本身不是任意本地路径的授权。
  return false
}

/**
 * 只读预览判定：授权根内的路径优先放行；授权根之外的路径放宽到「真实存在且非系统/凭据敏感」。
 *
 * 会话里的文件链接来自 Agent 输出，路径常落在工作区之外（皮肤目录、/tmp 日志、~/Library 等），
 * 这些路径用户已在对话里看见，点开预览不应再被授权根拦住。边界说明见 preview-path-policy.ts。
 *
 * 只用于只读预览类 handler；写操作与「用默认应用打开文件」必须继续使用 isPathAllowed。
 */
function isPreviewPathAllowed(filePath: string, options?: FileAccessOptions): boolean {
  if (options && isPathAllowed(filePath, options)) return true
  return isReadOnlyPreviewPathAllowed(filePath)
}

function normalizeFileAccessOptions(value?: FileAccessOptions | string[]): FileAccessOptions | undefined {
  if (!value || Array.isArray(value) || typeof value !== 'object') return undefined
  return {
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
    workspaceSlug: typeof value.workspaceSlug === 'string' ? value.workspaceSlug : undefined,
    candidateBasePaths: Array.isArray(value.candidateBasePaths)
      ? value.candidateBasePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : undefined,
    preflight: typeof value.preflight === 'boolean' ? value.preflight : undefined,
  }
}

const activeFileSearches = new Map<string, AbortController>()

function getFileSearchRoots(sessionId: string): string[] {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) return []
  const roots: string[] = []
  const seen = new Set<string>()
  const addRoot = (root: string | undefined): void => {
    if (!root) return
    const normalized = resolve(root)
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (!seen.has(key)) {
      seen.add(key)
      roots.push(normalized)
    }
  }

  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  if (workspace?.slug) {
    // project：`@` 引用与文件面板必须能搜到项目文件，项目根放最前面。
    // managed：rootPath 与会话目录逐字相同，由 addRoot 去重，行为不变。
    const location = resolveWorkspaceLocation(workspace.slug)
    if (location.mode === 'project') addRoot(location.rootPath)
    addRoot(getAgentSessionWorkspacePath(workspace.slug, sessionId))
    // 不加入整个 workspace 根目录，避免把其他 session 的 cwd/文件纳入搜索范围。
    // project 例外：同一项目的多个会话本就共享 rootPath（设计 §7.3），且会话数据不在项目内，
    // 不把 rootPath 加进来等于让 `@` 引用彻底搜不到项目文件（P1-2）。
    addRoot(getWorkspaceFilesDir(workspace.slug))
    for (const directory of getWorkspaceAttachedDirectories(workspace.slug)) addRoot(directory)
  }
  for (const directory of meta.attachedDirectories ?? []) addRoot(directory)
  return roots
}

function getWorkspaceSlugsForAccess(options?: FileAccessOptions): string[] {
  const workspaceSlugs = new Set<string>()
  if (options?.sessionId) {
    const meta = getAgentSessionMeta(options.sessionId)
    if (meta?.workspaceId) {
      const workspace = getAgentWorkspace(meta.workspaceId)
      if (workspace?.slug) workspaceSlugs.add(workspace.slug)
    }
  }
  if (options?.workspaceSlug) {
    workspaceSlugs.add(options.workspaceSlug)
  }
  return Array.from(workspaceSlugs)
}

function getAllowedCandidateBasePaths(options?: FileAccessOptions): string[] | undefined {
  const allowed = options?.candidateBasePaths?.filter((p) => isPathAllowed(p, options)) ?? []
  return allowed.length > 0 ? allowed : undefined
}

async function getAccessRootMainRepo(root: string): Promise<string | null> {
  if (!existsSync(root)) return null
  let probePath = root
  try {
    const stats = statSync(probePath)
    if (stats.isFile()) probePath = dirname(probePath)
  } catch {
    return null
  }
  return getMainRepoRoot(probePath)
}

function ensurePathAllowed(filePath: string, options?: FileAccessOptions): boolean {
  if (isPathAllowed(filePath, options)) return true
  console.warn('[IPC] 拒绝越界路径:', filePath)
  return false
}

/**
 * 在 ensurePathAllowed 基础上，额外放行「已授权仓库的 worktree」。
 *
 * worktree 常被放在主仓库之外（如 ~/profer-dev/worktrees/xxx），其路径不在任何
 * 授权根下，会被 ensurePathAllowed 拒绝。但只要它回溯到的主仓库已被授权，就应放行。
 * 用 git 自身背书（--git-common-dir），避免粗暴跳过安全检查。
 */
async function ensurePathAllowedWithWorktree(filePath: string, options?: FileAccessOptions): Promise<boolean> {
  if (isPathAllowed(filePath, options)) return true
  const mainRepo = await getMainRepoRoot(filePath)
  if (mainRepo && isPathAllowed(mainRepo, options)) return true
  if (mainRepo) {
    const targetMainRepo = normalizePathForCompare(realpathOrResolve(mainRepo))
    for (const root of getAuthorizedRoots(options)) {
      const authorizedMainRepo = await getAccessRootMainRepo(root)
      if (!authorizedMainRepo) continue
      const authorizedRoot = normalizePathForCompare(realpathOrResolve(authorizedMainRepo))
      if (authorizedRoot === targetMainRepo) return true
    }
    for (const workspaceSlug of getWorkspaceSlugsForAccess(options)) {
      let repos: import('@profer/shared').WorkspaceWorktreeRepo[]
      try {
        repos = await getWorktreeRepos(workspaceSlug)
      } catch {
        continue
      }
      for (const repo of repos) {
        const repoMain = await getMainRepoRoot(repo.repoPath)
        const repoRoot = normalizePathForCompare(realpathOrResolve(repoMain ?? repo.repoPath))
        if (repoRoot === targetMainRepo) return true
      }
    }
  }
  console.warn('[IPC] 拒绝越界路径:', filePath)
  return false
}

/**
 * 注册 IPC 处理器
 *
 * 注册的通道：
 * - runtime:get-status: 获取运行时状态
 * - git:get-repo-status: 获取指定目录的 Git 仓库状态
 * - channel:*: 渠道管理相关
 * - chat:*: 对话管理 + 消息发送 + 流式事件
 */
/**
 * 打包内置资源目录
 * dev: __dirname/resources（build:resources 阶段拷贝）
 * prod: process.resourcesPath（electron-builder extraResources 产物）
 */
function getBundledResourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : join(__dirname, 'resources')
}

/**
 * 默认 App 探测结果按文件后缀缓存（含 null 负缓存），避免反复 spawn osascript / 注册表查询。
 * 进程级别一次会话足够，无需失效策略——用户切换默认 App 是低频行为，下次重启生效即可。
 */
const defaultAppCache = new Map<string, import('@profer/shared').DefaultAppInfo | null>()

function extOf(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

async function getAppIconDataUrl(appPath: string): Promise<string> {
  // macOS: 用 sips 把 App bundle 的 .icns 转成 64×64 PNG 再读。
  // 不要用 nativeImage.createFromPath(.icns) + resize ——某些 Electron 版本对多分辨率 .icns
  // resize 时会 SIGTRAP 直接崩主进程。
  if (process.platform === 'darwin' && appPath.endsWith('.app')) {
    const dataUrl = await getMacAppIconViaSips(appPath)
    if (dataUrl) return dataUrl
  }

  const icon = await app.getFileIcon(appPath, { size: 'large' })
  if (icon.isEmpty()) return ''
  return icon.toDataURL()
}

async function getMacAppIconViaSips(appPath: string): Promise<string> {
  const { existsSync, readFileSync, unlinkSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')

  // 找 .icns 文件
  const resourcesDir = join(appPath, 'Contents', 'Resources')
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  let iconName: string | null = null
  if (existsSync(plistPath)) {
    const r = await runCmd('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', plistPath], { timeoutMs: 2000 })
    if (r.status === 0) iconName = r.stdout.trim()
  }
  const candidates: string[] = []
  if (iconName) candidates.push(join(resourcesDir, iconName.endsWith('.icns') ? iconName : `${iconName}.icns`))
  candidates.push(join(resourcesDir, 'AppIcon.icns'), join(resourcesDir, 'app.icns'), join(resourcesDir, 'icon.icns'))
  const icnsPath = candidates.find((p) => existsSync(p))
  if (!icnsPath) return ''

  const tmp = mkdtempSync(join(tmpdir(), 'profer-icon-'))
  const outPath = join(tmp, 'icon.png')
  try {
    const r = await runCmd('sips', ['-s', 'format', 'png', '-Z', '64', icnsPath, '--out', outPath], { timeoutMs: 4000 })
    if (r.status !== 0 || !existsSync(outPath)) return ''
    const buf = readFileSync(outPath)
    return `data:image/png;base64,${buf.toString('base64')}`
  } finally {
    try { if (existsSync(outPath)) unlinkSync(outPath) } catch { /* ignore */ }
  }
}

/** 异步执行外部命令，超时即 kill；不经 shell，避免 shell 元字符注入。 */
async function runCmd(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; stdin?: string } = {},
): Promise<{ status: number | null; stdout: string }> {
  const { spawn } = await import('node:child_process')
  const { timeoutMs = 4000, stdin } = opts
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    })
    let stdout = ''
    let settled = false
    const finish = (status: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ status, stdout })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(null)
    }, timeoutMs)
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk })
    }
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin)
    }
  })
}

function parseWindowsRegistryValue(stdout: string): string {
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/\s+REG_\w+\s+(.+)$/)
    if (match?.[1]) return match[1].trim()
  }
  return ''
}

function expandWindowsEnvPath(filePath: string): string {
  return filePath.replace(/%([^%]+)%/g, (token, name: string) => {
    const foundKey = Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase())
    return foundKey ? process.env[foundKey] ?? token : token
  })
}

function parseWindowsExecutablePath(command: string): string {
  const match = command.match(/"([^"]+\.exe)"|([^\s"]+\.exe)/i)
  return expandWindowsEnvPath((match?.[1] || match?.[2] || '').trim())
}

function isSafeWindowsProgId(progId: string): boolean {
  return /^[a-zA-Z0-9_.+-]+$/.test(progId)
}

async function getWindowsDefaultAppCommand(progId: string): Promise<string> {
  if (!isSafeWindowsProgId(progId)) return ''

  const registryResult = await runCmd('reg', [
    'query',
    `HKCR\\${progId}\\shell\\open\\command`,
    '/ve',
  ])
  const registryCommand = parseWindowsRegistryValue(registryResult.stdout)
  if (registryCommand) return registryCommand

  const ftypeResult = await runCmd('cmd', ['/c', `ftype ${progId}`])
  return (ftypeResult.stdout || '').split('=').slice(1).join('=').trim()
}

async function getWindowsDefaultAppInfo(filePath: string): Promise<{ appPath: string; appName: string; isUwp?: boolean } | null> {
  const ext = extOf(filePath)
  // ext 来自渲染进程的 filePath，必须严格校验：cmd /c "assoc ${ext}" 中 & | > < 等会触发命令链
  if (!/^\.[a-zA-Z0-9]+$/.test(ext)) {
    console.log('[DefaultApp] ext 校验失败:', ext)
    return null
  }

  const userChoiceResult = await runCmd('reg', [
    'query',
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`,
    '/v',
    'ProgId',
  ])
  let progId = parseWindowsRegistryValue(userChoiceResult.stdout)
  console.log('[DefaultApp] ext=%s UserChoice progId=%s', ext, progId)

  if (!progId) {
    const assoc = await runCmd('cmd', ['/c', `assoc ${ext}`])
    progId = (assoc.stdout || '').split('=').slice(1).join('=').trim()
    console.log('[DefaultApp] assoc fallback progId=%s', progId)
  }
  // 第三 fallback：HKCU OpenWithList MRU（取最近使用的 exe，与 Windows 设置显示一致）
  if (!progId) {
    const mruResult = await runCmd('reg', [
      'query',
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\OpenWithList`,
    ])
    const mruLine = mruResult.stdout.split(/\r?\n/).find((l) => /\s+MRUList\s+REG_SZ\s+/.test(l))
    const mruOrder = mruLine?.split(/\s+REG_SZ\s+/)[1]?.trim() ?? ''
    if (mruOrder) {
      const firstKey = mruOrder[0]
      const exeLine = mruResult.stdout.split(/\r?\n/).find((l) => new RegExp(`\\s+${firstKey}\\s+REG_SZ\\s+`).test(l))
      const exeName = exeLine?.split(/\s+REG_SZ\s+/)[1]?.trim() ?? ''
      if (exeName && /^[a-zA-Z0-9 _.+()-]+\.exe$/i.test(exeName)) {
        // 从 App Paths 把 exe 名转成 progId（取 exe 对应的 HKCR 下注册的 ProgId）
        // 直接用 exe 名（去掉 .exe）当 appName，appPath 从 App Paths 查
        const appName = exeName.replace(/\.exe$/i, '')
        const apResult = await runCmd('reg', [
          'query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve',
        ])
        let exePath = parseWindowsRegistryValue(apResult.stdout)
        if (!exePath) {
          const apResult2 = await runCmd('reg', [
            'query', `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve',
          ])
          exePath = parseWindowsRegistryValue(apResult2.stdout)
        }
        console.log('[DefaultApp] OpenWithList MRU fallback: exe=%s path=%s', exeName, exePath)
        if (exePath) return { appPath: exePath, appName }
      }
    }
  }
  // 第四 fallback：HKCU OpenWithProgids（无 UserChoice 但有文件类型关联时）
  if (!progId) {
    const owpResult = await runCmd('reg', [
      'query',
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\OpenWithProgids`,
    ])
    // 取第一个非空值名（跳过空行和路径行）
    for (const line of owpResult.stdout.split(/\r?\n/)) {
      const m = line.match(/^\s+(\S+)\s+REG_/)
      if (m && m[1] && isSafeWindowsProgId(m[1])) {
        progId = m[1]
        console.log('[DefaultApp] OpenWithProgids fallback progId=%s', progId)
        break
      }
    }
  }
  if (!progId || !isSafeWindowsProgId(progId)) {
    console.log('[DefaultApp] progId 无效或不安全:', progId)
    return null
  }

  // UWP 应用：shell\open\command 下只有 DelegateExecute，没有传统 exe 路径
  // 从 Application 子键读 ApplicationName 作为 appName
  if (progId.startsWith('AppX')) {
    const nameResult = await runCmd('reg', [
      'query', `HKCR\\${progId}\\Application`, '/v', 'ApplicationName',
    ])
    let appName = parseWindowsRegistryValue(nameResult.stdout)
    // ApplicationName 通常是资源引用 "@{...?ms-resource://...}"，取最后一段
    if (appName.startsWith('@{')) {
      const appIdResult = await runCmd('reg', [
        'query', `HKCR\\${progId}\\Application`, '/v', 'AppUserModelId',
      ])
      const appUserModelId = parseWindowsRegistryValue(appIdResult.stdout)
      // AppUserModelId 形如 "Microsoft.ZuneVideo_8wekyb3d8bbwe!Microsoft.ZuneVideo"
      // 取 ! 之后的部分作为名字，再去掉前缀
      const parts = appUserModelId.split('!')
      appName = (parts[1] ?? parts[0] ?? '').replace(/^Microsoft\./, '').replace(/^Windows\./, '') || 'UWP App'
    }
    console.log('[DefaultApp] UWP app, appName=%s', appName)
    return { appPath: '', appName, isUwp: true }
  }

  const command = await getWindowsDefaultAppCommand(progId)
  console.log('[DefaultApp] open command:', command)
  const appPath = parseWindowsExecutablePath(command)
  console.log('[DefaultApp] parsed appPath:', appPath)
  if (!appPath) {
    // Fallback：从 HKCR\<progId> 默认值取 app 名，从 App Paths 找 exe
    const rootResult = await runCmd('reg', ['query', `HKCR\\${progId}`, '/ve'])
    const rootName = parseWindowsRegistryValue(rootResult.stdout)
    // AppUserModelId 字段（非 UWP 也可能有，如 Quark）
    const appModelResult = await runCmd('reg', ['query', `HKCR\\${progId}`, '/v', 'AppUserModelId'])
    const appModelId = parseWindowsRegistryValue(appModelResult.stdout)
    const candidateAppName = (appModelId || rootName || '').replace(/\s+(HTML?\s+)?(Document|File)$/i, '').trim()
    if (!candidateAppName || !/^[a-zA-Z0-9 _.+-]+$/.test(candidateAppName)) return null
    // 从 App Paths 找 exe（应用注册了 App Paths 就能找到）
    const appPathsResult = await runCmd('reg', [
      'query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${candidateAppName}.exe`, '/ve',
    ])
    let exePath = parseWindowsRegistryValue(appPathsResult.stdout)
    if (!exePath) {
      const appPathsResult2 = await runCmd('reg', [
        'query', `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${candidateAppName}.exe`, '/ve',
      ])
      exePath = parseWindowsRegistryValue(appPathsResult2.stdout)
    }
    console.log('[DefaultApp] App Paths fallback: candidateAppName=%s exePath=%s', candidateAppName, exePath)
    if (!exePath) return null
    const base = exePath.split(/[\\/]/).pop() || ''
    return { appPath: exePath, appName: base.replace(/\.exe$/i, '') }
  }

  const base = appPath.split(/[\\/]/).pop() || ''
  return { appPath, appName: base.replace(/\.exe$/i, '') }
}

async function getDefaultAppInfoForFile(
  filePath: string,
  _options?: FileAccessOptions,
): Promise<import('@profer/shared').DefaultAppInfo | null> {
  const { resolve } = await import('node:path')
  const absPath = resolve(filePath)

  const cacheKey = `${process.platform}:${extOf(filePath) || filePath}`
  if (defaultAppCache.has(cacheKey)) return defaultAppCache.get(cacheKey) ?? null

  let appPath = ''
  let appName = ''

  if (process.platform === 'darwin') {
    // 通过 swift + AppKit/NSWorkspace.urlForApplication(toOpen:) 调 LaunchServices。
    // 比 AppleScript 的 `default application of (file as alias)` 稳得多——后者在 macOS 14+
    // 经常返回 -1700（无法转 alias），即便文件存在、默认 App 已正确设置。
    // swift 通过 stdin 接收脚本，文件路径作为 argv[1]，杜绝任何字符串拼接注入。
    const swiftSrc = `import Foundation
import AppKit
let path = CommandLine.arguments.dropFirst().first ?? ""
let url = URL(fileURLWithPath: path)
if let appUrl = NSWorkspace.shared.urlForApplication(toOpen: url) {
  print(appUrl.path)
} else {
  exit(1)
}`
    const r = await runCmd('swift', ['-', absPath], { stdin: swiftSrc, timeoutMs: 6000 })
    if (r.status === 0) {
      appPath = r.stdout.trim().replace(/\/$/, '')
    }
    if (appPath.endsWith('.app')) {
      const base = appPath.split('/').pop() || ''
      appName = base.replace(/\.app$/, '')
    }
  } else if (process.platform === 'win32') {
    const info = await getWindowsDefaultAppInfo(filePath)
    console.log('[DefaultApp] win32 getWindowsDefaultAppInfo 结果:', info)
    if (!info) return cacheNull(cacheKey)
    appPath = info.isUwp ? absPath : info.appPath
    appName = info.appName
  } else {
    const mimeRes = await runCmd('xdg-mime', ['query', 'filetype', absPath])
    const mime = mimeRes.stdout.trim()
    if (!mime) return cacheNull(cacheKey)
    const defRes = await runCmd('xdg-mime', ['query', 'default', mime])
    const desktop = defRes.stdout.trim()
    if (!desktop) return cacheNull(cacheKey)
    const { homedir } = await import('node:os')
    const candidates = [
      `${homedir()}/.local/share/applications/${desktop}`,
      `/usr/share/applications/${desktop}`,
      `/usr/local/share/applications/${desktop}`,
    ]
    const { existsSync, readFileSync } = await import('node:fs')
    const desktopPath = candidates.find((p) => existsSync(p))
    if (!desktopPath) return cacheNull(cacheKey)
    const text = readFileSync(desktopPath, 'utf8')
    const execLine = text.split('\n').find((l) => l.startsWith('Exec='))?.slice(5) || ''
    const nameLine = text.split('\n').find((l) => l.startsWith('Name='))?.slice(5) || ''
    appPath = execLine.split(/\s+/)[0] || ''
    appName = nameLine || (appPath.split('/').pop() ?? '')
  }

  if (!appPath || !appName) {
    console.log('[DefaultApp] appPath 或 appName 为空，返回 null. appPath=%s appName=%s', appPath, appName)
    return cacheNull(cacheKey)
  }

  const iconDataUrl = await getAppIconDataUrl(appPath).catch((e) => { console.warn('[DefaultApp] getAppIconDataUrl 失败:', e); return '' })
  console.log('[DefaultApp] iconDataUrl 长度:', iconDataUrl?.length)
  if (!iconDataUrl) return cacheNull(cacheKey)

  const info: import('@profer/shared').DefaultAppInfo = { name: appName, appPath, iconDataUrl }
  defaultAppCache.set(cacheKey, info)
  return info
}

function cacheNull(key: string): null {
  defaultAppCache.set(key, null)
  return null
}

/**
 * 解析应用图标变体的文件路径
 */
export { resolveAppIconPath } from './lib/app-icon-service'

let _ipcHandlersRegistered = false

// 测试可注入主窗口 getter；生产默认使用 index.ts 持有的主窗口引用。
let mainWindowGetter: MainWindowGetter = getMainWindow

export function setIpcMainWindowGetter(getter: MainWindowGetter): void {
  mainWindowGetter = getter
}

function assertSensitiveAgentIpcSender(event: { sender: { isDestroyed(): boolean } }): void {
  // 多窗口：任意已注册的主应用窗口都是合法来源；
  // 保留 getter 兼容测试注入与单窗口降级路径。
  if (isMainAppWindowSender(event.sender as import('electron').WebContents)) return
  assertMainWindowSender(event, mainWindowGetter)
}

let rendererReadyHandler: ((sender: WebContents) => void) | null = null

/** 向仍存活的 renderer 广播工作区列表变化；与 preload 监听保持同一契约。 */
function broadcastAgentWorkspacesChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(AGENT_IPC_CHANNELS.WORKSPACES_CHANGED)
    }
  }
}

export function setRendererReadyHandler(handler: ((sender: WebContents) => void) | null): void {
  rendererReadyHandler = handler
}


function projectCoreSessionMeta(session: import('./lib/core-client').CoreSession, coreId: string): AgentSessionMeta {
  const safe = buildAgentSessionUiProjection({ ...session, agentRuntime: isAgentRuntime(session.agentRuntime) ? session.agentRuntime : undefined,
    createdAt: session.createdAt ?? 0, updatedAt: session.updatedAt ?? 0 } as AgentSessionMeta)
  const id = namespaceCoreSessionId(session.id, coreId)
  const projected = projectRemoteRunEvent({ kind: 'agent_event', sessionId: session.id,
    payload: { kind: 'session_projection', operation: 'upsert', session: safe } }, id)?.eventPayload?.session
  if (!projected || typeof projected !== 'object') throw new Error('Core会话投影失败')
  // metadata 的可选字段用 undefined；投影协议用 null，两者在 IPC 边界统一。
  return Object.fromEntries(Object.entries(projected).filter(([key, value]) => key !== 'schemaVersion' && value !== null)) as AgentSessionMeta
}

async function routeSessionUiActionToCore(sessionId: string, action: import('@profer/shared').AgentSessionUiAction): Promise<AgentSessionMeta | null> {
  if (getCurrentCoreTargetId() !== 'local') {
    const remote = parseCoreSessionId(sessionId)
    const client = getActiveCoreClient()
    if (!remote || remote.coreId !== currentCoreId() || !client) throw new Error('当前远程会话不可用')
    const updated = await client.applySessionUiAction(remote.sessionId, action)
    return { ...updated, id: sessionId } as AgentSessionMeta
  }
  const client = getLocalCoreClient()
  if (!client && !isLocalCoreEnabled()) return null
  if (!client) throw new Error('本地Core未就绪')
  return await client.applySessionUiAction(sessionId, action) as AgentSessionMeta
}

async function routeSessionMetaToCore(sessionId: string, patch: Parameters<import('./lib/core-client').CoreClient['updateSessionMeta']>[1]): Promise<AgentSessionMeta | null> {
  if (getCurrentCoreTargetId() !== 'local') {
    const remote = parseCoreSessionId(sessionId)
    const client = getActiveCoreClient()
    if (!remote || remote.coreId !== currentCoreId() || !client) throw new Error('当前远程会话不可用')
    return { ...await client.updateSessionMeta(remote.sessionId, patch), id: sessionId } as AgentSessionMeta
  }
  const client = getLocalCoreClient()
  if (!client && !isLocalCoreEnabled()) return null
  if (!client) throw new Error('本地Core未就绪')
  return await client.updateSessionMeta(sessionId, patch) as AgentSessionMeta
}

function resolveSessionCoreRoute(sessionId: string): { client: import('./lib/core-client').CoreClient; sessionId: string; coreId?: string } | null {
  const remote = parseCoreSessionId(sessionId)
  if (getCurrentCoreTargetId() !== 'local') {
    const client = getActiveCoreClient()
    if (!client || !remote || remote.coreId !== currentCoreId()) throw new Error('会话不属于当前Core或连接不可用')
    return { client, sessionId: remote.sessionId, coreId: remote.coreId }
  }
  if (remote) throw new Error('远程会话不能由本机Core处理')
  const client = getLocalCoreClient()
  if (!client && !isLocalCoreEnabled()) return null
  if (!client) throw new Error('本地Core未就绪')
  return { client, sessionId }
}

function assertLocalCoreTarget(operation: string): void {
  if (getCurrentCoreTargetId() !== 'local') {
    throw new Error(`当前远程内核尚不支持${operation}，请切回本机内核`)
  }
}

/** 远程路径不得进入桌面本机文件系统。先于路径解析、对话框和磁盘访问执行。 */
function assertLocalWorkspaceFiles(): void {
  assertLocalCoreTarget('工作区文件操作')
}

export function registerIpcHandlers(): void {
  // 幂等守卫：正常启动与启动失败降级路径（index.ts:520 / index.ts:748）都会调用本函数。
  // ipcMain.handle 会按 channel 去重覆盖，但 ipcMain.on / nativeTheme.on / setInterval 等副作用
  // 不会去重，重复调用会累积监听器和定时器（内存泄露）。此守卫确保只注册一次。
  if (_ipcHandlersRegistered) {
    console.log('[IPC] IPC 处理器已注册，跳过重复注册')
    return
  }
  _ipcHandlersRegistered = true

  registerVisualizationIpc({
    getMainWindow: mainWindowGetter,
    isAllowedSender: (sender) => isMainAppWindowSender(sender),
    route: createVisualizationCoreRoute(),
  })

  restoreGoalStatesOnce()

  // 只发会话失效通知。命令与日志由所属会话按需读取。
  piBackgroundTaskManager.onCommandsChanged((sessionId) => {
    if (getCurrentCoreTargetId() !== 'local') return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && isMainAppWindowSender(window.webContents)) {
        window.webContents.send(AGENT_IPC_CHANNELS.BACKGROUND_COMMANDS_CHANGED, sessionId)
      }
    }
  })

  onRuntimeProcessRegistryChanged((sessionId) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(AGENT_IPC_CHANNELS.RUNTIME_PROCESSES_CHANGED, { sessionId })
      }
    }
  })

  console.log('[IPC] 正在注册 IPC 处理器...')

  // ===== 运行时 / Git 相关 =====
  registerRuntimeGitIpc({
    normalizeFileAccessOptions,
    ensurePathAllowed,
    isPathAllowed,
    ensurePathAllowedWithWorktree,
    onRendererReady: (sender) => rendererReadyHandler?.(sender),
  })

  // ===== 本地终端（命令行 Tab）=====
  // 终端只在 Electron 本机存在：PTY 由 utilityProcess 承载，远端 Core 会话不提供入口。
  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.CREATE,
    async (event, input: TerminalCreateInput): Promise<TerminalState> => {
      assertSensitiveAgentIpcSender(event)
      return createTerminal(input, event.sender)
    }
  )

  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.INPUT,
    async (event, input: TerminalInput): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input.terminalId !== 'string') throw new Error('终端输入参数无效')
      await writeTerminal(input)
    }
  )

  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.RESIZE,
    async (event, input: TerminalResizeInput): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input.terminalId !== 'string') throw new Error('终端尺寸参数无效')
      await resizeTerminal(input)
    }
  )

  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.KILL,
    async (event, terminalId: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof terminalId !== 'string') throw new Error('终端 ID 无效')
      killTerminal(terminalId)
    }
  )

  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.SNAPSHOT,
    async (event, terminalId: string): Promise<TerminalSnapshot> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof terminalId !== 'string') throw new Error('终端 ID 无效')
      return getTerminalSnapshot(terminalId)
    }
  )

  ipcMain.handle(
    TERMINAL_IPC_CHANNELS.LIST,
    async (event): Promise<TerminalState[]> => {
      assertSensitiveAgentIpcSender(event)
      return listTerminalsForOwner(event.sender.id)
    }
  )

  // 打开独立预览窗口
  ipcMain.handle(
    IPC_CHANNELS.OPEN_DETACHED_PREVIEW,
    async (event, input: DetachedPreviewWindowInput): Promise<string | null> => {
      if (!input || typeof input.sessionId !== 'string' || typeof input.filePath !== 'string' || typeof input.dirPath !== 'string') {
        console.warn('[IPC] preview:open-detached 收到无效参数')
        return null
      }
      const { openDetachedPreviewWindow } = await import('./lib/detached-preview-window')
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      return openDetachedPreviewWindow(input, sourceWindow)
    }
  )

  // 获取独立预览窗口数据
  ipcMain.handle(
    IPC_CHANNELS.GET_DETACHED_PREVIEW_DATA,
    async (_, previewId: string) => {
      if (!previewId || typeof previewId !== 'string') return null
      const { getDetachedPreviewWindowData } = await import('./lib/detached-preview-window')
      return getDetachedPreviewWindowData(previewId)
    }
  )

  // 截图导出
  ipcMain.handle(
    IPC_CHANNELS.SCREENSHOT_CAPTURE,
    async (_, input: { html: string; isDark: boolean; width?: number; mode: 'clipboard' | 'file'; css?: string; themeClass?: string }) => {
      const { captureScreenshot } = await import('./lib/screenshot-service')
      return captureScreenshot(input)
    }
  )

  // 在系统默认浏览器中打开外部链接
  ipcMain.handle(
    IPC_CHANNELS.OPEN_EXTERNAL,
    async (_, url: string): Promise<void> => {
      if (!url || typeof url !== 'string') {
        console.warn('[IPC] shell:open-external 收到无效的 URL')
        return
      }
      // 仅允许标准 http/https URL，防止畸形协议被交给系统处理。
      const safeUrl = parseHttpUrl(url)
      if (!safeUrl) {
        console.warn('[IPC] shell:open-external 仅支持 http/https 协议:', url)
        return
      }
      await shell.openExternal(safeUrl)
    }
  )

  // 用系统默认应用打开任意文件（appName 需在 KNOWN_EDITORS 白名单内）
  ipcMain.handle(
    IPC_CHANNELS.SYSTEM_OPEN_FILE,
    async (_, filePath: string, appName?: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const options = normalizeFileAccessOptions(access)
      const candidateBasePaths = options?.candidateBasePaths
      // 相对路径从候选基础目录解析（匹配工作区路径），而非 process.cwd()
      const { resolveTargetPath } = await import('./lib/file-preview-service')
      const absPath = resolveTargetPath(filePath, candidateBasePaths?.length ? candidateBasePaths : undefined)
      if (!isPathAllowed(absPath, options)) {
        console.warn('[IPC] shell:system-open-file 拒绝越界路径:', absPath)
        return
      }
      if (process.platform === 'darwin') {
        const { spawnSync } = await import('node:child_process')
        if (appName) {
          if (!KNOWN_EDITORS.includes(appName)) {
            console.warn('[IPC] shell:system-open-file 拒绝未知应用:', appName)
            return
          }
          spawnSync('open', ['-a', appName, absPath], { timeout: 5000 })
        } else {
          spawnSync('open', [absPath], { timeout: 5000 })
        }
      } else {
        const errMsg = await shell.openPath(absPath)
        if (errMsg) console.warn('[IPC] shell:system-open-file 打开失败:', errMsg)
      }
    }
  )

  // 扫描系统中的编辑器应用（仅 macOS）
  ipcMain.handle(
    IPC_CHANNELS.SCAN_EDITORS,
    async (): Promise<import('@profer/shared').EditorApp[]> => {
      if (process.platform !== 'darwin') return []
      const { existsSync } = await import('node:fs')
      const { homedir } = await import('node:os')
      const home = homedir()

      const editors = KNOWN_EDITORS.map((name) => {
        const searchPaths = name === 'Xcode' || name === 'TextEdit'
          ? [`/Applications/${name}.app`]
          : [`/Applications/${name}.app`, `${home}/Applications/${name}.app`]
        return { name, paths: searchPaths }
      })

      return editors
        .filter((e) => e.paths.some((p) => existsSync(p)))
        .map((e) => ({ name: e.name, path: e.paths.find((p) => existsSync(p))! }))
    }
  )

  // 查询某个文件在本机的默认打开应用信息（带图标）
  ipcMain.handle(
    IPC_CHANNELS.GET_DEFAULT_APP_FOR_FILE,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<import('@profer/shared').DefaultAppInfo | null> => {
      if (!filePath || typeof filePath !== 'string') return null
      try {
        const { expandHomeDirectory } = await import('./lib/file-preview-service')
        const options = normalizeFileAccessOptions(access)
        // Agent 输出常用 `~/...` 写法；LaunchServices 查询需要真实路径
        const targetPath = expandHomeDirectory(filePath)
        if (options && !isPreviewPathAllowed(targetPath, options)) {
          console.warn('[IPC] shell:get-default-app-for-file 拒绝系统/凭据敏感路径:', targetPath)
          return null
        }
        console.log('[IPC] get-default-app-for-file 收到请求:', targetPath)
        const result = await getDefaultAppInfoForFile(targetPath, options)
        console.log('[IPC] get-default-app-for-file 返回:', result ? `name=${result.name} appPath=${result.appPath} iconLen=${result.iconDataUrl?.length}` : 'null')
        return result
      } catch (err) {
        console.warn('[IPC] shell:get-default-app-for-file 失败:', err)
        return null
      }
    }
  )

  // ===== 渠道管理相关 =====
  registerChannelIpc({
    channelNetworkRequests,
    invalidateCatalog: (catalog) => agentCatalogInvalidationPublisher.invalidate(catalog),
  })

  // ===== 对话管理相关 =====
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.LIST_CONVERSATIONS,
    async (_, includeArchived?: boolean, sideChatSessionId?: string): Promise<ConversationMeta[]> => {
      if (getCurrentCoreTargetId() !== 'local') return []
      return listConversations(includeArchived ?? false, sideChatSessionId)
    }
  )

  // 创建对话
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.CREATE_CONVERSATION,
    async (_, title?: string, modelId?: string, channelId?: string): Promise<ConversationMeta> => {
      if (getCurrentCoreTargetId() !== 'local') throw new Error('当前远程内核尚不支持 Chat 对话，请切回本机内核')
      return createConversation(title, modelId, channelId)
    }
  )

  // 创建侧聊
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT,
    async (_, sessionId: string): Promise<ConversationMeta> => {
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) throw new Error('侧聊会话参数无效')
      return createConversation(undefined, undefined, undefined, undefined, sessionId)
    }
  )

  // 获取对话消息
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_MESSAGES,
    async (_, id: string): Promise<ChatMessage[]> => {
      if (getCurrentCoreTargetId() !== 'local') throw new Error('当前远程内核尚不支持 Chat 消息，请切回本机内核')
      return getConversationMessagesFull(id)
    }
  )

  // 获取对话最近 N 条消息（分页加载）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_RECENT_MESSAGES,
    async (_, id: string, limit: number): Promise<RecentMessagesResult> => {
      return getRecentMessagesFull(id, limit)
    }
  )

  // 更新对话标题（用户手动命名：同时定稿锁定，自动命名窗口永久退让）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.UPDATE_TITLE,
    async (_, id: string, title: string): Promise<ConversationMeta> => {
      return updateConversationMeta(id, { title, titleLockedAt: Date.now() })
    }
  )

  // 自动命名窗口（Chat）：流结束后由主进程按前几轮有效用户消息生成/精修标题
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.AUTO_TITLE,
    async (_, input: AutoTitleConversationInput): Promise<ConversationMeta | null> => {
      if (!input || typeof input.conversationId !== 'string' || !input.conversationId.trim()) return null
      return autoTitleConversation(input)
    }
  )

  // 手动重新生成对话标题：绕过定稿锁定，用前几轮有效消息重命名并重新锁定
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.REGENERATE_TITLE,
    async (_, id: string, channelId?: string, modelId?: string): Promise<ConversationMeta | null> => {
      return regenerateConversationTitle(id, channelId, modelId)
    }
  )

  // 更新对话使用的模型/渠道
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.UPDATE_MODEL,
    async (_, id: string, modelId?: string, channelId?: string): Promise<ConversationMeta> => {
      return updateConversationMeta(id, { modelId, channelId })
    }
  )

  // 删除对话
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.DELETE_CONVERSATION,
    async (_, id: string): Promise<void> => {
      return deleteConversation(id)
    }
  )

  // 切换对话置顶状态
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.TOGGLE_PIN,
    async (_, id: string): Promise<ConversationMeta> => {
      const conversations = listConversations(true)
      const current = conversations.find((c) => c.id === id)
      if (!current) throw new Error(`对话不存在: ${id}`)
      const newPinned = !current.pinned
      // 置顶时自动取消归档
      const updates: Partial<ConversationMeta> = { pinned: newPinned }
      if (newPinned && current.archived) {
        updates.archived = false
      }
      // 置顶是展示状态切换，不算对话活跃：不刷新 updatedAt，避免置顶把旧对话顶成「刚刚」
      return updateConversationMeta(id, updates, { touchUpdatedAt: false })
    }
  )

  // 切换对话归档状态
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.TOGGLE_ARCHIVE,
    async (_, id: string): Promise<ConversationMeta> => {
      const conversations = listConversations(true)
      const current = conversations.find((c) => c.id === id)
      if (!current) throw new Error(`对话不存在: ${id}`)
      const newArchived = !current.archived
      // 归档时自动取消置顶
      const updates: Partial<ConversationMeta> = { archived: newArchived }
      if (newArchived && current.pinned) {
        updates.pinned = false
      }
      // 归档是展示状态切换，不算对话活跃：不刷新 updatedAt（取消归档不会把旧对话顶成「刚刚」）
      return updateConversationMeta(id, updates, { touchUpdatedAt: false })
    }
  )

  // 搜索对话消息内容
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SEARCH_MESSAGES,
    async (_, query: string) => {
      return searchConversationMessages(query)
    }
  )

  // 获取教程内容
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_TUTORIAL_CONTENT,
    async (): Promise<string | null> => {
      return getTutorialContent()
    }
  )

  // 创建欢迎对话（含教程附件）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.CREATE_WELCOME_CONVERSATION,
    async (): Promise<ConversationMeta | null> => {
      return createWelcomeConversation()
    }
  )

  // 获取“自建 FRP 服务器”教程内容
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_FRP_GUIDE_CONTENT,
    async (): Promise<string | null> => {
      return getFrpGuideContent()
    }
  )

  // 发送消息（触发 AI 流式响应）
  // 注意：通过 event.sender 获取 webContents 用于推送流式事件
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SEND_MESSAGE,
    async (event, input: ChatSendInput): Promise<void> => {
      if (getCurrentCoreTargetId() !== 'local') throw new Error('当前远程内核尚不支持 Chat 对话，请切回本机内核')
      await sendMessage(input, event.sender)
    }
  )

  // Durable requests belong to Core. The local legacy sender cannot provide an authoritative receipt.
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SUBMIT_REQUEST,
    async (): Promise<never> => { throw new Error('当前本机Chat入口不提供持久请求提交；不会伪造受理回执') },
  )
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.REQUEST_STATUS,
    async (): Promise<never> => { throw new Error('当前本机Chat入口不提供持久请求状态查询') },
  )

  // 中止生成
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.STOP_GENERATION,
    async (_, conversationId: string, runId?: string): Promise<void> => {
      stopGeneration(conversationId, runId)
    }
  )

  // 删除消息
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.DELETE_MESSAGE,
    async (_, conversationId: string, messageId: string): Promise<ChatMessage[]> => {
      return deleteMessage(conversationId, messageId)
    }
  )

  // 从指定消息开始截断（包含该消息）— 已废弃，仅保留兼容入口
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.TRUNCATE_MESSAGES_FROM,
    async (
      _,
      conversationId: string,
      messageId: string,
      preserveFirstMessageAttachments?: boolean,
    ): Promise<ChatMessage[]> => {
      console.warn('[IPC] TRUNCATE_MESSAGES_FROM 已废弃，请改用 forkBranchAt + setActivePath。')
      return truncateMessagesFrom(
        conversationId,
        messageId,
        preserveFirstMessageAttachments ?? false,
      )
    }
  )

  // 获取当前激活分支（线性消息流）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_BRANCH,
    async (_, conversationId: string): Promise<ChatMessage[]> => {
      return getConversationBranch(conversationId)
    }
  )

  // 设置激活分支
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SET_ACTIVE_PATH,
    async (_, conversationId: string, path: string[]) => {
      setActivePath(conversationId, path)
      return getConversationBranch(conversationId)
    }
  )

  // 获取全量分支树快照
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_BRANCH_TREE,
    async (_, conversationId: string) => {
      return getBranchTree(conversationId)
    }
  )

  // 在 anchorId 的兄弟位置 fork 一条新 user message（用于重发/编辑重发）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.FORK_BRANCH_AT,
    async (
      _,
      conversationId: string,
      anchorId: string,
      payload: { role: 'user'; content: string; attachments?: ChatMessage['attachments'] },
    ): Promise<ChatMessage> => {
      return forkBranchAt(conversationId, anchorId, payload)
    }
  )

  // 按 ID 取单条消息的完整 content（BranchTreeView hover popover 用）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GET_MESSAGE_CONTENT,
    async (_, conversationId: string, messageId: string): Promise<string | null> => {
      return getMessageContentFull(conversationId, messageId)
    }
  )

  // 更新上下文分隔线
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.UPDATE_CONTEXT_DIVIDERS,
    async (_, conversationId: string, dividers: string[]): Promise<ConversationMeta> => {
      return updateContextDividers(conversationId, dividers)
    }
  )

  // 生成对话标题
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.GENERATE_TITLE,
    async (_, input: GenerateTitleInput): Promise<string | null> => {
      return generateTitle(input)
    }
  )

  // ===== 附件管理相关 =====

  // 保存附件到本地
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SAVE_ATTACHMENT,
    async (_, input: AttachmentSaveInput): Promise<AttachmentSaveResult> => {
      return saveAttachment(input)
    }
  )

  // 读取附件（返回 base64）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.READ_ATTACHMENT,
    async (_, localPath: string): Promise<string> => {
      return readAttachmentAsBase64(localPath)
    }
  )

  // 复制图片到系统剪贴板。
  // 走主进程 clipboard.writeImage 而非渲染层 navigator.clipboard.write：后者依赖窗口聚焦
  // 与剪贴板权限，Electron 里窗口失焦时静默失败；主进程没有这个限制。
  // 复用 readAttachmentAsBase64 的安全目录校验，非法路径直接抛错由渲染层提示。
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.COPY_IMAGE,
    async (_, localPath: string): Promise<boolean> => {
      const base64 = readAttachmentAsBase64(localPath)
      const { clipboard, nativeImage } = await import('electron')
      const image = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'))
      if (image.isEmpty()) return false
      clipboard.writeImage(image)
      return true
    }
  )

  // 另存图片到用户选择的位置（原生 Save As 对话框）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SAVE_IMAGE_AS,
    async (event, localPath: string, defaultFilename: string): Promise<boolean> => {
      const { dialog, BrowserWindow } = await import('electron')
      const { writeFileSync } = await import('node:fs')
      const { extname: pathExtname } = await import('node:path')

      const win = BrowserWindow.fromWebContents(event.sender)
      const ext = pathExtname(defaultFilename).replace('.', '').toLowerCase()
      const filterMap: Record<string, string> = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP', bmp: 'BMP' }
      const filterName = filterMap[ext] ?? 'Image'

      const result = await dialog.showSaveDialog(win ?? BrowserWindow.getFocusedWindow()!, {
        defaultPath: defaultFilename,
        filters: [
          { name: `${filterName} 图片`, extensions: [ext || 'png'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) return false

      const base64 = readAttachmentAsBase64(localPath)
      writeFileSync(result.filePath, Buffer.from(base64, 'base64'))
      return true
    }
  )

  // 保存应用内置资源文件到用户选择的位置（原生 Save As 对话框）
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.SAVE_RESOURCE_FILE_AS,
    async (event, resourceRelativePath: string, defaultFilename: string): Promise<boolean> => {
      const { dialog, BrowserWindow } = await import('electron')
      const { writeFileSync, readFileSync, existsSync } = await import('node:fs')
      const { join, normalize, sep, extname: pathExtname } = await import('node:path')

      // 解析到应用内置 resources 目录（dev 用 __dirname/resources，prod 用 process.resourcesPath）
      const resourcesDir = normalize(getBundledResourcesDir())
      const fullPath = normalize(join(resourcesDir, resourceRelativePath))

      // 安全校验：防止路径穿越（追加 sep 防止 resources-evil 绕过）
      if (!fullPath.startsWith(resourcesDir + sep)) {
        throw new Error('Path traversal not allowed')
      }
      if (!existsSync(fullPath)) {
        throw new Error(`Resource not found: ${resourceRelativePath}`)
      }

      const win = BrowserWindow.fromWebContents(event.sender)
      const ext = pathExtname(defaultFilename).replace('.', '').toLowerCase()
      const filterMap: Record<string, string> = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP' }
      const filterName = filterMap[ext] ?? 'Image'

      const result = await dialog.showSaveDialog(win ?? BrowserWindow.getFocusedWindow()!, {
        defaultPath: defaultFilename,
        filters: [
          { name: `${filterName} 图片`, extensions: [ext || 'png'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) return false

      writeFileSync(result.filePath, readFileSync(fullPath))
      return true
    }
  )

  // 删除附件
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.DELETE_ATTACHMENT,
    async (_, localPath: string): Promise<void> => {
      deleteAttachment(localPath)
    }
  )

  // 打开文件选择对话框
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.OPEN_FILE_DIALOG,
    async (): Promise<FileDialogResult> => {
      return openFileDialog()
    }
  )

  // 提取附件文档的文本内容
  registerCoreChatHandler(
    CHAT_IPC_CHANNELS.EXTRACT_ATTACHMENT_TEXT,
    async (_, localPath: string): Promise<string> => {
      return extractTextFromAttachment(localPath)
    }
  )

  // ===== 用户档案相关 =====
  registerUserProfileIpc()

  // ===== 皮肤相关 =====
  registerSkinIpc()

  // ===== 应用设置相关 =====
  registerCoreTargetIpc(assertSensitiveAgentIpcSender)
  registerExecutionEnvironmentIpc(assertSensitiveAgentIpcSender)
  registerSettingsIpc()
  registerComputerIpc(assertSensitiveAgentIpcSender)

  // ===== 远程连接（配对 / FRP）相关 =====
  ipcMain.handle('remote:pairing-qr', async () => getRemotePairingQr())
  ipcMain.handle('remote:pairing-audit', async () => getRemotePairingAudit())
  ipcMain.handle('remote:bindings', async () => getRemoteBindings())
  ipcMain.handle('remote:revoke', async (_event, id: string) => { if (typeof id !== 'string') throw new Error('设备ID无效'); removeRemoteBinding(id) })
  ipcMain.handle('remote:frp', async (_event, action: string, input?: FrpConfig | string) => {
    const remote = getRemoteServiceStatus()
    switch (action) {
      case 'status': return getFrpStatus()
      case 'save': if (!input || typeof input !== 'object') throw new Error('配置无效'); return saveFrpConfig(input, remote.token)
      case 'check': return checkFrpReleases()
      case 'install': if (typeof input !== 'string') throw new Error('版本无效'); return installFrp(input)
      case 'rollback': return rollbackFrp()
      case 'start': if (!remote.running) throw new Error('请先开启移动模式'); if (input && typeof input === 'object') await saveFrpConfig(input, remote.token); return startRemoteFrp()
      case 'rotate-tls': return rotateRemoteTls()
      case 'generate': if (input && typeof input === 'object') await saveFrpConfig(input, remote.token); return generateFrpMaterial()
      case 'regenerate': if (input && typeof input === 'object') await saveFrpConfig(input, remote.token); return regenerateFrpMaterial()
      case 'deployment-instructions': return copyFrpDeploymentInstructions()
      case 'deployment-instructions-text': if (input && typeof input === 'object') await saveFrpConfig(input, remote.token); return getFrpDeploymentInstructions()
      case 'stop': await stopFrp(); return getFrpStatus()
      case 'export': if (input && typeof input === 'object') await saveFrpConfig(input, remote.token); return exportFrpDeployment()
      case 'test': if (!remote.token) throw new Error('请先开启移动模式'); return testFrpEndpoint(getRemoteProfile(), remote.token, getRemoteTlsCertificate())
      default: throw new Error('未知 FRP 操作')
    }
  })

  // ===== 自定义通知音效 =====
  registerNotificationSoundIpc()

  // ===== Scratch Pad 持久化 =====
  registerScratchPadIpc()

  // ===== 应用图标切换 =====
  registerAppIconIpc()

  // ===== Dock/Launcher 角标 =====
  registerDockBadgeIpc()

  // ===== 环境检测相关 =====
  registerEnvironmentIpc()

  // ===== 第三方安装包（Git / Node.js）相关 =====
  registerInstallerIpc()

  // ===== 代理配置相关 =====
  registerProxyIpc()

  // ===== Agent 会话管理相关 =====

  // 获取 Agent 会话列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_SESSIONS,
    async (_, includeArchived?: boolean): Promise<AgentSessionMeta[]> => {
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        if (!client) throw new Error('当前远程内核未连接')
        const coreId = currentCoreId()
        if (!coreId) throw new Error('当前远程内核身份未确认')
        const sessions = await client.listSessions({ includeArchived: includeArchived === true })
        if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCurrentCoreTargetId() === 'local') throw new Error('Core已切换，丢弃旧会话列表')
        const summary = sessions.filter(session => includeArchived || !session.archived).map(session => projectCoreSessionMeta(session, coreId))
        if (!includeArchived) saveCatalogSessions(catalogCacheTarget(), summary)
        return summary
      }
      const localCoreClient = getLocalCoreClient()
      if (localCoreClient || isLocalCoreEnabled()) {
        if (!localCoreClient) throw new Error('本地Core未就绪')
        const sessions = await localCoreClient.listSessions({ includeArchived: includeArchived === true })
        const summary = sessions.filter(session => includeArchived || !session.archived).map(session => toAgentSessionSummary({
          ...session,
          agentRuntime: isAgentRuntime(session.agentRuntime) ? session.agentRuntime : undefined,
        } as AgentSessionMeta))
        if (!includeArchived) saveCatalogSessions(catalogCacheTarget(), summary)
        return summary
      }
      // 列表不下发 Pi 检查点/分叉映射（约占载荷 90%），需要的界面走专用查询。
      const sessions = listAgentSessions(includeArchived ?? false).map(toAgentSessionSummary)
      // 启动所有已有附加目录的文件监听
      for (const session of sessions) {
        if (session.attachedDirectories) {
          for (const dir of session.attachedDirectories) {
            watchAttachedDirectory(dir)
          }
        }
      }
      return sessions
    }
  )

  // 会话索引健康状态：损坏时列表已降级为空，UI 据此展示修复入口。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_INDEX_STATUS,
    async (): Promise<SessionIndexStatus> => getAgentSessionIndexStatus(),
  )

  // 修复会话索引：从同目录备份恢复，或从 agent-sessions/*.jsonl 重建。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REPAIR_SESSION_INDEX,
    async (event, input: SessionIndexRepairInput) => {
      assertMainWindowSender(event, getMainWindow)
      return repairAgentSessionIndex(input)
    },
  )

  // 轻量：对话 + Agent 会话的归档计数（不传输 meta 列表）
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.GET_ARCHIVED_COUNTS,
    async (): Promise<{ conversations: number; agentSessions: number }> => {
      return {
        conversations: countArchivedConversations(),
        agentSessions: countArchivedAgentSessions(),
      }
    }
  )

  // 单个 Agent 会话 meta（归档会话打开时兜底读取；不存在返回 null）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_META,
    async (_, id: string): Promise<AgentSessionMeta | null> => {
      if (getCurrentCoreTargetId() !== 'local') {
        const remote = parseCoreSessionId(id)
        const coreId = currentCoreId()
        const client = getActiveCoreClient()
        if (!remote || !coreId || remote.coreId !== coreId || !client) throw new Error('当前远程会话不可用')
        const session = (await client.listSessions()).find(item => item.id === remote.sessionId)
        if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCurrentCoreTargetId() === 'local') throw new Error('Core已切换，丢弃旧会话信息')
        return session ? projectCoreSessionMeta(session, coreId) : null
      }
      if (typeof id !== 'string' || !id.trim()) return null
      const localCoreClient = getLocalCoreClient()
      if (localCoreClient || isLocalCoreEnabled()) {
        if (!localCoreClient) throw new Error('本地Core未就绪')
        return ((await localCoreClient.listSessions()).find(session => session.id === id) as AgentSessionMeta | undefined) ?? null
      }
      return getAgentSessionMeta(id) ?? null
    }
  )

  // 回合结束输入建议：持久化在桌面配置目录，重启/重开会话后恢复。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_TURN_SUGGESTION,
    (_event, sessionId: string): string | null => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return null
      return getPersistedTurnSuggestion(sessionId)
    }
  )
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CLEAR_TURN_SUGGESTION,
    (_event, sessionId: string): void => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return
      clearPersistedTurnSuggestion(sessionId)
    }
  )

  // 渲染进程上报「当前选区是否可引用」：只用于右键菜单是否出现「引用到输入框」。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_QUOTEABLE_SELECTION,
    async (event, enabled: boolean): Promise<void> => {
      setQuoteableSelection(event.sender.id, Boolean(enabled))
    }
  )

  // 创建 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_SESSION,
    async (_, title?: string, channelId?: string, workspaceId?: string, modelId?: string, presetId?: string, reuseWorkspaceSession = false): Promise<AgentSessionMeta> => {
      // Core 要求会话显式归属工作区；渲染层切换模式时工作区可能尚未恢复，按已保存选择/首个可见工作区解析。
      const resolveCoreSessionWorkspace = async (client: import('./lib/core-client').CoreClient): Promise<string> => {
        if (workspaceId) return workspaceId
        const workspaces = await client.listWorkspaces()
        const visible = workspaces.filter(workspace => !workspace.archived)
        const preferred = visible.find(workspace => workspace.id === getSettings().agentWorkspaceId) ?? visible[0]
        if (!preferred) throw new Error('当前内核没有可用工作区，请先创建工作区')
        return preferred.id
      }
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        if (!client) throw new Error('当前远程内核未连接')
        const coreId = currentCoreId()
        const generation = getCoreTargetGeneration()
        if (!coreId) throw new Error('当前远程内核身份未确认')
        const resolvedWorkspaceId = await resolveCoreSessionWorkspace(client)
        const remote = reuseWorkspaceSession
          ? await client.ensureWorkspaceSession({ workspaceId: resolvedWorkspaceId, channelId, modelId })
          : await client.createSession({ useCoreDefaults: true, runtime: 'pi', title, channelId, modelId, workspaceId: resolvedWorkspaceId, presetId })
        if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，忽略旧会话创建响应')
        const session = { ...remote, id: namespaceCoreSessionId(remote.id, coreId), title: remote.title, agentRuntime: isAgentRuntime(remote.agentRuntime) ? remote.agentRuntime : undefined,
          ...(remote.workspaceId ? { workspaceId: remote.workspaceId } : {}),
          ...(remote.channelId ? { channelId: remote.channelId } : {}), ...(remote.modelId ? { modelId: remote.modelId } : {}),
          ...(remote.presetId ? { presetId: remote.presetId } : {}), ...(remote.presetReference ? { presetReference: remote.presetReference } : {}),
          createdAt: remote.createdAt ?? Date.now(), updatedAt: remote.updatedAt ?? Date.now(),
        } as AgentSessionMeta
        // 与桌面会话一致：创建后即建镜像群；关闭镜像时内部 no-op。
        assertPiExecution('pi', classifyAgentHistory(session.agentRuntime))
        ensureCoreSessionMirror(session)
        return session
      }
      const localCoreClient = getLocalCoreClient()
      if (localCoreClient || isLocalCoreEnabled()) {
        if (!localCoreClient) throw new Error(localCoreNotReadyMessage())
        const generation = getCoreTargetGeneration()
        const resolvedWorkspaceId = await resolveCoreSessionWorkspace(localCoreClient)
        const session = reuseWorkspaceSession
          ? await localCoreClient.ensureWorkspaceSession({ workspaceId: resolvedWorkspaceId, channelId, modelId })
          : await localCoreClient.createSession({ useCoreDefaults: true, runtime: 'pi', title, channelId, modelId, workspaceId: resolvedWorkspaceId, presetId })
        if (getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== localCoreClient || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，忽略旧会话创建响应')
        // 与桌面会话一致：创建后即建镜像群；关闭镜像时内部 no-op。
        assertPiExecution('pi', classifyAgentHistory(session.agentRuntime))
        ensureCoreSessionMirror(session as AgentSessionMeta)
        return session as AgentSessionMeta
      }
      // 桌面首次启动或切换模式时，渲染层可能尚未恢复工作区。先确定归属再选预设，不能落到主目录。
      if (!workspaceId) {
        const visible = listAgentWorkspaces().filter(workspace => !workspace.archived)
        const savedId = getSettings().agentWorkspaceId
        workspaceId = (visible.find(workspace => workspace.id === savedId)
          ?? visible.find(workspace => workspace.slug === 'default') ?? visible[0])?.id
        if (!workspaceId) throw new Error('当前没有可用工作区，请先创建工作区')
      }
      const workspaceSlug = getAgentWorkspace(workspaceId)?.slug
      const effectivePresetId = presetId?.trim() || getDefaultPresetId(workspaceSlug) || undefined
      const session = createAgentSession(title, channelId, workspaceId, modelId, DEFAULT_AGENT_RUNTIME, false, effectivePresetId)
      feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
        console.error('[飞书 Session 镜像] 新会话建群失败:', error)
      })
      return session
    }
  )

  // 交接当前会话：撰写文档 → 新建会话（沿用执行前提），首轮 prompt 由渲染层发出
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_HANDOFF_SESSION,
    async (event, request: AgentSessionHandoffRequest, ...scope: unknown[]): Promise<AgentSessionHandoffResult> => {
      assertSensitiveAgentIpcSender(event)
      if (!request || typeof request.sessionId !== 'string' || !request.sessionId) throw new Error('无效的会话交接参数')
      // Core 接管的会话由 Core 撰写文档并新建会话；桌面不再读写目标端文件。
      const route = captureCoreDomainRoute([request.sessionId, ...scope])
      if (route) {
        const result = await route.dispatch<AgentSessionHandoffResult>('createHandoffSession', [route.rawSessionId(request.sessionId)])
        return {
          ...result,
          session: { ...result.session, id: route.projectSessionId(result.session.id) },
          fromSessionId: route.projectSessionId(result.fromSessionId),
        }
      }
      const result = await createHandoffSession(request.sessionId)
      feishuBridgeManager.ensureSessionMirror(result.session).catch((error) => {
        console.error('[飞书 Session 镜像] 交接会话建群失败:', error)
      })
      return result
    }
  )

  // Agent 预设：主进程缓存 + stale-while-revalidate。有缓存时立即返回，Core 慢/忙不阻塞菜单。
  const presetRefreshes = new Set<string>()
  const PRESET_REVALIDATE_MS = 10_000
  ipcMain.handle(AGENT_PRESET_IPC_CHANNELS.LIST_PRESETS, async (_event, ...input: unknown[]): Promise<AgentPreset[]> => {
    const workspaceSlug = typeof input[0] === 'string' ? input[0] as string : undefined
    const includeInactiveGlobal = input[1] === true
    const target = catalogCacheTarget()
    const cached = includeInactiveGlobal ? null : readCatalogPresets(target, workspaceSlug)
    const fetchFresh = async (): Promise<AgentPreset[]> => {
      const list = await routeCoreResourceOrFallback(
        AGENT_PRESET_IPC_CHANNELS.LIST_PRESETS, input,
        ((slug?: string, inactive = false) => listAgentPresets(slug, inactive)) as never,
      ) as AgentPreset[]
      if (!includeInactiveGlobal) saveCatalogPresets(target, workspaceSlug, list)
      return list
    }
    if (cached) {
      const key = `${target.id}:${target.coreId ?? ''}:${workspaceSlug ?? ''}`
      if (Date.now() - cached.savedAt > PRESET_REVALIDATE_MS && !presetRefreshes.has(key)) {
        presetRefreshes.add(key)
        void fetchFresh()
          .catch(error => console.warn('[Preset] 后台刷新失败:', error instanceof Error ? error.message : error))
          .finally(() => presetRefreshes.delete(key))
      }
      return cached.presets
    }
    return await fetchFresh()
  })

  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.LIST_GLOBAL_PRESETS, async (): Promise<AgentPreset[]> => listGlobalAgentPresets())

  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.GET_REFERENCE_REPORT, async (_, reference: PresetReference): Promise<PresetReferenceReport> => {
    const local = getCurrentCoreTargetId() === 'local'
    const client = local ? getLocalCoreClient() : getActiveCoreClient()
    if (!client) {
      if (local && isLocalCoreEnabled()) throw new Error(localCoreNotReadyMessage())
      return getPresetReferenceReport(reference)
    }
    // 会话与自动化归所属 Core：引用报告必须用 Core 的数据，避免桌面旧账本抛错或漏判。
    const [sessions, automations] = await Promise.all([
      client.listSessions(),
      client.automationRequest<Array<{ id: string; workspaceId?: string; presetId?: string; presetReference?: PresetReference }>>('list').catch(() => []),
    ])
    return getPresetReferenceReport(reference, {
      sessions: sessions.map(session => ({
        id: session.id, workspaceId: session.workspaceId, presetId: session.presetId, presetReference: session.presetReference,
      })),
      automations,
    })
  })

  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.DELETE_GLOBAL_PRESET, async (_, reference: PresetReference): Promise<void> => {
    return deleteGlobalAgentPreset(reference)
  })

  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.COPY_TO_WORKSPACE, async (_, reference: PresetReference, workspaceSlug: string, name?: string): Promise<AgentPreset> => {
    return copyPresetToWorkspace(reference, workspaceSlug, name)
  })

  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.CREATE_GLOBAL_PRESET, async (_, input: AgentPresetCreateInput): Promise<AgentPreset> => createGlobalAgentPreset(input))
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.PROMOTE_WORKSPACE_PRESET_TO_GLOBAL, async (_, workspaceSlug: string, presetId: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy = true): Promise<AgentPreset> => promoteWorkspacePresetToGlobal(workspaceSlug, presetId, targetWorkspaceSlugs, keepWorkspaceCopy))
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.UPDATE_GLOBAL_PRESET, async (_, presetId: string, updates: AgentPresetUpdateInput): Promise<AgentPreset> => updateGlobalAgentPreset(presetId, updates))
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.SET_DEFAULT_REFERENCE, async (_, workspaceSlug: string, reference: PresetReference): Promise<PresetReference> => setDefaultPresetReference(workspaceSlug, reference))
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.ENABLE_GLOBAL_IN_WORKSPACE, async (_, workspaceSlug: string, reference: PresetReference): Promise<void> => enableGlobalPresetInWorkspace(workspaceSlug, reference))
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.DISABLE_GLOBAL_IN_WORKSPACE, async (_, workspaceSlug: string, reference: PresetReference): Promise<void> => disableGlobalPresetInWorkspace(workspaceSlug, reference))
  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.REBIND_AND_DISABLE_GLOBAL_SCOPE,
    async (_, workspaceSlug: string, source: PresetReference, replacement?: PresetReference): Promise<PresetScopeRebindResult> =>
      rebindAndDisableGlobalPresetScope(workspaceSlug, source, replacement),
  )
  registerCoreResourceHandler(AGENT_PRESET_IPC_CHANNELS.SET_WORKSPACE_ENABLED, async (_, workspaceSlug: string, presetId: string, enabled: boolean): Promise<void> => setWorkspacePresetEnabled(workspaceSlug, presetId, enabled))
  ipcMain.handle(AGENT_PRESET_IPC_CHANNELS.REBIND_SESSION_REFERENCE, async (event, sessionId: string, reference: PresetReference, expectedRevision?: number): Promise<AgentSessionMeta> => {
    assertSensitiveAgentIpcSender(event)
    const core = await routeSessionMetaToCore(sessionId, { presetReference: reference, expectedRevision })
    if (core) return core
    const session = getAgentSessionMeta(sessionId)
    if (!session) throw new Error('会话不存在')
    if (expectedRevision !== undefined && (session.revision ?? 0) !== expectedRevision) throw new Error('REVISION_CONFLICT: 会话状态已更新，请刷新后重试')
    if (isAgentSessionActive(sessionId)) throw new Error('Agent 正在运行，完成后再切换预设')
    await prepareAgentSessionConfigurationChange(sessionId)
    const updated = rebindAgentSessionPreset(sessionId, reference)
    publishAgentSessionProjection(updated)
    return updated
  })
  ipcMain.handle(AGENT_PRESET_IPC_CHANNELS.REBIND_AUTOMATION_REFERENCE, async (_, automationId: string, reference: PresetReference | null) => {
    const core = await routeAutomationToCore(AUTOMATION_IPC_CHANNELS.UPDATE, [{ id: automationId,
      presetId: reference?.presetId ?? '', ...(reference ? { presetReference: reference } : {}) }])
    if (core) return core.result
    return rebindAutomationPreset(automationId, reference)
  })

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.GET_DEFAULT_PRESET,
    async (_, workspaceSlug?: string): Promise<string> => {
      return getDefaultPresetId(workspaceSlug)
    },
  )

  ipcMain.handle(
    AGENT_PRESET_IPC_CHANNELS.UPDATE_SESSION_PRESET,
    async (event, sessionId: string, presetId: string, expectedRevision?: number): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      const core = await routeSessionMetaToCore(sessionId, { presetId, expectedRevision })
      if (core) return core
      const session = getAgentSessionMeta(sessionId)
      if (!session) throw new Error('会话不存在')
      if (expectedRevision !== undefined && (session.revision ?? 0) !== expectedRevision) throw new Error('REVISION_CONFLICT: 会话状态已更新，请刷新后重试')
      if (isAgentSessionActive(sessionId)) throw new Error('Agent 正在运行，完成后再切换预设')
      await prepareAgentSessionConfigurationChange(sessionId)
      // 按会话所属工作区解析；存在性校验：未知 ID 报错而非静默回退 standard
      const workspaceSlug = session.workspaceId ? getAgentWorkspace(session.workspaceId)?.slug : undefined
      const resolved = getAgentPreset(workspaceSlug, presetId)
      if (resolved.id !== presetId) throw new Error(`预设不存在: ${presetId}`)
      const updated = rebindAgentSessionPreset(sessionId, presetReferenceForId(workspaceSlug, presetId))
      publishAgentSessionProjection(updated)
      return updated
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.SET_DEFAULT_PRESET,
    async (_, workspaceSlug: string, presetId: string): Promise<string> => {
      return setDefaultPresetId(workspaceSlug, presetId)
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.CREATE_PRESET,
    async (_, workspaceSlug: string, input: AgentPresetCreateInput): Promise<AgentPreset> => {
      return createAgentPreset(workspaceSlug, input)
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.COPY_PRESET,
    async (_, workspaceSlug: string, fromId: string, name?: string): Promise<AgentPreset> => {
      return copyAgentPreset(workspaceSlug, fromId, name)
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.UPDATE_PRESET,
    async (_, workspaceSlug: string, presetId: string, updates: AgentPresetUpdateInput): Promise<AgentPreset> => {
      return updateAgentPreset(workspaceSlug, presetId, updates)
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.DELETE_PRESET,
    async (_, workspaceSlug: string, presetId: string): Promise<void> => {
      return deleteAgentPreset(workspaceSlug, presetId)
    },
  )

  // 跨工作区预设导入（与 Skill 导入同构）
  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.GET_OTHER_WORKSPACE_PRESETS,
    async (_, currentSlug: string): Promise<OtherWorkspacePresetsGroup[]> => {
      return getOtherWorkspacePresets(currentSlug)
    },
  )

  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.IMPORT_PRESET_FROM_WORKSPACE,
    async (_, targetSlug: string, sourceSlug: string, presetId: string): Promise<AgentPreset> => {
      return importPresetFromWorkspace(targetSlug, sourceSlug, presetId)
    },
  )

  // 预设导出为 JSON 文件（跨机器分享）；返回 null 表示用户取消保存对话框
  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.EXPORT_PRESETS,
    async (_, workspaceSlug: string, presetIds?: string[]): Promise<{ filePath: string; count: number } | null> => {
      // 未指定则导出全部可用预设（内置 + 自定义）；指定时忽略未知 ID
      const available = listAgentPresets(workspaceSlug)
      const selected = presetIds?.length
        ? available.filter((p) => presetIds.includes(p.id))
        : available
      if (selected.length === 0) throw new Error('没有可导出的预设')

      const defaultFileName = `profer-agent-presets-${new Date().toISOString().slice(0, 10)}.json`
      const result = await dialog.showSaveDialog({
        title: '导出 Agent 预设',
        defaultPath: defaultFileName,
        filters: [{ name: 'Profer 预设文件', extensions: ['json'] }],
      })
      if (result.canceled || !result.filePath) return null

      writeFileSync(result.filePath, serializeAgentPresetsForExport(selected), 'utf-8')
      console.log(`[Agent 预设] 已导出 ${selected.length} 个预设到 ${result.filePath}`)
      return { filePath: result.filePath, count: selected.length }
    },
  )

  // 从 JSON 文件导入预设；返回 null 表示用户取消打开对话框；格式非法抛错（渲染层展示）
  registerCoreResourceHandler(
    AGENT_PRESET_IPC_CHANNELS.IMPORT_PRESETS,
    async (_, workspaceSlug: string): Promise<AgentPresetImportResult | null> => {
      const result = await dialog.showOpenDialog({
        title: '导入 Agent 预设',
        properties: ['openFile'],
        filters: [{ name: 'Profer 预设文件', extensions: ['json'] }],
      })
      if (result.canceled || result.filePaths.length === 0) return null

      const text = readFileSync(result.filePaths[0]!, 'utf-8')
      return importAgentPresets(workspaceSlug, text)
    },
  )

  // 为项目创建或复用隐藏草稿会话。草稿禁止创建飞书镜像，直到首条消息落盘晋升。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ENSURE_PROJECT_DRAFT_SESSION,
    async (event, workspaceId: string, channelId?: string, modelId?: string): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof workspaceId !== 'string' || !workspaceId.trim()) throw new Error('项目标识无效')
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        const coreId = currentCoreId()
        const generation = getCoreTargetGeneration()
        if (!client || !coreId) throw new Error('当前远程内核未连接或身份未确认')
        const session = await client.ensureProjectDraftSession({ workspaceId, channelId, modelId })
        if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，丢弃旧草稿响应')
        return projectCoreSessionMeta(session, coreId)
      }
      const client = getLocalCoreClient()
      if (client || isLocalCoreEnabled()) {
        if (!client) throw new Error('本地Core未就绪')
        const generation = getCoreTargetGeneration()
        const session = await client.ensureProjectDraftSession({ workspaceId, channelId, modelId })
        if (getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，丢弃旧草稿响应')
        return session as AgentSessionMeta
      }
      if (!getAgentWorkspace(workspaceId)) throw new Error('项目不存在')
      return ensureProjectDraftAgentSession(workspaceId, channelId, modelId, DEFAULT_AGENT_RUNTIME)
    },
  )

  registerBrowserWindowIpc(ipcMain, browserWindows, {
    assertCoreScope(id) {
      const remote = parseCoreSessionId(id)
      if (getCurrentCoreTargetId() === 'local' ? id.startsWith('core:') : !remote || remote.coreId !== currentCoreId()) throw new Error('浏览器会话不属于当前 Core。')
    },
    async loadSession(id) {
      const route = captureCoreNativeRoute(id)
      const meta = route ? (await route.client.getSessionDetail(route.sessionId)).session : getAgentSessionMeta(id)
      route?.assertCurrent()
      if (!meta || meta.id !== (route?.sessionId ?? id)) throw new Error('Agent 会话不存在。')
      return meta
    },
    assertLocalWorkspaceFiles, normalizeFileAccessOptions, getAllowedCandidateBasePaths,
  })

  // 新标签页起始页：书签 + 最近访问 + 可配置默认首页（用户级全局，不分工作区）。
  ipcMain.handle(AGENT_IPC_CHANNELS.GET_BROWSER_START_PAGE, async (event): Promise<BrowserStartPageState> => {
    browserWindows.fromEvent(event)
    return {
      bookmarks: listBookmarks(),
      recentHistory: listHistory(),
      defaultHomeUrl: getSettings().browserHomeUrl ?? null,
    }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.ADD_BROWSER_BOOKMARK, async (event, input: BrowserAddBookmarkInput): Promise<BrowserStartPageState> => {
    browserWindows.fromEvent(event)
    if (!input?.url?.trim()) throw new Error('书签 URL 必填。')
    addBookmark(input.title ?? '', input.url.trim(), '')
    return { bookmarks: listBookmarks(), recentHistory: listHistory(), defaultHomeUrl: getSettings().browserHomeUrl ?? null }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REMOVE_BROWSER_BOOKMARK, async (event, id: string): Promise<BrowserStartPageState> => {
    browserWindows.fromEvent(event)
    if (!id) throw new Error('书签 id 必填。')
    removeBookmark(id)
    return { bookmarks: listBookmarks(), recentHistory: listHistory(), defaultHomeUrl: getSettings().browserHomeUrl ?? null }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.UPDATE_BROWSER_HOME_URL, async (event, url: string): Promise<BrowserStartPageState> => {
    browserWindows.fromEvent(event)
    updateSettings({ browserHomeUrl: (url ?? '').trim() })
    return { bookmarks: listBookmarks(), recentHistory: listHistory(), defaultHomeUrl: getSettings().browserHomeUrl ?? null }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLEAR_BROWSER_HISTORY, async (event): Promise<BrowserStartPageState> => {
    browserWindows.fromEvent(event)
    clearHistory()
    return { bookmarks: listBookmarks(), recentHistory: listHistory(), defaultHomeUrl: getSettings().browserHomeUrl ?? null }
  })

  // 获取 Agent 会话 SDKMessage（Phase 4 新格式）
  // opts.tail/before 传参时返回分页结果（桌面懒加载：首次只取尾部一页，触顶/按钮补更早）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SDK_MESSAGES,
    async (_, ...input: unknown[]): Promise<SDKMessage[] | import('./lib/agent-session-manager').SDKMessagePage> => {
      const { args: [id, opts], route, assertCurrent } = captureCorePayloadRoute<[string, import('@profer/shared').CoreMessagePageInput?]>(input)
      if (!route) return opts ? getAgentSessionSDKMessages(id, opts) : getAgentSessionSDKMessages(id)
      if (opts) return readCorePayloadPage(route, opts, assertCurrent)
      assertCurrent()
      const messages = await route.client.getMessages(route.sessionId) as SDKMessage[]
      assertCurrent()
      return messages
    }
  )
  ipcMain.handle(AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD, async (_, ...input: unknown[]) => {
    const { args: [, request], route, assertCurrent } = captureCorePayloadRoute<[string, import('@profer/shared').CoreMessagePayloadInput]>(input)
    if (!route) throw new Error('legacy 会话不支持Core全文读取')
    return route.client.resolveMessagePayload(route.sessionId, request, assertCurrent)
  })

  ipcMain.handle(AGENT_IPC_CHANNELS.GET_CONTEXT_USAGE_SNAPSHOT, async (_, id: string) => {
    const route = captureCoreNativeRoute(id)
    if (!route) return getAgentContextUsageSnapshot(id)
    const reading = await route.client.getContextUsageSnapshot(route.sessionId, route.assertCurrent)
    route.assertCurrent()
    return reading
  })

  ipcMain.handle(AGENT_IPC_CHANNELS.GET_WORK_POLICY, async (_, id: string) => {
    const route = captureCoreNativeRoute(id)
    if (!route) return getAgentWorkPolicy(id)
    const policy = await route.client.getWorkPolicy(route.sessionId, route.assertCurrent)
    route.assertCurrent()
    return policy
  })

  // 获取会话「消息导航」全量轮次索引（只读）
  // 渲染层只加载尾部一页消息；导航总数必须来自全会话，否则会话越长总数越小。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_NAVIGATION_INDEX,
    async (_, id: string, ...scope: unknown[]): Promise<import('./lib/agent-navigation-index').NavigationIndex> => {
      const route = captureCoreDomainRoute([id, ...scope])
      if (route) return route.dispatch('sessionNavigation', [route.rawSessionId(id)])
      return getAgentSessionNavigationIndex(id)
    }
  )

  // renderer 刷新后重新绑定所有仍活跃的 Agent 流，并回放本轮实时事件。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RESTORE_ACTIVE_STREAMS,
    async (event, ...raw: unknown[]): Promise<import('@profer/shared').AgentRuntimeRestoreSnapshot[]> => {
      const route = captureCoreDomainRoute(raw)
      const sessionIds = route ? route.args[0] : raw[0]
      const ids = Array.isArray(sessionIds)
        ? sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 100)
        : undefined
      if (!route) return restoreActiveAgentStreams(event.sender, ids)
      if (!isMainAppWindowSender(event.sender)) throw new Error('仅应用窗口可恢复流')
      const reportedIds = () => getReportedAgentSessionIds(event.sender)
      const tabs = new Set(reportedIds())
      const snapshot = await route.client.readRecoverySnapshot(route.assertCurrent)
      const currentTabs = new Set(reportedIds())
      return (snapshot.runs ?? []).filter(run => ['queued', 'running', 'waiting'].includes(run.status)).flatMap(run => {
        if (!run.sessionRef) return []
        const sessionId = route.projectSessionId(run.sessionRef)
        return tabs.has(sessionId) && currentTabs.has(sessionId) && (!ids || ids.includes(sessionId)) && ownsCoreAgentStream(event.sender, route.targetId, sessionId)
          ? [{ sessionId, active: true, hasTerminalEvent: false, runId: run.id, startedAt: run.startedAt ?? run.createdAt }]
          : []
      })
    },
  )
  // Core 模式以所属内核的运行态为准；查询失败不能视为已停止。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_ACTIVITY,
    async (_, sessionId: string): Promise<boolean> => {
      const route = captureCoreNativeRoute(sessionId)
      if (!route) return isAgentSessionActive(sessionId)
      if (!route.client.isConnected) throw new Error('当前 Core 未连接，不能查询会话运行态')
      const { active } = await route.client.getSessionDetail(route.sessionId)
      route.assertCurrent()
      if (!route.client.isConnected) throw new Error('当前 Core 已断开，无法确认会话运行态')
      if (typeof active !== 'boolean') throw new Error('Core 未返回有效的会话运行态')
      return active
    },
  )
  ipcMain.handle(AGENT_IPC_CHANNELS.FILE_PREVIEW_REVISION, async (event, filePath: string, access?: FileAccessOptions | string[]): Promise<string | null> => {
    assertSensitiveAgentIpcSender(event)
    const { resolveFilePath } = await import('./lib/file-preview-service')
    const options = normalizeFileAccessOptions(access)
    const resolved = resolveFilePath(filePath, getAllowedCandidateBasePaths(options), { skipGlobalSearch: true })
    if (!resolved || !isPreviewPathAllowed(resolved, options) || extname(resolved).toLowerCase() !== '.pptx') return null
    return `sha256:${createHash('sha256').update(readFileSync(resolved)).digest('hex')}`
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.FILE_PREVIEW_REPORT, async (event, report: import('@profer/shared').AgentFilePreviewReport): Promise<boolean> => {
    assertSensitiveAgentIpcSender(event)
    return agentFilePreviewSessionManager.reportReady(report)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.FILE_PREVIEW_INSPECTION_RESULT, async (event, result: import('@profer/shared').AgentFilePreviewInspectResult): Promise<boolean> => {
    assertSensitiveAgentIpcSender(event)
    return agentFilePreviewSessionManager.reportInspection(result)
  })

  // 更新 Agent 会话标题（用户手动命名：同时定稿锁定，自动命名窗口永久退让）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_TITLE,
    async (event, id: string, title: string): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      const core = await routeSessionMetaToCore(id, { title })
      if (core) return core
      assertLocalCoreTarget('Agent 会话元数据修改')
      return updateAgentSessionUiMeta(id, { title, titleLockedAt: Date.now() })
    }
  )

  // 空闲会话更新渠道与模型；运行中及 background waiting 均由 active 状态保护。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_MODEL,
    async (event, id: string, channelId?: string, modelId?: string): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() !== 'local') {
        const remoteId = parseCoreSessionId(id)
        const client = getActiveCoreClient()
        if (!remoteId || remoteId.coreId !== currentCoreId() || !client) throw new Error('当前远程会话不可用')
        const updated = await client.updateSessionMeta(remoteId.sessionId, { channelId, modelId })
        return { ...updated, id } as AgentSessionMeta
      }
      assertLocalCoreTarget('Agent 会话模型修改')
      if (isAgentSessionActive(id)) {
        throw new Error('Agent 正在运行，完成后再切换模型')
      }
      await prepareAgentSessionConfigurationChange(id)
      const localCoreClient = getLocalCoreClient()
      if (localCoreClient || isLocalCoreEnabled()) {
        if (!localCoreClient) throw new Error('本地Core未就绪')
        return await localCoreClient.updateSessionMeta(id, { channelId, modelId }) as AgentSessionMeta
      }
      return updateAgentSessionUiMeta(id, { channelId, modelId })
    }
  )

  // 生成 Agent 会话标题
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GENERATE_TITLE,
    async (_, input: AgentGenerateTitleInput): Promise<string | null> => {
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        if (!client) throw new Error('当前Core未连接')
        return client.generateTitle(input)
      }
      const client = getLocalCoreClient()
      if (client) return client.generateTitle(input)
      if (isLocalCoreEnabled()) throw new Error('本地Core未就绪')
      return generateAgentTitle(input)
    }
  )

  // 手动重新生成 Agent 会话标题：绕过定稿锁定，用前几轮有效消息重命名并重新锁定
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REGENERATE_TITLE,
    async (event, id: string, channelId?: string, modelId?: string): Promise<AgentSessionMeta | null> => {
      assertSensitiveAgentIpcSender(event)
      const route = resolveSessionCoreRoute(id)
      if (route) {
        const session = await route.client.regenerateTitle(route.sessionId)
        return route.coreId ? projectCoreSessionMeta(session, route.coreId) : session as AgentSessionMeta
      }
      const result = await regenerateAgentTitle(id, channelId, modelId)
      return result?.session ?? null
    }
  )

  // 查询某条回复是否有可用的 Pi 分叉节点（列表投影已裁掉 piEntryBindings）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.HAS_PI_FORK_ENTRY,
    async (_, id: string, messageId: string): Promise<boolean> => {
      const route = captureCoreNativeRoute(id)
      if (route) { const result = await route.client.nativeOperation<boolean>(route.sessionId, 'has_pi_fork', { messageId }, route.assertCurrent); route.assertCurrent(); return result }
      return Boolean(getAgentSessionMeta(id)?.piEntryBindings?.[messageId])
    }
  )

  // 删除 Agent 会话：入队即隐藏并返回，停止/清理/索引移除由后台队列串行完成。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_SESSION,
    async (event, id: string, scope?: { targetId: string; generation: number }) => {
      assertSensitiveAgentIpcSender(event)
      if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未发送删除操作')
      // 会话删除后它的终端标签不再可访问，PTY 必须先回收，否则 shell 进程会残留。
      killTerminalsBySession(id)
      const route = captureCoreNativeRoute(id)
      if (route) {
        const receipt = await route.client.deleteSession(route.sessionId, route.assertCurrent)
        route.assertCurrent()
        return { ...receipt, sessionIds: receipt.sessionIds.map(route.projectSessionId) }
      }
      assertLocalCoreTarget('Agent 会话删除')
      requestSessionDeletion({ sessionId: id, reason: 'user', beforeEnqueue: (sessionIds) => {
        for (const ownerId of sessionIds) for (const sideChat of listConversations(true, ownerId)) deleteConversation(sideChat.id)
      } })
    }
  )

  // 迁移 Chat 对话记录到 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MIGRATE_CHAT_TO_AGENT,
    async (_, conversationId: string, agentSessionId: string, ...scope: unknown[]): Promise<void> => {
      if (typeof conversationId !== 'string' || !conversationId || typeof agentSessionId !== 'string' || !agentSessionId) {
        throw new Error('无效的 Chat → Agent 迁移参数')
      }
      // Chat 与 Agent 会话都由 Core 持有时，复制发生在 Core 内部；桌面不写目标端副本。
      const route = captureCoreDomainRoute([conversationId, agentSessionId, ...scope])
      if (route) {
        await route.dispatch('migrateChatToSession', [route.rawChatId(conversationId), route.rawSessionId(agentSessionId)])
        return
      }
      await migrateChatToAgentSession(conversationId, agentSessionId)
    }
  )

  // 切换 Agent 会话置顶状态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_PIN,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const core = await routeSessionUiActionToCore(id, { type: 'toggle_pin' })
      if (core) return core
      const sessions = listAgentSessions(true)
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      // 子会话（委派 / 探索分支）归并在母会话下，位置由母会话决定，不允许单独置顶。
      // UI 已隐藏入口；这里兜底拦断命令面板、自动化等其它调用方，返回原状态。
      if (current.parentSessionId || current.explorationParentSessionId) return current
      const newPinned = !current.pinned
      // 置顶时自动取消归档
      const updates: Partial<AgentSessionMeta> = { pinned: newPinned }
      if (newPinned && current.archived) {
        updates.archived = false
      }
      // 置顶是展示状态切换，不算会话活跃：不刷新 updatedAt，否则侧栏「最近」排序
      // 会把整个项目因为这个动作顶到最前面。
      return updateAgentSessionUiMeta(id, updates, { touchUpdatedAt: false })
    }
  )

  // 清除 Agent 会话完成状态（兼容清除旧版 manualWorking）——「确认已读」的宿主写入口
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CLEAR_COMPLETION_STATE,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const core = await routeSessionUiActionToCore(id, { type: 'set_unread', unread: false })
      if (core) return core
      const sessions = listAgentSessions(true)
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      // 幂等：本来就没有未读也没有旧版 manualWorking 时直接返回，不产生多余 revision / projection。
      if (!current.completedButUnconfirmed && !current.manualWorking) return current
      return setAgentSessionUnread(id, false, current.manualWorking ? { manualWorking: false } : undefined)
        ?? current
    }
  )

  // 标记 Agent 会话为「未读」：持久化写入 completedButUnconfirmed = true（侧边栏「标记未读」入口）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_COMPLETION_STATE,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const core = await routeSessionUiActionToCore(id, { type: 'set_unread', unread: true })
      if (core) return core
      const sessions = listAgentSessions(true)
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      return setAgentSessionUnread(id, true) ?? current
    }
  )

  // 更新 Agent 会话中断说明状态（state 非 null 置位：点击中断记录行向 Agent 说明原因；null 清除：消费/移除输入框中断 chip 时调用，保证重启不复活已消费的中断）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_INTERRUPTION_STATE,
    async (_e, input: UpdateAgentInterruptStateInput): Promise<AgentSessionMeta> => {
      const { sessionId, state } = input
      const core = await routeSessionUiActionToCore(sessionId, { type: 'set_interruption', state })
      if (core) return core
      return updateAgentSessionUiMeta(sessionId, state
        ? { lastInterruptReason: state.reason, lastInterruptLabel: state.label, lastInterruptAt: state.at }
        : { lastInterruptReason: undefined, lastInterruptLabel: undefined, lastInterruptAt: undefined })
    }
  )

  // 切换 Agent 会话归档状态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_ARCHIVE,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const core = await routeSessionUiActionToCore(id, { type: 'toggle_archive' })
      if (core) return core
      const sessions = listAgentSessions(true)
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      // 归档视作已读（仅开启态追加清未读）；关闭态保持原行为：只切 archived + 取消置顶。
      // 归档是展示状态切换，不算会话活跃：不刷新 updatedAt，取消归档不会把旧会话顶成「刚刚」。
      return updateAgentSessionUiMeta(id, buildArchiveToggleUpdates({
        archived: current.archived ?? false,
        pinned: current.pinned ?? false,
        completedButUnconfirmed: current.completedButUnconfirmed ?? false,
      }, getAgentUnreadPolicyMode()), { touchUpdatedAt: false })
    }
  )

  // 搜索 Agent 会话消息内容
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_MESSAGES,
    async (_, query: string, ...scope: unknown[]) => {
      const route = captureCoreDomainRoute([query, ...scope])
      if (route) {
        const results = await route.dispatch<Array<{ sessionId: string }>>('sessionMessageSearch', [query])
        return results.map(result => ({ ...result, sessionId: route.projectSessionId(result.sessionId) }))
      }
      return searchAgentSessionMessages(query)
    }
  )

  // 搜索当前工作区可引用的 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_SESSION_REFERENCES,
    async (_, input: AgentSessionReferenceSearchInput, ...scope: unknown[]) => {
      const route = captureCoreDomainRoute([input, ...scope])
      if (route) {
        const results = await route.dispatch<Array<{ sessionId: string }>>('sessionReferenceSearch', [{ ...input,
          ...(input.excludeSessionId ? { excludeSessionId: route.rawSessionId(input.excludeSessionId) } : {}) }])
        return results.map(result => ({ ...result, sessionId: route.projectSessionId(result.sessionId) }))
      }
      return searchAgentSessionReferences(input)
    }
  )

  // 迁移 Agent 会话到另一个工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE,
    async (_, input: MoveSessionToWorkspaceInput, ...scope: unknown[]): Promise<AgentSessionMeta> => {
      if (!input || typeof input.sessionId !== 'string' || !input.sessionId || typeof input.targetWorkspaceId !== 'string' || !input.targetWorkspaceId) {
        throw new Error('无效的会话迁移参数')
      }
      // Core 接管的会话由 Core 做整表 CAS 迁移；桌面副本不参与。
      const route = captureCoreDomainRoute([input, ...scope])
      if (route) {
        const moved = await route.dispatch<AgentSessionMeta>('moveManagedSession',
          [route.rawSessionId(input.sessionId), input.targetWorkspaceId, randomUUID()])
        return { ...moved, id: route.projectSessionId(moved.id) }
      }
      // 渲染进程的 running 状态可能比主进程 activeSessions 清理更早变为 false
      // （STREAM_COMPLETE 在 finally 之前发送），短暂等待后重试一次
      if (isAgentSessionActive(input.sessionId)) {
        await new Promise((r) => setTimeout(r, 500))
        if (isAgentSessionActive(input.sessionId)) throw new Error('会话正在运行中，请停止后再迁移')
      }
      await detachParkedAgentSession(input.sessionId)
      return moveSessionToWorkspace(input.sessionId, input.targetWorkspaceId)
    }
  )

  // 轻量查询：会话当前可展示为服务进程的数量。为了与 `LIST_SESSION_PROCESSES`
  // 展开时完全同源（避免折叠/展开数字跳变），这里直接复用 `listOwnedRuntimeProcesses`
  // 并按与 IPC 相同的 key（pid ?? launchedAt）去重。listOwnedRuntimeProcesses 本身
  // 只对该会话有登记记录时才派 OS 扫描确认 pid，普通会话零扫描、直接读盘返回。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_PROCESS_COUNT,
    async (event, sessionId: string): Promise<number> => {
      assertSensitiveAgentIpcSender(event)
      // Core 接管的会话由 Core 自己的进程登记作答；桌面注册表在这些会话上永远为空。
      const route = captureCoreNativeRoute(sessionId)
      if (route) {
        const list = await route.client.nativeOperation<SessionProcessInfo[]>(route.sessionId, 'session_processes', {}, route.assertCurrent)
        route.assertCurrent()
        return list.length
      }
      const owned = await listOwnedRuntimeProcesses(sessionId)
      const keys = new Set<number>()
      for (const record of owned) {
        keys.add(record.pid ?? -Math.abs(record.launchedAt))
      }
      return keys.size
    }
  )

  // 列出会话关联的运行中真实 OS 进程（进程视图）。
  // 权威来源是 Pi 在 shell 启动点写入的 ownership registry；SDK 后台任务仅作补充。
  // 不再按 renderer 提供的 sessionPath 扫描，避免把会话临时目录误作项目工作目录。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_SESSION_PROCESSES,
    async (event, input: ListSessionProcessesInput): Promise<SessionProcessInfo[]> => {
      assertSensitiveAgentIpcSender(event)
      // 进程归属证据在 Core 内部（Pi 启动点登记），renderer 提供的 SDK 任务摘要不参与判定。
      const route = captureCoreNativeRoute(input.sessionId)
      if (route) {
        const list = await route.client.nativeOperation<SessionProcessInfo[]>(route.sessionId, 'session_processes', {}, route.assertCurrent)
        route.assertCurrent()
        return list
      }
      const results = new Map<number, SessionProcessInfo>()
      const owned = await listOwnedRuntimeProcesses(input.sessionId)
      for (const record of owned) {
        const handle = processHandleFromRuntimeRecord(record)
        if (!isProcessHandleOwnedBySession(handle, input.sessionId)) continue
        const key = handle.pid ?? -Math.abs(handle.startedAt)
        results.set(key, {
          pid: handle.pid,
          name: handle.pid ? 'Pi service' : 'Pi launch observation',
          cmd: handle.command,
          startTime: handle.startTime,
          ports: record.ports,
          source: 'pi-owned',
          status: handle.status === 'running' ? 'running' : 'pending',
          cwd: handle.cwd,
          persistsAfterChat: Boolean(handle.pid),
        })
      }
      const bySdk = await mapSdkShellTasks(input.sessionId, input.sdkShellTasks ?? [])
      for (const p of bySdk) {
        if (!results.has(p.pid)) {
          results.set(p.pid, {
            pid: p.pid, name: p.name, cmd: p.cmd, startTime: p.startTime, ports: p.ports,
            sdkTaskId: p.sdkTaskId, source: 'sdk',
          })
        }
      }
      return [...results.values()]
    }
  )

  // 结束会话关联进程树（kill）
  // 破坏性操作：鉴权 + {pid,startTime} 双因子防 PID 转世 + 仅允许 kill 归属该会话的 pid。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.KILL_PROCESS,
    async (event, input: KillProcessInput): Promise<{ ok: boolean; message: string }> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input.pid !== 'number') {
        throw new Error('无效的 kill 目标')
      }
      // Core 会话的 PID+启动时间校验与进程树结束都在 Core 内部完成。
      const coreRoute = captureCoreNativeRoute(input.sessionId)
      if (coreRoute) {
        const result = await coreRoute.client.nativeOperation<{ ok: boolean; message: string }>(coreRoute.sessionId, 'kill_session_process',
          { pid: input.pid, startTime: input.startTime }, coreRoute.assertCurrent)
        coreRoute.assertCurrent()
        return result
      }
      // 仅允许结束本会话在启动点登记过的进程，防止 renderer 借 IPC 杀任意 PID。
      const owned = await listOwnedRuntimeProcesses(input.sessionId)
      const isOwned = owned.some((record) => {
        const handle = processHandleFromRuntimeRecord(record)
        return isProcessHandleOwnedBySession(handle, input.sessionId)
          && handle.pid === input.pid
          && handle.startTime === input.startTime
          && handle.status === 'running'
      })
      if (!isOwned) {
        throw new Error('该进程不属于本会话或已失效，拒绝结束')
      }
      if (!input.startTime) {
        throw new Error('缺少进程启动时间戳，拒绝 kill（防 PID 转世）')
      }
      // PID + startTime 双因子校验：确认 PID 未被系统转世复用
      const same = await isSameProcess(input.pid, input.startTime)
      if (!same) {
        throw new Error('进程已变化或已退出（PID 可能被复用），拒绝 kill，请刷新后重试')
      }
      const res = await terminateProcessTreeGracefully(input.pid, input.startTime)
      if (!res.ok) {
        throw new Error(`结束失败: ${res.message}`)
      }
      markOwnedRuntimeProcessExited(input.sessionId, input.pid, input.startTime)
      return { ok: true, message: res.message }
    }
  )

  // 分叉 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.FORK_SESSION,
    async (_, input: ForkSessionInput): Promise<AgentSessionMeta> => {
      const coreFork = await forkCoreNative(input)
      if (coreFork) return coreFork
      await detachParkedAgentSession(input.sessionId)
      const session = await forkAgentSession(input)
      // Fork 直接在 session manager 内创建元数据，绕过 CREATE_SESSION 的镜像生命周期。
      // 将它作为新的桌面会话处理，确保 Pi fork 也会立即获得可双向续聊的飞书群。
      feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
        console.error('[飞书 Session 镜像] 分叉会话建群失败:', error)
      })
      return session
    }
  )

  // 回退协议：所有输入均经类型化网关校验；旧协议固定降级为 conversation。
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_SESSION, async (event, input: RewindSessionInput) => {
    assertMainWindowSender(event, getMainWindow)
    const core = await invokeCoreNative(input.sessionId, 'rewind', input)
    if (core) return core.result
    return legacyConversationRewind(input, { kind: 'desktop' })
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_PREPARE, async (event, input: import('@profer/shared').PrepareRewindPlanInput, scope?: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未派发回退操作')
    try {
      const core = await invokeCoreNative(input.sessionId, 'rewind_prepare', input)
      if (core) return core.result
      return await prepareAgentRewind(input, { kind: 'desktop' })
    } catch (error) {
      // Electron 不传递自定义错误字段；两个宿主都要保留允许只回退对话的错误码。
      const code = (error as { code?: string })?.code
      if (code === 'CAPABILITY_UNAVAILABLE' || code === 'EVIDENCE_UNAVAILABLE') throw new Error(`${code}: ${String(error)}`)
      throw error
    }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_REFINE, async (event, input: import('@profer/shared').RefineRewindPlanInput, scope?: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未派发回退操作')
    const core = await invokeCoreNative(input.sessionId, 'rewind_refine', input)
    if (core) return core.result
    return refineAgentRewind(input, { kind: 'desktop' })
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_EXECUTE, async (event, input: import('@profer/shared').ExecuteRewindPlanInput, scope?: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未派发回退操作')
    const core = await invokeCoreNative(input.sessionId, 'rewind_execute', input)
    if (core) return core.result
    return executeAgentRewind(input, { kind: 'desktop' })
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_UNDO, async (event, input: import('@profer/shared').UndoRewindInput, scope?: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未派发回退操作')
    const core = await invokeCoreNative(input.sessionId, 'rewind_undo', input)
    if (core) return core.result
    return undoAgentRewind(input, { kind: 'desktop' })
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_RECOVERIES, async (event, sessionId: string, scope: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (!scope || scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration()) throw new Error('Core已切换，不能读取旧回退记录')
    const core = await invokeCoreNative(sessionId, 'rewind_recoveries')
    if (!core) throw new Error('当前会话未由 Core 管理')
    return core.result
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.REWIND_SUBMIT, async (event, input: import('@profer/shared').SubmitAfterRewindInput, scope?: { targetId: string; generation: number }) => {
    assertSensitiveAgentIpcSender(event)
    if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未派发回退操作')
    const core = await invokeCoreNative(input.sessionId, 'rewind_submit', input)
    if (core) return core.result
    return submitAgentAfterRewind(input, { kind: 'desktop' })
  })

  // 会话健康检查：扫描孤儿记录和文件系统不一致
  ipcMain.handle(
    AGENT_IPC_CHANNELS.FIND_ORPHAN_SESSIONS,
    async () => {
      return findOrphanSessions()
    }
  )

  // ===== Agent 工作区管理相关 =====

  // Core 模式由持锁的 Core 初始化默认工作区，桌面只初始化 legacy 索引。
  if (!isLocalCoreEnabled()) ensureDefaultWorkspace()
  // 上次退出/崩溃前已接受但未完成的删除请求，启动后继续执行，避免会话复活。
  if (!isLocalCoreEnabled() && !getLocalCoreClient()) resumePendingSessionDeletions()
  // 空闲时先迁移存量项目会话布局，再补齐历史 Pi transcript 路径。
  setTimeout(() => {
    // Core模式不由Electron迁移/补写会话资产；避免与Core索引写入交错。
    if (getLocalCoreClient() || isLocalCoreEnabled()) return
    void migrateProjectSessionLayouts()
      .then(() => ensureProjectSessionPortability())
      .catch((error) => {
        console.warn('[Agent 会话] 项目会话布局迁移失败:', error)
      })
      .finally(() => {
        try {
          backfillPiSessionFiles()
        } catch (error) {
          console.warn('[Agent 会话] 补齐 Pi transcript 路径失败:', error)
        }
      })
  }, 3000).unref?.()
  // 旧项目不会重新走 open，启动时幂等补齐 .profer/.gitignore（会话/运行时投影不应进仓库）
  if (!isLocalCoreEnabled() && !getLocalCoreClient()) {
    ensureProjectWorkspaceGitignores()
    try { ensureProjectSessionMirrors() } catch (error) { console.warn('[Agent 会话] 补齐项目会话镜像失败:', error) }
    try { ensureProjectAutomationMirrors() } catch (error) { console.warn('[定时任务] 补齐项目任务镜像失败:', error) }
  }

  // 获取 Agent 工作区列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_WORKSPACES,
    async (): Promise<AgentWorkspace[]> => {
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        return listAgentWorkspaces()
      }
      const local = getCurrentCoreTargetId() === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      if (!client) throw new Error(getCurrentCoreTargetId() === 'local' ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const workspaces = await client.listWorkspaces()
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，丢弃旧工作区响应')
      saveCatalogWorkspaces(catalogCacheTarget(), workspaces)
      return workspaces
    }
  )

  // 创建 Agent 工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_WORKSPACE,
    async (_, name: string): Promise<AgentWorkspace> => {
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        const workspace = createAgentWorkspace(name)
        broadcastAgentWorkspacesChanged()
        return workspace
      }
      const local = getCurrentCoreTargetId() === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      if (!client) throw new Error(getCurrentCoreTargetId() === 'local' ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const workspace = await client.createManagedWorkspace(name)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，丢弃旧工作区响应')
      broadcastAgentWorkspacesChanged()
      return workspace
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_GLOBAL_EXECUTION_PREFERENCES,
    async (event): Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot> => {
      assertSensitiveAgentIpcSender(event)
      const target = getCurrentCoreTargetId()
      const local = target === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      let snapshot: import('@profer/shared').GlobalExecutionPreferencesSnapshot
      if (client) {
        snapshot = await client.getGlobalExecutionPreferences()
        if (target !== getCurrentCoreTargetId() || generation !== getCoreTargetGeneration() || client !== (local ? getLocalCoreClient() : getActiveCoreClient())) throw new Error('Core已切换，请在原Core查询执行偏好')
      } else {
        if (!local) throw new Error('当前远程内核未连接')
        if (isLocalCoreEnabled()) throw new Error(localCoreNotReadyMessage())
        snapshot = readGlobalExecutionPreferences(getConfigDir())
      }
      return snapshot
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_GLOBAL_EXECUTION_PREFERENCES,
    async (event, preferences: import('@profer/shared').ExecutionPreferences, expectedUpdatedAt: number): Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot> => {
      assertSensitiveAgentIpcSender(event)
      const target = getCurrentCoreTargetId()
      const local = target === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      let snapshot: import('@profer/shared').GlobalExecutionPreferencesSnapshot
      if (client) {
        snapshot = await client.updateGlobalExecutionPreferences(preferences, expectedUpdatedAt)
        if (target !== getCurrentCoreTargetId() || generation !== getCoreTargetGeneration() || client !== (local ? getLocalCoreClient() : getActiveCoreClient())) throw new Error('Core已切换，请在原Core查询执行偏好')
      } else {
        if (!local) throw new Error('当前远程内核未连接')
        if (isLocalCoreEnabled()) throw new Error(localCoreNotReadyMessage())
        snapshot = writeGlobalExecutionPreferences(getConfigDir(), preferences, expectedUpdatedAt)
      }
      broadcastAgentWorkspacesChanged()
      return snapshot
    }
  )

  // 更新 Agent 工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_WORKSPACE,
    async (event, id: string, updates: import('@profer/shared').AgentWorkspaceUpdate): Promise<AgentWorkspace> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        const workspace = updateAgentWorkspace(id, updates)
        broadcastAgentWorkspacesChanged()
        return workspace
      }
      const local = getCurrentCoreTargetId() === 'local'
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      const generation = getCoreTargetGeneration()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const workspace = await client.updateWorkspace(id, updates)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，工作区更新结果请在原Core查询')
      broadcastAgentWorkspacesChanged()
      return workspace
    }
  )

  // 删除 Agent 工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_WORKSPACE,
    async (event, id: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        const deletingWorkspace = getAgentWorkspace(id)
        if (!deletingWorkspace) {
          return deleteAgentWorkspace(id)
        }

        // 守卫前置：在删除任何会话/自动任务前就拦截不可删除的工作区，
        // 否则会先把绑定数据删光、再由 deleteAgentWorkspace 抛错，造成数据丢失与状态不一致
        if (deletingWorkspace.slug === 'default') {
          throw new Error('默认项目不能删除')
        }

        // project：移除绑定 = 只删索引（设计 §6.3 / I2）。
        // 必须在计算 affectedSessionIds / affectedAutomationIds 之前分流：
        // 会话与自动化保留，磁盘（rootPath 与 <rootPath>/.profer）零操作。
        // 项目是外部资产，也允许移除最后一个 project（不适用 managed 的「至少保留一个」规则）。
        if (deletingWorkspace.storageMode === 'project') {
          // 移除项目只删索引，但绑定它的定时任务不能再跑：工作区解析不到时调度侧会以
          // 用户主目录作 cwd 执行（P1-3）。先停用并广播，再移除索引。
          const pausedAutomationIds = pauseAutomationsForWorkspace(id)
          if (pausedAutomationIds.length > 0) {
            broadcastAutomationsChanged()
          }
          removeProjectWorkspace(id)
          broadcastAgentWorkspacesChanged()
          return
        }

        if (listAgentWorkspaces().length <= 1) {
          throw new Error('至少需要保留一个项目')
        }

        const affectedSessionIds = listAgentSessions(true)
          .filter((session) => session.workspaceId === id)
          .map((session) => session.id)
        const affectedAutomationIds = listAutomations()
          .filter((automation) => automation.workspaceId === id)
          .map((automation) => automation.id)

        // 批量入队：一次持久化 + 一次广播，避免上百个会话各写一次队列文件。
        requestSessionDeletions(affectedSessionIds, 'workspace', (sessionIds) => {
          for (const ownerId of sessionIds) for (const sideChat of listConversations(true, ownerId)) deleteConversation(sideChat.id)
        })
        for (const automationId of affectedAutomationIds) {
          deleteAutomation(automationId)
        }
        if (affectedAutomationIds.length > 0) {
          broadcastAutomationsChanged()
        }
        // 会话已交给删除队列；先等它们真正停止并清理完，再删工作区目录，
        // 否则仍在收尾的 run 会把文件写回已删除的目录。超时也继续删除目录（残留目录无害）。
        const allStopped = await waitForSessionDeletions(affectedSessionIds, 30_000)
        if (!allStopped) {
          console.warn(`[Agent 工作区] 仍有会话未完成删除，继续移除工作区索引: ${id}`)
        }
        await deleteAgentWorkspace(id, { cascadeSessions: false })
        broadcastAgentWorkspacesChanged()
        return
      }
      const local = getCurrentCoreTargetId() === 'local'
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      const generation = getCoreTargetGeneration()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      await client.deleteWorkspace(id)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，工作区删除结果请在原Core查询')
      broadcastAgentWorkspacesChanged()
    }
  )

  // 重排工作区顺序
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REORDER_WORKSPACES,
    async (event, orderedIds: string[]): Promise<AgentWorkspace[]> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        const workspaces = reorderAgentWorkspaces(orderedIds)
        broadcastAgentWorkspacesChanged()
        return workspaces
      }
      const local = getCurrentCoreTargetId() === 'local'
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      const generation = getCoreTargetGeneration()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const workspaces = await client.reorderWorkspaces(orderedIds)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，排序结果请在原Core查询')
      broadcastAgentWorkspacesChanged()
      return workspaces
    }
  )

  // ===== 项目工作区（project 模式） =====

  // 项目工作区错误的 IPC 序列化约定。
  //
  // `ipcRenderer.invoke` 只把主进程错误的 message 传过进程边界（`code`/自定义字段会丢），
  // 所以把 `ProjectWorkspaceError.code` 编码进 message 前缀，渲染层用
  // `parseProjectWorkspaceError` 还原成稳定分类与友好文案。
  //
  // 格式：`[PROJECT:<code>] <原始 message>`；前缀字面量必须与
  // apps/electron/src/renderer/hooks/useProjectActions.ts 的解析保持一致。
  const PROJECT_ERROR_MESSAGE_TAG = '[PROJECT:'

  /**
   * 只在 IPC 边界包装 `ProjectWorkspaceError`：
   * - 保留原有抛错契约（依旧 throw Error，P1-D 的既有文案清洗不受影响）；
   * - 非 ProjectWorkspaceError 原样抛出，不吞不改。
   */
  async function withProjectWorkspaceErrorCode<T>(run: () => Promise<T> | T): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof ProjectWorkspaceError) {
        throw new Error(`${PROJECT_ERROR_MESSAGE_TAG}${error.code}] ${error.message}`)
      }
      throw error
    }
  }

  // 选择项目文件夹：createDirectory 允许用户在对话框里新建空目录后直接绑定
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SELECT_PROJECT_FOLDER,
    async (): Promise<string | null> => {
      if (getCurrentCoreTargetId() !== 'local') throw new Error('远程项目请直接输入 Linux 上的绝对路径')
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const options = {
        title: '选择项目文件夹',
        buttonLabel: '绑定项目',
        properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
      }
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0] ?? null
    }
  )

  // 创建项目工作区：绑定已有文件夹并生成 `.profer` 骨架（只补缺失项）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_PROJECT_WORKSPACE,
    async (_, input: ProjectWorkspaceTarget): Promise<ProjectWorkspaceOpenResult> => {
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        return withProjectWorkspaceErrorCode(() => {
          // 版本号由主进程注入：manager 不依赖 electron，才能被单元测试直接驱动
          const result = createProjectWorkspace({ ...input, proferVersion: app.getVersion() })
          void scheduleProjectSessionMigration(result.workspace.id)
            .then(() => ensureProjectSessionPortability(result.workspace.id))
            .catch((error) => {
              console.warn('[Agent 会话] 项目可移植性检查失败:', error)
            })
          broadcastAgentWorkspacesChanged()
          return result
        })
      }
      const local = getCurrentCoreTargetId() === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const result = await client.bindProjectWorkspace(input)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，丢弃旧工作区响应')
      if (local) broadcastAgentWorkspacesChanged()
      return result
    }
  )

  // 打开已有项目工作区：补齐骨架、复用已有绑定
  function reconcileProjectSessionIndexesSafely(): void {
    try {
      reconcileProjectSessionIndexesNow()
    } catch (error) {
      console.warn('[Agent 会话] 项目会话索引对账失败（不阻断项目打开）:', error)
    }
  }

  /** 打开/定位项目后异步迁移该项目的存量会话，不阻塞 UI；返回 Promise 供后续可移植性检查串行。 */
  function scheduleProjectSessionMigration(workspaceId: string): Promise<void> {
    return migrateProjectSessionLayouts({ workspaceId })
      .then(() => undefined)
      .catch((error) => {
        console.warn(`[Agent 会话] 项目会话布局迁移失败 (${workspaceId}):`, error)
      })
  }

  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_PROJECT_WORKSPACE,
    async (_, input: ProjectWorkspaceTarget): Promise<ProjectWorkspaceOpenResult> => {
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        return withProjectWorkspaceErrorCode(() => {
          const result = openProjectWorkspace({ ...input, proferVersion: app.getVersion() })
          reconcileProjectSessionIndexesSafely()
          void scheduleProjectSessionMigration(result.workspace.id)
            .then(() => ensureProjectSessionPortability(result.workspace.id))
            .catch((error) => {
              console.warn('[Agent 会话] 项目可移植性检查失败:', error)
            })
          broadcastAgentWorkspacesChanged()
          return result
        })
      }
      const local = getCurrentCoreTargetId() === 'local'
      const generation = getCoreTargetGeneration()
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const result = await client.bindProjectWorkspace({ ...input, open: true })
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，丢弃旧工作区响应')
      broadcastAgentWorkspacesChanged()
      return result
    }
  )

  // 移除项目工作区：只删索引，不碰项目文件与 `.profer`（I2）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REMOVE_PROJECT_WORKSPACE,
    async (event, id: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        return withProjectWorkspaceErrorCode(() => {
          // 先停用绑定任务：移除后调度侧解析不到工作区，任务不能再跑。
          if (pauseAutomationsForWorkspace(id).length > 0) {
            broadcastAutomationsChanged()
          }
          removeProjectWorkspace(id)
          broadcastAgentWorkspacesChanged()
        })
      }
      const local = getCurrentCoreTargetId() === 'local'
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      const generation = getCoreTargetGeneration()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      await client.removeProjectWorkspace(id)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，移除项目结果请在原Core查询')
      broadcastAgentWorkspacesChanged()
    }
  )

  // 重新定位项目工作区：保留 id/slug，只把 rootPath 指向新目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RELOCATE_PROJECT_WORKSPACE,
    async (event, input: { id: string; rootPath: string }): Promise<ProjectWorkspaceOpenResult> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() === 'local' && !getLocalCoreClient() && !isLocalCoreEnabled()) {
        return withProjectWorkspaceErrorCode(() => {
          const result = relocateProjectWorkspace({ ...input, proferVersion: app.getVersion() })
          reconcileProjectSessionIndexesSafely()
          void scheduleProjectSessionMigration(result.workspace.id)
            .then(() => ensureProjectSessionPortability(result.workspace.id))
            .catch((error) => {
              console.warn('[Agent 会话] 项目可移植性检查失败:', error)
            })
          broadcastAgentWorkspacesChanged()
          return result
        })
      }
      const local = getCurrentCoreTargetId() === 'local'
      const client = local ? getLocalCoreClient() : getActiveCoreClient()
      const generation = getCoreTargetGeneration()
      if (!client) throw new Error(local ? localCoreNotReadyMessage() : '当前远程内核未连接')
      const result = await client.relocateProjectWorkspace(input)
      if (getCoreTargetGeneration() !== generation || (local ? getCurrentCoreTargetId() !== 'local' || getLocalCoreClient() !== client : getActiveCoreClient() !== client)) throw new Error('Core已切换，重新定位结果请在原Core查询')
      broadcastAgentWorkspacesChanged()
      return result
    }
  )

  // ===== 工作区能力（MCP + Skill） =====

  // 获取工作区能力摘要
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_CAPABILITIES,
    async (_, workspaceSlug: string): Promise<WorkspaceCapabilities> => {
      return getWorkspaceCapabilities(workspaceSlug)
    }
  )

  // 获取工作区 MCP 配置
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_MCP_CONFIG,
    async (_, workspaceSlug: string): Promise<WorkspaceMcpConfig> => {
      return getWorkspaceMcpConfig(workspaceSlug)
    }
  )

  // 保存工作区 MCP 配置
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.SAVE_MCP_CONFIG,
    async (_, workspaceSlug: string, config: WorkspaceMcpConfig): Promise<void> => {
      saveWorkspaceMcpConfig(workspaceSlug, config)
      // 禁用/删除即断开：把落盘后的 enabled 名单同步给 Pi 常驻连接。
      // 不 await：保存不能被连接释放拖住；失败只警告，连接会在下次使用时重建。
      const activeNames = Object.entries(getEffectiveWorkspaceMcpConfig(workspaceSlug).servers)
        .filter(([, entry]) => entry.enabled)
        .map(([name]) => name)
      void (async () => {
        try {
          const { reconcileMcpServers } = await import('./lib/adapters/pi-mcp-tools')
          await reconcileMcpServers(activeNames, workspaceSlug)
        } catch (error) {
          console.warn('[IPC] 保存 MCP 配置后同步 Pi 连接失败:', error)
        }
      })()
    }
  )

  // 测试 MCP 服务器连接：真实握手 + 工具清单，结果落盘到该工作区配置
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.TEST_MCP_SERVER,
    async (_, name: string, entry: import('@profer/shared').McpServerEntry, workspaceSlug?: string): Promise<{ success: boolean; message: string; reason?: McpProbeFailureReason; tools?: McpToolSummary[] }> => {
      const { probeMcpServer, mcpConfigFingerprint } = await import('./lib/mcp-probe')
      const probe = await probeMcpServer(name, entry)
      const outcome = {
        success: probe.success,
        message: probe.message,
        ...(probe.reason ? { reason: probe.reason } : {}),
        ...(probe.tools && probe.tools.length > 0 ? { tools: probe.tools } : {}),
      }
      const lastTestResult: NonNullable<import('@profer/shared').McpServerEntry['lastTestResult']> = {
        ...outcome,
        timestamp: Date.now(),
        // 指纹与当前配置绑定：配置一改，旧结果就不该再当作「已连接」展示
        fingerprint: mcpConfigFingerprint(entry),
      }
      if (!workspaceSlug) {
        // 没有工作区就没有落盘位置：只把结果返回给 UI
        return outcome
      }
      try {
        // 测试结果属于本机状态：project 工作区写 mcp.local.json，不污染受版本控制的 mcp.json
        saveMcpServerTestResult(workspaceSlug, name, lastTestResult)
      } catch (error) {
        // 落盘失败不影响测试结论：UI 至少能看到本次结果
        console.warn(`[IPC] 保存 MCP 测试结果失败（${workspaceSlug}/${name}）:`, error)
      }
      return outcome
    }
  )

  // 重启单个 MCP server 的常驻连接（Pi runtime；Claude runtime 每轮由 SDK 自行起进程）
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.RESTART_MCP_SERVER,
    async (_, name: string, workspaceSlug: string): Promise<McpServerRestartResult> => {
      assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
      const { restartMcpServer } = await import('./lib/adapters/pi-mcp-tools')
      return restartMcpServer(name, { workspaceSlug })
    }
  )

  // 获取当前 MCP 连接快照（不含凭据，供设置页展示）
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_MCP_CONNECTION_STATUS,
    async (): Promise<McpConnectionSnapshot[]> => {
      const { listMcpConnectionSnapshots } = await import('./lib/adapters/pi-mcp-tools')
      return listMcpConnectionSnapshots()
    }
  )

  registerCoreResourceHandler(AGENT_IPC_CHANNELS.PROMOTE_SKILL_TO_GLOBAL, async (_, workspaceSlug: string, skillSlug: string, targetWorkspaceSlugs: string[], keepWorkspaceCopy = true): Promise<import('@profer/shared').GlobalSkillManifest> => {
    return promoteWorkspaceSkillToGlobal(workspaceSlug, skillSlug, targetWorkspaceSlugs, keepWorkspaceCopy)
  })

  // 获取工作区 Skill 列表（含活跃和不活跃，设置页 UI 用）
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_SKILLS,
    async (_, workspaceSlug: string): Promise<SkillMeta[]> => {
      return getAllWorkspaceSkills(workspaceSlug, true)
    }
  )

  // 获取工作区 Skills 目录绝对路径
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_SKILLS_DIR,
    async (_, workspaceSlug: string): Promise<string> => {
      return getWorkspaceSkillsDir(workspaceSlug)
    }
  )

  // 创建工作区 Skill
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.CREATE_SKILL,
    async (_, workspaceSlug: string, skillSlug: string, name: string, description: string, content: string): Promise<void> => {
      createWorkspaceSkill(workspaceSlug, skillSlug, name, description, content)
    },
  )

  // 删除工作区 Skill
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.DELETE_SKILL,
    async (_, workspaceSlug: string, skillSlug: string): Promise<void> => {
      return deleteWorkspaceSkill(workspaceSlug, skillSlug)
    }
  )

  // 切换工作区 Skill 启用/禁用
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.TOGGLE_SKILL,
    async (_, workspaceSlug: string, skillSlug: string, enabled: boolean, sourceSkillId?: string): Promise<void> => {
      assertSafeSkillSegment(workspaceSlug, 'workspaceSlug')
      assertSafeSkillSegment(skillSlug, 'Skill slug')
      // sourceSkillId 三态：非空为全局 ID，空字符串明确选择工作区副本，未传为兼容 fallback。
      if (sourceSkillId !== undefined && sourceSkillId !== '') assertSafeSkillSegment(sourceSkillId, 'sourceSkillId')
      return toggleWorkspaceSkill(workspaceSlug, skillSlug, enabled, sourceSkillId)
    }
  )

  // 获取其他工作区的 Skill 列表
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_OTHER_WORKSPACE_SKILLS,
    async (_, currentSlug: string) => {
      return getOtherWorkspaceSkills(currentSlug)
    }
  )

  // 获取默认 Skills 的 slug 列表（来自 ~/.profer/default-skills/）
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.GET_DEFAULT_SKILL_SLUGS,
    async () => {
      return getDefaultSkillSlugs()
    }
  )

  // 从其他工作区导入 Skill
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.IMPORT_SKILL_FROM_WORKSPACE,
    async (_, targetSlug: string, sourceSlug: string, skillSlug: string): Promise<SkillMeta> => {
      assertSafeSkillSegment(targetSlug, 'target workspaceSlug')
      assertSafeSkillSegment(sourceSlug, 'source workspaceSlug')
      assertSafeSkillSegment(skillSlug, 'Skill slug')
      return importSkillFromWorkspace(targetSlug, sourceSlug, skillSlug)
    }
  )

  // 从源工作区同步更新已导入的 Skill
  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.UPDATE_SKILL_FROM_SOURCE,
    async (_, targetSlug: string, skillSlug: string): Promise<SkillMeta> => {
      return updateSkillFromSource(targetSlug, skillSlug)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.READ_SKILL_CONTENT,
    async (_, workspaceSlug: string, skillSlug: string): Promise<string> => {
      return readWorkspaceSkillContent(workspaceSlug, skillSlug)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.WRITE_SKILL_CONTENT,
    async (_, workspaceSlug: string, skillSlug: string, content: string): Promise<void> => {
      writeWorkspaceSkillContent(workspaceSlug, skillSlug, content)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.READ_SKILL_CARD,
    async (_, workspaceSlug: string, skillSlug: string) => {
      return readWorkspaceSkillCard(workspaceSlug, skillSlug)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.WRITE_SKILL_CARD,
    async (_, workspaceSlug: string, skillSlug: string, patch: import('@profer/shared').SkillManifestPatch) => {
      return writeWorkspaceSkillCard(workspaceSlug, skillSlug, patch)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.RESOLVE_SKILL_CARD_REMINDER,
    (_, target: SkillCardReminderTarget, decision: SkillCardReminderDecision) => resolveSkillCardReminder(target, decision),
  )

  // ===== Skill 子文件管理 =====

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.LIST_SKILL_FILES,
    async (_, workspaceSlug: string, skillSlug: string) => {
      return listSkillFiles(workspaceSlug, skillSlug)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.READ_SKILL_FILE,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string) => {
      return readSkillFile(workspaceSlug, skillSlug, relativePath)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.WRITE_SKILL_FILE,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string, content: string): Promise<void> => {
      writeSkillFile(workspaceSlug, skillSlug, relativePath, content)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.CREATE_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory'): Promise<void> => {
      createSkillEntry(workspaceSlug, skillSlug, relativePath, type)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.DELETE_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string): Promise<void> => {
      deleteSkillEntry(workspaceSlug, skillSlug, relativePath)
    }
  )

  registerCoreResourceHandler(
    AGENT_IPC_CHANNELS.RENAME_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string): Promise<void> => {
      renameSkillEntry(workspaceSlug, skillSlug, fromRelative, toRelative)
    }
  )

  // ===== 全局 Skill 体系与元 Skill 兼容读取 =====
  registerGlobalSkillIpc()
  registerGlobalMcpIpc()

  // 发送 Agent 消息（触发 Agent SDK 流式响应）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEND_MESSAGE,
    async (event, input: AgentSendInput): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      // 两条发送路径都会规范化用户身份，必须在此之前检查单轮限制的来源。
      const restrictions = turnResourceOptions(input)
      if (Object.keys(restrictions).length && [input.initiator, input.triggeredBy, input.taskOrigin?.actor.type, input.messageAuthor?.type]
        .some(source => source !== undefined && source !== 'user')) {
        throw new Error('单轮限制仅支持手动发送')
      }
      // 首字延迟排查：从 IPC 收到发送到 run 启动、首 token 的分段计时写入 lifecycle 日志。
      logLifecycle('agent.send.ipc', { sessionId: input.sessionId, at: Date.now(), runtime: input.agentRuntime })
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        if (!client) throw new Error('当前远程内核未连接')
        const remoteSessionId = parseCoreSessionId(input.sessionId)
        if (!remoteSessionId || remoteSessionId.coreId !== currentCoreId()) throw new Error('远程 Agent 会话不属于当前 Core')
        const coreId = currentCoreId()
        const generation = getCoreTargetGeneration()
        const currentSession = (await client.listSessions()).find(session => session.id === remoteSessionId.sessionId)
        const assertCurrent = () => {
          if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，拒绝向旧目标发送')
        }
        assertCurrent()
        if (!currentSession) throw new Error('远程 Agent 会话不存在')
        assertPiExecution(input.agentRuntime, classifyAgentHistory(currentSession.agentRuntime))
        // 单轮能力检查通过后再启动镜像，避免不兼容的 Core 留下空卡片。
        const beforeSend = async () => {
          registerWebContents(input.sessionId, event.sender)
          if ((input.initiator ?? 'user') === 'user') await startCoreSessionMirror({ ...currentSession, id: input.sessionId } as AgentSessionMeta)
        }
        // Each window already receives Core projections. Do not install a second terminal relay tied to the original sender.
        const messageUuid = input.uuid ?? randomUUID()
        const context = createAgentRunContext({ sessionId: remoteSessionId.sessionId, uuid: messageUuid, initiator: 'user', triggeredBy: 'user' }, randomUUID)
        await client.sendMessage(remoteSessionId.sessionId, input.userMessage, { channelId: input.channelId, modelId: input.modelId, uuid: messageUuid, rawUserMessage: input.rawUserMessage, startedAt: input.startedAt,
          ...restrictions, ...(currentSession.agentRuntime === 'pi' && input.userMessage.trim() === '/compact' ? { compactRequest: true } : {}), context }, assertCurrent, beforeSend)
        return
      }
      input = normalizeUserSendInput(input)
      // 用户发起的普通轮次才注入 propose_goal：内部轮次（Goal / 自动化 / 委派）不提议。
      if (!input.triggeredBy || input.triggeredBy === 'user') {
        input = { ...input, goalProposal: goalProposalInputFor(input.sessionId) }
      }
      await coordinateAgentSend(input, {
        getSession: getAgentSessionMeta,
        bindFirstModel: (id, channelId, modelId) => {
          if (!getLocalCoreClient() && !isLocalCoreEnabled()) updateAgentSessionUiMeta(id, { channelId, modelId })
        },
        workspaceExists: (workspaceId) => Boolean(getAgentWorkspace(workspaceId)),
        getChannel: getChannelById,
        validatePreset: (session) => {
          // Core按所属资源校验并保存预设；桌面不得自愈共享业务索引。
          if (getLocalCoreClient() || isLocalCoreEnabled()) return
          const workspaceSlug = session.workspaceId ? getAgentWorkspace(session.workspaceId)?.slug : undefined
          // 旧会话/导入会话/迁移丢字段的草稿：引用缺失时落到工作区默认预设，
          // 而不是伪造空 presetId 触发「引用损坏」。
          const reference = resolveSessionPresetReference(session, workspaceSlug)
          if (!reference) throw new Error('AGENT_PRESET_REQUIRED: 当前工作区还没有可用预设，请先在设置中创建或启用一个 Agent 预设')
          // 不能只在这里使用兜底引用：编排器会重新读取 session meta。
          // 将旧会话/回归期间生成的错引用自愈为正确引用，避免下一阶段再次失败。
          // 比较必须覆盖作用域与 workspaceSlug：会话移工作区后 presetId 可能不变、
          // 但引用仍指向旧工作区（运行时靠 rebind 能跑，但 meta 与权限模式会停在旧值）。
          const current = session.presetReference
          if (
            !current
            || current.presetId !== reference.presetId
            || current.presetScope !== reference.presetScope
            || current.workspaceSlug !== reference.workspaceSlug
            || session.presetId !== reference.presetId
          ) {
            updateAgentSessionUiMeta(session.id, { presetId: reference.presetId, presetReference: reference })
          }
          getAgentPresetByReference(reference, workspaceSlug)
        },
        startMirror: (session) => feishuBridgeManager.startSessionMirrorRun(session),
        startAgent: () => runAgent(input, event.sender, async (session) => {
          try {
            await feishuBridgeManager.startSessionMirrorRun(session)
          } catch (error) {
            console.error('[飞书 Session 镜像] 草稿会话晋升后流式卡片初始化失败:', error)
          }
        }),
        onMirrorError: (error) => console.error('[飞书 Session 镜像] 流式卡片初始化失败:', error),
      })
    }
  )


  // 中止 Agent 执行。必须等待底层 run 的 finally 完成后才向渲染层返回，
  // 否则用户刚点击「停止」就发送下一条消息时，编排器仍持有 active session，
  // 新消息会被并发保护拒绝，造成必须重复发送一次的体验问题。
  ipcMain.handle(AGENT_IPC_CHANNELS.START_GOAL, async (event, sessionId: string, goal: string, contract?: AgentGoalContract): Promise<AgentGoalState> => {
    assertSensitiveAgentIpcSender(event)
    if (typeof sessionId !== 'string' || typeof goal !== 'string' || !goal.trim()) throw new Error('Goal 不能为空')
    const remoteGoal = await routeGoalToCore('start', sessionId, { goal, contract })
    if (remoteGoal) return remoteGoal.result as AgentGoalState
    // 从哪个窗口发起，Goal 本轮事件就回到哪个窗口（多窗口下不能固定发主窗口）。
    registerWebContents(sessionId, event.sender)
    return goalSessionService.start(sessionId, goal, contract)
  })
  // ===== 模型主动提议建立 Goal =====
  // 非 Goal 轮次注入 propose_goal：模型判断这件事需要多轮持续执行时提议，
  // 用户确认后走与 /goal 完全相同的创建路径（同一份审计与消息投影）。
  const goalProposalInputFor = (sessionId: string): import('@profer/shared').AgentSendInput['goalProposal'] => {
    const policy = normalizeGoalProposalPolicy(getSettings().goalProposalPolicy)
    if (policy === 'disabled') return undefined
    return {
      policy,
      // start() 只允许覆盖 completed 的旧 Goal；已完成的不算「占用中」，否则用户完成一次 Goal 后
      // 该会话再也不会收到 propose_goal（除非手动清除）。
      hasActiveGoal: (() => {
        const existing = goalSessionService.get(sessionId)
        return Boolean(existing && existing.status !== 'completed')
      })(),
      planMode: isSessionPlanMode(sessionId),
      onPropose: (proposal, contract) => {
        if (policy === 'auto') {
          goalSessionService.start(sessionId, proposal.objective, contract)
            // auto 模式不会把提议交给用户，成功后必须出队；否则 hasPending 永久为 true，
            // 后续提议会被工具当成「已有待确认提议」拒绝，而用户从未看到过这张卡。
            .then(() => { goalProposalService.remove(proposal.id) })
            .catch((error) => {
              console.error('[goal] 自动创建提议的 Goal 失败', error)
              emitGoalProposalEvent(sessionId, { type: 'goal_proposal', proposal })
            })
          return
        }
        emitGoalProposalEvent(sessionId, { type: 'goal_proposal', proposal })
      },
    }
  }
  const emitGoalProposalEvent = (sessionId: string, event: import('@profer/shared').ProferEvent): void => {
    emitSessionStreamEvent(sessionId, { kind: 'profer_event', event })
  }
  ipcMain.handle(AGENT_IPC_CHANNELS.LIST_GOAL_PROPOSALS, async (event): Promise<import('@profer/shared').GoalProposal[]> => {
    assertSensitiveAgentIpcSender(event)
    return goalProposalService.list()
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.RESPOND_GOAL_PROPOSAL, async (event, proposalId: string, accepted: boolean): Promise<boolean> => {
    assertSensitiveAgentIpcSender(event)
    if (typeof proposalId !== 'string' || !proposalId) throw new Error('无效的 Goal 提议标识')
    // 先读取不出队：创建失败时保留提议，卡片才能继续显示错误并允许重试。
    const pending = goalProposalService.peek(proposalId)
    if (!pending) return false
    const { proposal, contract } = pending
    registerWebContents(proposal.sessionId, event.sender)
    if (accepted) {
      // 失败直接抛回渲染层，不改发 resolved 事件：发 resolved 会让卡片消失，
      // 用户看不到失败原因，也无法重试。
      const routed = await routeGoalToCore('start', proposal.sessionId, { goal: proposal.objective, contract })
      if (!routed) await goalSessionService.start(proposal.sessionId, proposal.objective, contract)
    }
    goalProposalService.remove(proposalId)
    emitGoalProposalEvent(proposal.sessionId, { type: 'goal_proposal_resolved', proposalId, accepted })
    return true
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.GET_GOAL, async (event, sessionId: string): Promise<AgentGoalState | null> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoal = await routeGoalToCore('get', sessionId)
    if (remoteGoal) return remoteGoal.result as AgentGoalState | null
    return goalSessionService.get(sessionId) ?? null
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.LIST_GOALS, async (event): Promise<AgentGoalState[]> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoal = await routeGoalToCore('list')
    if (remoteGoal) return remoteGoal.result as AgentGoalState[]
    return goalSessionService.list()
  })
  // 跨会话 Goal 总览：活跃槽位读 controller（含未落盘的最新状态），归档读 goals.json。
  ipcMain.handle(AGENT_IPC_CHANNELS.GOAL_OVERVIEW, async (event): Promise<AgentGoalOverview> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoals = await routeGoalToCore('list')
    if (remoteGoals) {
      const goals = remoteGoals.result as AgentGoalState[]
      const history = await routeGoalToCore('history')
      const sessions = await getActiveCoreClient()!.listSessions()
      const describeRemote = (goal: AgentGoalState, archived: boolean): AgentGoalOverviewEntry => ({ goal, archived, sessionTitle: sessions.find(session => (getCurrentCoreTargetId() === 'local' ? session.id : namespaceCoreSessionId(session.id, currentCoreId()!)) === goal.sessionId)?.title })
      const terminal = (goal: AgentGoalState) => ['completed', 'failed', 'stopped'].includes(goal.status)
      return { live: goals.filter(goal => !terminal(goal)).map(goal => describeRemote(goal, false)), history: [...goals.filter(terminal).map(goal => describeRemote(goal, false)), ...((history?.result ?? []) as AgentGoalState[]).map(goal => describeRemote(goal, true))] }
    }
    const describe = (goal: AgentGoalState, archived: boolean): AgentGoalOverviewEntry => {
      const session = getAgentSessionMeta(goal.sessionId)
      return { goal, sessionTitle: session?.title, workspaceId: session?.workspaceId, archived }
    }
    const { live, history } = loadGoalOverview(GOAL_STORE_PATH())
    const liveById = new Map(goalSessionService.list().map((goal) => [goal.id, goal]))
    const storedLive = (live.length > 0 ? live : []).map((goal) => liveById.get(goal.id) ?? goal)
    for (const goal of goalSessionService.list()) {
      if (!storedLive.some((item) => item.id === goal.id)) storedLive.push(goal)
    }
    // 终态但仍占着槽位的 Goal 归到历史：它们不是「进行中」，也不该等用户手动清除才出现。
    const isTerminal = (goal: AgentGoalState): boolean => goal.status === 'completed' || goal.status === 'stopped' || goal.status === 'failed'
    const activeGoals = storedLive.filter((goal) => !isTerminal(goal))
    const endedGoals = storedLive.filter(isTerminal)
    const endedIds = new Set(endedGoals.map((goal) => goal.id))
    const ended = [
      ...endedGoals.map((goal) => describe(goal, false)),
      ...history.filter((goal) => !endedIds.has(goal.id)).map((goal) => describe(goal, true)),
    ].sort((a, b) => b.goal.updatedAt - a.goal.updatedAt)
    return {
      live: activeGoals.sort((a, b) => b.updatedAt - a.updatedAt).map((goal) => describe(goal, false)),
      history: ended,
    }
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.PAUSE_GOAL, async (event, sessionId: string): Promise<AgentGoalState> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoal = await routeGoalToCore('pause', sessionId)
    if (remoteGoal) return remoteGoal.result as AgentGoalState
    return goalSessionService.pause(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.RESUME_GOAL, async (event, sessionId: string): Promise<AgentGoalState> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoal = await routeGoalToCore('resume', sessionId)
    if (remoteGoal) return remoteGoal.result as AgentGoalState
    registerWebContents(sessionId, event.sender)
    return goalSessionService.resume(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.STOP_GOAL, async (event, sessionId: string): Promise<AgentGoalState> => {
    assertSensitiveAgentIpcSender(event)
    const remoteGoal = await routeGoalToCore('stop', sessionId)
    if (remoteGoal) return remoteGoal.result as AgentGoalState
    return goalSessionService.stop(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLEAR_GOAL, async (event, sessionId: string): Promise<void> => {
    assertSensitiveAgentIpcSender(event)
    if (await routeGoalToCore('clear', sessionId)) return
    goalSessionService.clear(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.UPDATE_GOAL, async (event, sessionId: string, patch: { goal?: string; contract?: AgentGoalContract; limits?: AgentGoalLimitsPatch }): Promise<AgentGoalState> => {
    assertSensitiveAgentIpcSender(event)
    if (typeof sessionId !== 'string' || !patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的 Goal 更新参数')
    const remoteGoal = await routeGoalToCore('update', sessionId, { patch })
    if (remoteGoal) return remoteGoal.result as AgentGoalState
    return goalSessionService.update(sessionId, patch)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.GET_GOAL_HISTORY, async (event, sessionId: string): Promise<AgentGoalState[]> => {
    assertSensitiveAgentIpcSender(event)
    if (typeof sessionId !== 'string') throw new Error('无效的 Goal 会话标识')
    const remoteGoal = await routeGoalToCore('history', sessionId)
    if (remoteGoal) return remoteGoal.result as AgentGoalState[]
    return goalSessionService.history(sessionId)
  })

  ipcMain.handle(
    AGENT_IPC_CHANNELS.STOP_AGENT,
    async (event, sessionId: string, runId?: string, scope?: { targetId: string; generation: number }): Promise<AgentStopOutcome> => {
      assertSensitiveAgentIpcSender(event)
      if (scope && (scope.targetId !== getCurrentCoreTargetId() || scope.generation !== getCoreTargetGeneration())) throw new Error('Core已切换，未发送停止操作')
      const route = captureCoreNativeRoute(sessionId)
      if (route) {
        const target = listCoreTargets().targets.find(item => item.id === getCurrentCoreTargetId())
        // 旧 Core 没有按 run 停止的能力位：退回会话级停止（同一会话只有一个 owner run，
        // 不会误停其他会话）。否则旧内核上的「暂停」永远失败，界面停在 stopping。
        if (!target?.capabilities?.includes('agent.stop.run.v1')) {
          console.warn('[Core] 当前 Core 不支持按运行停止，退回会话级停止')
          const outcome = await route.client.stop(route.sessionId, undefined, route.assertCurrent)
          stopCoreSessionMirror(sessionId)
          return outcome.stopped ? 'stopped' : 'already_finished'
        }
        if (!runId) throw new Error('该轮未取得Core运行身份，不会停止其他轮')
        const outcome = await route.client.stop(route.sessionId, runId, route.assertCurrent)
        stopCoreSessionMirror(sessionId)
        return outcome.stopped ? 'stopped' : 'already_finished'
      }
      feishuBridgeManager.stopSessionMirrorRun(sessionId)
      const goal = goalSessionService.get(sessionId)
      const ownedByGoal = isGoalRunActive(sessionId, goal?.activeRunId)
      const ordinaryStop: Promise<AgentStopOutcome> = ownedByGoal
        ? Promise.resolve('already_finished')
        : stopAgentAndWait(sessionId)
      // 中断只暂停 Goal（对齐 Codex），用户再发消息即可续上；真停止走 /goal stop。
      const goalStop = goal?.status === 'active'
        ? goalSessionService.pauseForInterrupt(sessionId)
        : Promise.resolve()
      // 点击当刻就请求停止普通 owner；不在另一个 await 后按 sessionId 停掉新运行。
      const [outcome] = await Promise.all([ordinaryStop, goalStop])
      return outcome
    }
  )

  // ===== Agent 队列消息 =====

  // 排队发送消息
  ipcMain.handle(
    AGENT_IPC_CHANNELS.QUEUE_MESSAGE,
    async (event, input: import('@profer/shared').AgentQueueMessageInput): Promise<string> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input.userMessage !== 'string' || !input.userMessage.trim()) throw new Error('无效的队列消息')
      const route = resolveSessionCoreRoute(input.sessionId)
      if (route) {
        const queued = await route.client.queueMessage(route.sessionId, input.userMessage, {
          uuid: input.uuid, rawUserMessage: input.rawUserMessage, interrupt: input.interrupt,
        })
        return queued.messageId
      }
      return queueAgentMessage(input, event.sender)
    }
  )

  // ===== Agent 后台任务管理 =====

  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_BACKGROUND_COMMANDS,
    async (event, sessionId: string): Promise<import('@profer/shared').BackgroundCommandSnapshot[]> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
        throw new Error('无效的后台任务会话标识')
      }
      if (resolveSessionCoreRoute(sessionId)) return []
      return piBackgroundTaskManager.listCommands(sessionId)
    }
  )

  // 获取任务输出。任务归属和输出路径由主进程 adapter 决定，renderer 只能提供会话/任务标识。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_TASK_OUTPUT,
    async (event, input: GetTaskOutputInput): Promise<GetTaskOutputResult> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input !== 'object') throw new Error('无效的后台任务查询参数')
      if (typeof input.sessionId !== 'string' || !input.sessionId.trim() || input.sessionId.length > 200) {
        throw new Error('无效的后台任务会话标识')
      }
      if (typeof input.taskId !== 'string' || !input.taskId.trim() || input.taskId.length > 200) {
        throw new Error('无效的后台任务标识')
      }
      if (input.block !== undefined && typeof input.block !== 'boolean') {
        throw new Error('无效的后台任务阻塞参数')
      }
      if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 0 || input.timeoutMs > 30_000)) {
        throw new Error('无效的后台任务超时时间')
      }
      const route = resolveSessionCoreRoute(input.sessionId)
      if (route) return route.client.getTaskOutput(route.sessionId, input.taskId, { block: input.block, timeoutMs: input.timeoutMs })
      return getAgentTaskOutput(input.sessionId, input.taskId, {
        block: input.block,
        timeoutMs: input.timeoutMs,
      })
    }
  )

  // 查询 runtime 能力。只读快照由主进程适配器提供，renderer 不自行推断。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_RUNTIME_CAPABILITIES,
    async (event, runtime: unknown): Promise<import('@profer/shared').AgentRuntimeCapabilities> => {
      assertSensitiveAgentIpcSender(event)
      if (!isAgentRuntime(runtime)) throw new Error(`无效的 Agent runtime: ${String(runtime)}`)
      return getAgentRuntimeCapabilities(runtime)
    },
  )

  // ===== Agent 权限系统 =====

  // 响应权限请求
  ipcMain.handle(
    AGENT_IPC_CHANNELS.PERMISSION_RESPOND,
    async (event, response: PermissionResponse): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      const { requestId, behavior, alwaysAllow } = response
      if (getCurrentCoreTargetId() !== 'local') {
        const remote = parseCoreSessionId(response.sessionId ?? '')
        const client = getActiveCoreClient()
        if (!remote || remote.coreId !== currentCoreId() || !client) throw new Error('权限请求不属于当前远程 Core')
        const handled = await client.respondPermission({ sessionId: remote.sessionId, requestId, runId: response.runId, behavior, alwaysAllow })
        if (!handled) throw new Error('远程 Core 已不存在该权限请求')
        return
      }
      if (getCurrentCoreTargetId() === 'local' && (getLocalCoreClient() || isLocalCoreEnabled())) {
        const client = getLocalCoreClient()
        if (!client || !response.sessionId) throw new Error('本地Core未就绪或审批缺少会话身份')
        if (!await client.respondPermission({ sessionId: response.sessionId, requestId, runId: response.runId, behavior, alwaysAllow })) throw new Error('Core权限请求已失效')
        return
      }
      const sessionId = permissionService.respondToPermission(requestId, behavior, alwaysAllow)

      // 发送 permission_resolved 事件给渲染进程
      if (sessionId) {
        const payload: import('@profer/shared').AgentStreamPayload = {
          kind: 'profer_event',
          event: { type: 'permission_resolved', requestId, behavior },
        }
        // 必须进事件总线：remote-service 订阅 agentEventBus 后广播给所有 Pocket 客户端，
        // 并写入 WS 事件重放日志。若只走 event.sender.send，桌面端作答后移动端横幅不会消失
        //（与 WS 路径 respond_permission 的事件名/载荷保持一致）。
        // 统一出口仅在“该 session 未绑定 / 绑定已销毁 / 绑定不是本窗口”时补一次直发；
        // 已绑定时中间件已送达，不再直发，避免同一窗口渲染层收到两份同事件。
        emitSessionStreamEvent(sessionId, payload, event.sender)
      }
    }
  )

  // 停止任务。Agent 任务交给 runtime adapter；Pi 的 owned Shell 服务走 registry 的安全停止路径。
  // 不支持或无法确认归属时明确抛错，禁止静默成功。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.STOP_TASK,
    async (event, input: StopTaskInput): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (!input || typeof input !== 'object') throw new Error('无效的后台任务停止参数')
      if (typeof input.sessionId !== 'string' || !input.sessionId.trim() || input.sessionId.length > 200) {
        throw new Error('无效的后台任务会话标识')
      }
      if (typeof input.taskId !== 'string' || !input.taskId.trim() || input.taskId.length > 200) {
        throw new Error('无效的后台任务标识')
      }
      if (input.type !== 'agent' && input.type !== 'shell') {
        throw new Error('无效的后台任务类型')
      }
      const route = resolveSessionCoreRoute(input.sessionId)
      if (route) { await route.client.stopTask(route.sessionId, input.taskId, input.type); return }
      await stopAgentTask(input.sessionId, input.taskId, input.type)
    }
  )

  // 可信手动切换会话权限：保存来源，运行中热切换并投影权威状态。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_PERMISSION_MODE,
    async (event, sessionId: string, mode: ProferPermissionMode, expectedRevision?: number): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      if (!isProferPermissionMode(mode)) {
        throw new Error(`无效的权限模式: ${mode}`)
      }
      // Core 自己记录可信配置来源；IPC 不允许发送方自报 user 标记。
      const core = await routeSessionMetaToCore(sessionId, { permissionMode: mode, expectedRevision })
      if (core) return core
      // 会话不存在时直接抛错（避免 updateAgentSessionMeta 的通用异常被降级为 warn）
      if (!getAgentSessionMeta(sessionId)) {
        throw new Error(`Agent 会话不存在: ${sessionId}`)
      }
      const current = getAgentSessionMeta(sessionId)!
      if (expectedRevision !== undefined && (current.revision ?? 0) !== expectedRevision) {
        throw new Error('REVISION_CONFLICT: 会话状态已更新，请刷新后重试')
      }
      const updated = updateAgentSessionMeta(sessionId, { permissionMode: mode, permissionModeSource: 'user' })
      // 若 session 正在跑，同步热切换运行时模式；失败时广播回滚后的权威状态。
      if (isAgentSessionActive(sessionId)) {
        await updateAgentPermissionMode(sessionId, mode).catch((err) => {
          const restored = updateAgentSessionMeta(sessionId, { permissionMode: current.permissionMode, permissionModeSource: current.permissionModeSource })
          publishAgentSessionProjection(restored)
          throw err
        })
      }
      publishAgentSessionProjection(updated)
      // 计划模式下等待的 Goal 在切换为可执行模式后立即继续。
      goalSessionService.nudge(sessionId)
      return updated
    }
  )

  // 空闲会话的 Codex Fast Mode：下一轮 Pi 请求读取持久化状态。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_CODEX_FAST_MODE,
    async (event, sessionId: string, enabled: boolean): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof enabled !== 'boolean') throw new Error(`无效的 Codex Fast Mode 状态: ${String(enabled)}`)
      const core = await routeSessionMetaToCore(sessionId, { codexFastMode: enabled })
      if (core) return core
      if (!getAgentSessionMeta(sessionId)) throw new Error(`Agent 会话不存在: ${sessionId}`)
      if (isAgentSessionActive(sessionId)) throw new Error('Agent 正在运行，完成后再切换快速模式')
      await prepareAgentSessionConfigurationChange(sessionId)
      return updateAgentSessionUiMeta(sessionId, { codexFastMode: enabled })
    },
  )

  // Codex 推理档位跨会话记忆
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_OPENAI_THINKING,
    async (event, sessionId: string, level: AgentThinkingLevel | null): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      const validLevels: (AgentThinkingLevel | null)[] = [null, 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      // level 为 null 表示「使用全局默认」（清除会话级覆盖）
      if (level !== null && !validLevels.includes(level)) {
        throw new Error(`无效的推理档位: ${String(level)}`)
      }
      const core = await routeSessionMetaToCore(sessionId, { openAIThinkingLevel: level })
      if (core) return core
      if (!getAgentSessionMeta(sessionId)) throw new Error(`Agent 会话不存在: ${sessionId}`)
      if (isAgentSessionActive(sessionId)) throw new Error('Agent 正在运行，完成后再切换推理档位')
      await prepareAgentSessionConfigurationChange(sessionId)
      return updateAgentSessionUiMeta(sessionId, { openAIThinkingLevel: level })
    },
  )

  // 会话级推理强度覆盖（Claude/Pi 通用）：手动切换优先于预设/全局，null=清除覆盖。
  // 与 OpenAI 档位一致：运行中拒绝切换，只在本轮结束后（下一轮 query）生效。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_AGENT_EFFORT,
    async (event, sessionId: string, effort: AgentEffort | null): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      const validEfforts: (AgentEffort | null)[] = [null, 'low', 'medium', 'high', 'max']
      if (effort !== null && !validEfforts.includes(effort)) {
        throw new Error(`无效的推理强度: ${String(effort)}`)
      }
      const core = await routeSessionMetaToCore(sessionId, { agentEffort: effort })
      if (core) return core
      if (!getAgentSessionMeta(sessionId)) throw new Error(`Agent 会话不存在: ${sessionId}`)
      if (isAgentSessionActive(sessionId)) throw new Error('Agent 正在运行，完成后再切换思考强度')
      await prepareAgentSessionConfigurationChange(sessionId)
      return updateAgentSessionUiMeta(sessionId, { agentEffort: effort })
    },
  )

  // 查询某 Pi 模型可用的推理档位能力（renderer 思考档位菜单动态展示）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_PI_REASONING_CAPABILITY,
    async (_, provider: ProviderType, modelId: string | undefined, baseUrl?: string): Promise<ReasoningCapability | undefined> => {
      return resolvePiReasoningCapability(provider, modelId, baseUrl)
    },
  )

  // 首次发送前选择 runtime；正式会话永久绑定，旧会话及原生恢复资产不迁移。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_AGENT_RUNTIME,
    async (event, sessionId: string, runtime: AgentRuntime): Promise<AgentSessionMeta> => {
      assertSensitiveAgentIpcSender(event)
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
        throw new Error('Agent 会话标识无效')
      }
      // 兼容旧客户端的幂等调用。不能把修改请求发给仍允许重绑的旧 Core。
      if (runtime !== 'pi') throw new Error('不支持指定的执行引擎，请新建 Pi 会话。')
      const route = resolveSessionCoreRoute(sessionId)
      if (route) {
        const generation = getCoreTargetGeneration()
        const current = (await route.client.listSessions({ includeArchived: true })).find(item => item.id === route.sessionId)
        if (!current || getCoreTargetGeneration() !== generation || resolveSessionCoreRoute(sessionId)?.client !== route.client) throw new Error('Core 会话不可用或目标已切换')
        assertPiExecution(runtime, classifyAgentHistory(current.agentRuntime))
        return route.coreId ? projectCoreSessionMeta(current, route.coreId) : current as AgentSessionMeta
      }
      const current = getAgentSessionMeta(sessionId)
      if (!current) throw new Error(`Agent 会话不存在: ${sessionId}`)
      assertPiExecution(runtime, classifyAgentHistory(current.agentRuntime))
      return current
    },
  )

  // ===== 工作区记忆文件管理 =====

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_MEMORY_SUMMARY,
    async (_, workspaceSlug: string): Promise<WorkspaceMemorySummary> => {
      return getWorkspaceMemorySummary(workspaceSlug)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.READ_WORKSPACE_PROFILE,
    async (_, workspaceSlug: string): Promise<SkillFileContent> => {
      return readWorkspaceProfile(workspaceSlug)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.WRITE_WORKSPACE_PROFILE,
    async (event, workspaceSlug: string, content: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      writeWorkspaceProfile(workspaceSlug, content)
    },
    assertSensitiveAgentIpcSender
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.LIST_WORKSPACE_AUTO_MEMORY_FILES,
    async (_, workspaceSlug: string) => {
      return listWorkspaceAutoMemoryFiles(workspaceSlug)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.READ_WORKSPACE_AUTO_MEMORY_FILE,
    async (_, workspaceSlug: string, relativePath: string): Promise<SkillFileContent> => {
      return readWorkspaceAutoMemoryFile(workspaceSlug, relativePath)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AUTO_MEMORY_FILE,
    async (event, workspaceSlug: string, relativePath: string, content: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      writeWorkspaceAutoMemoryFile(workspaceSlug, relativePath, content)
    },
    assertSensitiveAgentIpcSender
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.LIST_WORKSPACE_MEMORY_ARCHIVE_FILES,
    async (_, workspaceSlug: string) => {
      return listWorkspaceMemoryArchiveFiles(workspaceSlug)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.READ_WORKSPACE_MEMORY_ARCHIVE_FILE,
    async (_, workspaceSlug: string, relativePath: string): Promise<SkillFileContent> => {
      return readWorkspaceMemoryArchiveFile(workspaceSlug, relativePath)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.WRITE_WORKSPACE_MEMORY_ARCHIVE_FILE,
    async (event, workspaceSlug: string, relativePath: string, content: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      writeWorkspaceMemoryArchiveFile(workspaceSlug, relativePath, content)
    },
    assertSensitiveAgentIpcSender
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.SEARCH_MEMORY_ARCHIVE,
    async (_event, workspaceSlug: string, query: string, topK?: number) => {
      const searcher = createMemoryArchiveSearcher(getWorkspaceMemoryArchivePath(workspaceSlug))
      try {
        return searcher.search(query, topK ?? 20)
      } finally {
        searcher.close()
      }
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.RESOLVE_MEMORY_WIKILINK,
    async (_event, workspaceSlug: string, name: string): Promise<MemoryWikilinkTarget | null> => {
      const archiveDir = getLegacyMemoryArchivePath(workspaceSlug)
      const autoDir = getWorkspaceAutoMemoryDir(workspaceSlug)
      return resolveMemoryWikilink(archiveDir, autoDir, name)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_MEMORY_BACKLINKS,
    async (_event, workspaceSlug: string, currentAbsolutePath: string, currentLinkName: string): Promise<MemoryBacklink[]> => {
      const archiveDir = getLegacyMemoryArchivePath(workspaceSlug)
      const autoDir = getWorkspaceAutoMemoryDir(workspaceSlug)
      return findMemoryBacklinks(archiveDir, autoDir, currentAbsolutePath, currentLinkName)
    }
  )

  // 全局记忆：与工作区记忆同一策略——数据归 Core 时读写 Core 的配置目录，否则读桌面本机。
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.GET_GLOBAL_MEMORY_SUMMARY,
    async (): Promise<GlobalMemorySummary> => getGlobalMemorySummary()
  )
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.LIST_GLOBAL_MEMORY_FILES,
    async (): Promise<SkillFileNode[]> => listGlobalMemoryFiles()
  )
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.READ_GLOBAL_MEMORY_FILE,
    async (_, relativePath: string): Promise<SkillFileContent> => readGlobalMemoryFile(relativePath)
  )
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.WRITE_GLOBAL_MEMORY_FILE,
    async (_, relativePath: string, content: string): Promise<void> => writeGlobalMemoryFile(relativePath, content),
    assertSensitiveAgentIpcSender
  )
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.DELETE_GLOBAL_MEMORY_FILE,
    async (_, relativePath: string): Promise<void> => deleteGlobalMemoryFile(relativePath),
    assertSensitiveAgentIpcSender
  )
  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.SEARCH_GLOBAL_MEMORY,
    async (_, query: string, topK?: number) => searchGlobalMemory(query, topK)
  )

  // ===== Chat 工具管理 =====

  /** 凭据、自定义工具与连接测试只有桌面持有的 chat-tools.json 才有；Core 拥有 Chat 时不得读写桌面配置。 */
  const assertDesktopChatToolsAvailable = (): void => {
    if (getCurrentCoreTargetId() !== 'local' || localCoreOwnsBusinessData()) {
      throw new Error('Chat 工具由当前 Core 持有；桌面不读取或修改本机配置')
    }
  }

  // 获取所有工具信息
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.GET_ALL_TOOLS,
    async (): Promise<ChatToolInfo[]> => {
      const routed = await routeCoreChatTools('list', [])
      return routed?.tools ?? getAllToolInfos()
    }
  )

  // 获取工具凭据
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.GET_TOOL_CREDENTIALS,
    async (_, toolId: string, provider?: string): Promise<Record<string, string>> => {
      // Core 持有的凭据不回显到渲染进程；设置页用工具目录里的 available 表达“已配置”。
      assertDesktopChatToolsAvailable()
      return getToolCredentials(toolId, provider)
    }
  )

  // 更新工具开关状态
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.UPDATE_TOOL_STATE,
    async (_, toolId: string, state: ChatToolState, scope?: { targetId: string; generation: number }): Promise<void> => {
      const routed = await routeCoreChatTools('update_state', [toolId, state], scope)
      if (routed) return
      updateToolState(toolId, state)
    }
  )

  // 更新工具凭据
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.UPDATE_TOOL_CREDENTIALS,
    async (_, toolId: string, credentials: Record<string, string>, scope?: { targetId: string; generation: number }): Promise<void> => {
      // Core 持有 Chat 时凭据写入 Core 自己的配置；桌面只负责把它送到当前目标。
      const routed = await routeCoreChatTools('update_credentials', [toolId, credentials], scope)
      if (routed) return
      assertDesktopChatToolsAvailable()
      updateToolCredentials(toolId, credentials)
    }
  )

  // 创建自定义工具
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.CREATE_CUSTOM_TOOL,
    async (_, meta: ChatToolMeta): Promise<void> => {
      assertDesktopChatToolsAvailable()
      addCustomTool(meta)
    }
  )

  // 删除自定义工具
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.DELETE_CUSTOM_TOOL,
    async (_, toolId: string): Promise<void> => {
      assertDesktopChatToolsAvailable()
      deleteCustomTool(toolId)
    }
  )

  // 测试工具连接
  ipcMain.handle(
    CHAT_TOOL_IPC_CHANNELS.TEST_TOOL,
    async (_, toolId: string, scope?: { targetId: string; generation: number }): Promise<{ success: boolean; message: string }> => {
      // 连接测试同样由 Core 执行；Core 未持有 Chat 时才回退桌面凭据。
      if (scope) {
        const routed = await routeCoreChatToolTest([toolId], scope)
        if (routed) return routed
      }
      assertDesktopChatToolsAvailable()
      // 记忆工具：本地文件记忆，无需测试连接
      if (toolId === 'memory') {
        return { success: true, message: '本地文件记忆已就绪' }
      }
      // 联网搜索工具测试
      if (toolId === 'web-search') {
        const { getToolCredentials: getCredentials } = await import('./lib/chat-tool-config')
        const credentials = getCredentials('web-search')
        if (!credentials.apiKey) {
          return { success: false, message: '请先填写 Tavily API Key' }
        }
        try {
          const response = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: credentials.apiKey,
              query: 'test connection',
              search_depth: 'basic',
              max_results: 1,
            }),
          })
          if (!response.ok) {
            const errorText = await response.text()
            return { success: false, message: `API 请求失败 (${response.status}): ${errorText}` }
          }
          return { success: true, message: '连接成功，Tavily 搜索 API 可用' }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          return { success: false, message: `连接失败: ${msg}` }
        }
      }
      // AI 图片生成工具测试：官方模式走 Profer 登录态，自带 Key 模式按所选 provider 测试。
      if (toolId === 'gpt-image') {
        const { testGptImageConnection } = await import('./lib/gpt-image-connection')
        return testGptImageConnection()
      }
      if (toolId === 'nano-banana') {
        const { testLegacyImageToolConnection } = await import('./lib/gpt-image-connection')
        return testLegacyImageToolConnection(toolId)
      }
      return { success: false, message: `工具 ${toolId} 不支持测试` }
    }
  )

  // ===== AskUserQuestion 交互式问答 =====

  // 响应 AskUser 请求
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ASK_USER_RESPOND,
    async (event, response: AskUserResponse): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      const { requestId, answers } = response
      if (getCurrentCoreTargetId() !== 'local') {
        const remote = parseCoreSessionId(response.sessionId ?? '')
        const client = getActiveCoreClient()
        if (!remote || remote.coreId !== currentCoreId() || !client) throw new Error('问答请求不属于当前远程Core')
        if (!await client.respondAskUser({ sessionId: remote.sessionId, requestId, runId: response.runId, answers })) throw new Error('远程问答已失效或归属不匹配')
        return
      }
      if (getCurrentCoreTargetId() === 'local' && (getLocalCoreClient() || isLocalCoreEnabled())) {
        const client = getLocalCoreClient()
        if (!client || !response.sessionId) throw new Error('本地Core未就绪或问答缺少会话身份')
        if (!await client.respondAskUser({ sessionId: response.sessionId, requestId, runId: response.runId, answers })) throw new Error('Core问答已失效')
        return
      }
      const sessionId = await askUserService.respondToAskUser(requestId, answers)

      if (sessionId) {
        const payload: import('@profer/shared').AgentStreamPayload = {
          kind: 'profer_event',
          event: { type: 'ask_user_resolved', requestId },
        }
        // 同步进事件总线（广播给 Pocket + 写重放日志），与 WS 路径 respond_ask_user 一致；
        // 统一出口只在未绑定/绑定已销毁/绑定非本窗口时补直发，避免重复投递。
        emitSessionStreamEvent(sessionId, payload, event.sender)
      }
    }
  )

  // ===== ExitPlanMode 计划审批 =====

  // 响应 ExitPlanMode 请求
  ipcMain.handle(
    AGENT_IPC_CHANNELS.EXIT_PLAN_MODE_RESPOND,
    async (event, response: ExitPlanModeResponse): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() !== 'local') {
        const remote = parseCoreSessionId(response.sessionId ?? '')
        const client = getActiveCoreClient()
        if (!remote || remote.coreId !== currentCoreId() || !client) throw new Error('计划审批不属于当前远程Core')
        if (!await client.respondExitPlan({ ...response, sessionId: remote.sessionId })) throw new Error('远程计划审批已失效或归属不匹配')
        return
      }
      if (getCurrentCoreTargetId() === 'local' && (getLocalCoreClient() || isLocalCoreEnabled())) {
        const client = getLocalCoreClient()
        if (!client || !response.sessionId) throw new Error('本地Core未就绪或计划审批缺少会话身份')
        if (!await client.respondExitPlan({ ...response, sessionId: response.sessionId })) throw new Error('Core计划审批已失效')
        return
      }
      const result = exitPlanService.respondToExitPlanMode(response)

      if (result) {
        const { sessionId, targetMode } = result

        // 通知渲染进程请求已处理
        const resolvedPayload: import('@profer/shared').AgentStreamPayload = {
          kind: 'profer_event',
          event: { type: 'exit_plan_mode_resolved', requestId: response.requestId },
        }
        // 同步进事件总线（广播给 Pocket + 写重放日志），与 WS 路径 respond_exit_plan_mode 一致；
        // 统一出口只在未绑定/绑定已销毁/绑定非本窗口时补直发，避免重复投递。
        emitSessionStreamEvent(sessionId, resolvedPayload, event.sender)

        // 如果用户选择了新的权限模式，通知渲染进程更新 UI
        if (targetMode) {
          const meta = getAgentSessionMeta(sessionId)
          // 持久化到 session meta，和 cycleMode 路径保持一致（重启后该 session 能恢复）
          if (meta) {
            try {
              const updated = updateAgentSessionMeta(sessionId, { permissionMode: targetMode, permissionModeSource: 'user' })
              publishAgentSessionProjection(updated)
            } catch (err) {
              console.warn(`[IPC] ExitPlanMode 持久化 session 权限模式失败: sessionId=${sessionId}`, err)
            }
          }
          const modePayload: import('@profer/shared').AgentStreamPayload = {
            kind: 'profer_event',
            event: { type: 'permission_mode_changed', mode: targetMode },
          }
          // 与 WS 路径同样广播，否则桌面端完成计划审批后 Pocket 侧权限模式仍会滞后；
          // 统一出口只在未绑定/绑定已销毁/绑定非本窗口时补直发，避免重复投递。
          emitSessionStreamEvent(sessionId, modePayload, event.sender)
          console.log(`[IPC] ExitPlanMode 权限模式切换: ${targetMode}`)
        }
      }
    }
  )

  // ===== 待处理请求恢复 =====

  // 获取所有待处理的交互请求快照（渲染进程重载后恢复状态）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_PENDING_REQUESTS,
    async (event): Promise<import('@profer/shared').PendingRequestsSnapshot> => {
      assertSensitiveAgentIpcSender(event)
      if (getCurrentCoreTargetId() !== 'local') {
        const client = getActiveCoreClient()
        const coreId = currentCoreId()
        if (!client || !coreId) throw new Error('当前远程内核未连接')
        const generation = getCoreTargetGeneration()
        const snapshot = await client.listAllPendingRequests()
        const project = <T extends { sessionId: string }>(request: T): T => ({ ...request, sessionId: namespaceCoreSessionId(request.sessionId, coreId) })
        if (getActiveCoreClient() !== client || currentCoreId() !== coreId || getCoreTargetGeneration() !== generation) throw new Error('Core已切换，忽略旧待处理请求快照')
        return { ...snapshot,
          permissions: snapshot.permissions.map(project), askUsers: snapshot.askUsers.map(project), exitPlans: snapshot.exitPlans.map(project) }
      }
      if (getCurrentCoreTargetId() === 'local' && (getLocalCoreClient() || isLocalCoreEnabled())) {
        const client = getLocalCoreClient()
        if (!client) throw new Error('本地Core未就绪')
        return await client.listAllPendingRequests()
      }
      return {
        permissions: permissionService.getPendingRequests(),
        askUsers: askUserService.getPendingRequests(),
        exitPlans: exitPlanService.getPendingRequests(),
        goalProposals: goalProposalService.list(),
      }
    }
  )

  ipcMain.handle(AGENT_IPC_CHANNELS.GET_PI_HARNESS_SNAPSHOT, async (event, sessionId: string) => {
    assertSensitiveAgentIpcSender(event)
    const core = await invokeCoreNative(sessionId, 'harness')
    if (core) return core.result
    const { loadPiHarnessSnapshot } = await import('./lib/pi-harness/pi-harness-store')
    const { toPiHarnessSnapshotView } = await import('./lib/pi-harness/snapshot-view')
    return toPiHarnessSnapshotView(loadPiHarnessSnapshot(sessionId))
  })

  // ===== Project Graph =====
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_GRAPH,
    async (event, sessionId: string) => {
      assertSensitiveAgentIpcSender(event)
      if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 128) {
        throw new Error('无效的会话标识')
      }
      const core = await invokeCoreNative(sessionId, 'graph')
      if (core) return core.result
      const { loadGraph } = await import('./lib/project-graph-service')
      return loadGraph(sessionId)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_GRAPH_SUMMARY,
    async (event, sessionId: string) => {
      assertSensitiveAgentIpcSender(event)
      if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 128) {
        throw new Error('无效的会话标识')
      }
      const core = await invokeCoreNative(sessionId, 'graph_summary')
      if (core) return core.result
      const { getGraphSummary } = await import('./lib/project-graph-service')
      return getGraphSummary(sessionId)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.APPEND_GRAPH_EVENT,
    async (event, sessionId: string, graphEvent: import('@profer/project-core').GraphEvent) => {
      assertSensitiveAgentIpcSender(event)
      if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 128) {
        throw new Error('无效的会话标识')
      }
      if (!graphEvent || typeof graphEvent !== 'object' || !graphEvent.type) {
        throw new Error('无效的图事件')
      }
      const core = await invokeCoreNative(sessionId, 'graph_append', { event: graphEvent })
      if (core) return core.result
      const { appendGraphEvent } = await import('./lib/project-graph-service')
      appendGraphEvent(sessionId, graphEvent)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.RUN_RETROSPECTIVE,
    async (_event, sessionId: string) => {
      const { runRetrospective } = await import('./lib/retrospective-service')
      return runRetrospective(sessionId)
    },
  )

  // ===== Agent 附件 =====

  // 保存文件到 Agent session 工作目录。
  // destination=session 是会话文件区导入（工作台根目录）；默认 attachment 是消息附件。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_FILES_TO_SESSION,
    async (event, input: AgentSaveFilesInput): Promise<AgentSavedFile[]> => {
      assertSensitiveAgentIpcSender(event)
      const destination = input.destination === 'session' ? 'session' : 'attachment'
      const route = captureCoreNativeRoute(input.sessionId)
      if (route) {
        const results: AgentSavedFile[] = []
        for (const file of input.files) {
          const saved = destination === 'session'
            ? await route.client.importSessionFile(route.sessionId, file.filename, file.data)
            : await route.client.saveAttachment(route.sessionId, file.filename, file.data)
          route.assertCurrent()
          results.push({ filename: saved.filename, targetPath: saved.path })
        }
        return results
      }
      assertLocalWorkspaceFiles()
      return saveFilesToAgentSession(input)
    }
  )

  // 保存文件到工作区文件目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_FILES_TO_WORKSPACE,
    async (_, input: AgentSaveWorkspaceFilesInput): Promise<AgentSavedFile[]> => {
      assertLocalWorkspaceFiles()
      return saveFilesToWorkspaceFiles(input)
    }
  )

  // 获取工作区文件目录路径
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_FILES_PATH,
    async (_, workspaceSlug: string): Promise<string> => {
      assertLocalWorkspaceFiles()
      // project 下返回项目根（工作区就是项目文件夹）；managed 保持 workspace-files 子目录。
      return resolveWorkspaceFilesUiRootPath(workspaceSlug)
    }
  )

  // 打开文件夹选择对话框
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FOLDER_DIALOG,
    async (): Promise<{ path: string; name: string } | null> => {
      assertLocalWorkspaceFiles()
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      if (!win) return null

      const result = await dialog.showOpenDialog(win, {
        properties: ['openDirectory'],
        title: '选择文件夹',
      })

      if (result.canceled || result.filePaths.length === 0) return null

      const folderPath = result.filePaths[0]!
      const name = folderPath.split('/').filter(Boolean).pop() || 'folder'
      return { path: folderPath, name }
    }
  )

  // 附加外部目录到 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_DIRECTORY,
    async (_, input: AgentAttachDirectoryInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedDirectories ?? []
      if (existing.includes(input.directoryPath)) return existing

      const updated = [...existing, input.directoryPath]
      updateAgentSessionMeta(input.sessionId, { attachedDirectories: updated })
      // 启动附加目录文件监听
      watchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 移除会话的附加目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_DIRECTORY,
    async (_, input: AgentAttachDirectoryInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedDirectories ?? []
      const updated = existing.filter((d) => d !== input.directoryPath)
      updateAgentSessionMeta(input.sessionId, { attachedDirectories: updated })
      // 停止附加目录文件监听
      unwatchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 附加外部文件到 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_FILE,
    async (_, input: AgentAttachFileInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const { realpathSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const safePath = realpathSync(resolve(input.filePath))
      const stats = statSync(safePath)
      if (!stats.isFile()) throw new Error('只能附加文件')

      const existing = meta.attachedFiles ?? []
      if (existing.includes(safePath)) return existing

      const updated = [...existing, safePath]
      updateAgentSessionMeta(input.sessionId, { attachedFiles: updated })
      return updated
    }
  )

  // 移除会话的附加文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_FILE,
    async (_, input: AgentAttachFileInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedFiles ?? []
      const updated = existing.filter((f) => f !== input.filePath)
      updateAgentSessionMeta(input.sessionId, { attachedFiles: updated })
      return updated
    }
  )

  // 附加外部目录到工作区（所有会话可访问）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_DIRECTORY,
    async (_, input: WorkspaceAttachDirectoryInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const updated = attachWorkspaceDirectory(input.workspaceSlug, input.directoryPath)
      watchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 移除工作区的附加目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_WORKSPACE_DIRECTORY,
    async (_, input: WorkspaceAttachDirectoryInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const updated = detachWorkspaceDirectory(input.workspaceSlug, input.directoryPath)
      unwatchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 附加外部文件到工作区（所有会话可访问）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_FILE,
    async (_, input: WorkspaceAttachFileInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      const { realpathSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const safePath = realpathSync(resolve(input.filePath))
      const stats = statSync(safePath)
      if (!stats.isFile()) throw new Error('只能附加文件')

      return attachWorkspaceFile(input.workspaceSlug, safePath)
    }
  )

  // 移除工作区的附加文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_WORKSPACE_FILE,
    async (_, input: WorkspaceAttachFileInput): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      return detachWorkspaceFile(input.workspaceSlug, input.filePath)
    }
  )

  // 获取工作区附加目录列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_DIRECTORIES,
    async (_, workspaceSlug: string): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      return getWorkspaceAttachedDirectories(workspaceSlug)
    }
  )

  // 获取工作区附加文件列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_ATTACHED_FILES,
    async (_, workspaceSlug: string): Promise<string[]> => {
      assertLocalWorkspaceFiles()
      return getWorkspaceAttachedFiles(workspaceSlug)
    }
  )

  // ===== Worktree 仓库配置管理 =====

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.GET_WORKTREE_REPOS,
    async (_, workspaceSlug: string) => {
      return await getWorktreeRepos(workspaceSlug)
    }
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.ADD_WORKTREE_REPO,
    async (_, workspaceSlug: string, repo: import('@profer/shared').WorkspaceWorktreeRepo) => {
      return addWorktreeRepo(workspaceSlug, repo)
    },
    assertSensitiveAgentIpcSender
  )

  registerCoreDomainHandler(
    AGENT_IPC_CHANNELS.REMOVE_WORKTREE_REPO,
    async (_, workspaceSlug: string, repoPath: string) => {
      return removeWorktreeRepo(workspaceSlug, repoPath)
    },
    assertSensitiveAgentIpcSender
  )

  // ===== Agent 文件系统操作 =====

  // 获取 session 工作路径
  // 注意这是 UI 语义（`@` 引用 / 侧栏文件面板 / 预览相对路径基准），不是会话存储目录：
  // project 下返回项目根（会话数据在中央，用户不该看到），managed 下仍是会话目录。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_PATH,
    async (_, workspaceId: string, sessionId: string): Promise<string | null> => {
      const route = captureCoreNativeRoute(sessionId)
      if (route) {
        const roots = await route.client.getSessionFileRoots(route.sessionId)
        route.assertCurrent()
        return roots.project ? roots.workspaceRoot : roots.workbench
      }
      assertLocalWorkspaceFiles()
      return resolveAgentSessionUiRootPath(workspaceId, sessionId) ?? null
    }
  )

  // 获取 session 草稿区（storageDir，只读）
  // 语义与上面的 UI 根相反：project 下是中央 runtimeDir 里的 `sessions/<sid>`，managed 下等于会话目录。
  // 渲染层只用它判定「哪些文件改动是 Agent 草稿」；绝不能拿 UI 根做这个判定，
  // 否则 project 下项目内改动会被当成草稿隐藏（文件改动 chip 空白）。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_STORAGE_PATH,
    async (_, workspaceId: string, sessionId: string): Promise<string | null> => {
      const route = captureCoreNativeRoute(sessionId)
      if (route) {
        const roots = await route.client.getSessionFileRoots(route.sessionId)
        route.assertCurrent()
        return roots.workbench
      }
      assertLocalWorkspaceFiles()
      return resolveAgentSessionStoragePath(workspaceId, sessionId) ?? null
    }
  )

  // 列出目录内容（浅层，安全校验）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_DIRECTORY,
    async (_, dirPath: string, access?: FileAccessOptions | string[]): Promise<FileEntry[]> => {
      assertLocalWorkspaceFiles()
      const { existsSync, readdirSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const { expandHomeDirectory } = await import('./lib/file-preview-service')

      const options = normalizeFileAccessOptions(access)
      const safePath = resolve(expandHomeDirectory(String(dirPath ?? '')))

      // 目录可能已被删除（如删除 Agent 会话后面板仍持有旧路径），优雅返回空列表
      if (!existsSync(safePath)) {
        return []
      }
      // 列出目录内容属只读预览：授权根内直接放行，根外按只读策略（系统/凭据敏感位置仍拒绝）。
      // 预览面板的目录视图依赖它列工作区外的目录。
      if (!isPreviewPathAllowed(safePath, options)) {
        throw new Error('路径不在允许预览的范围内')
      }
      if (!statSync(safePath).isDirectory()) {
        throw new Error('路径不是目录')
      }

      const entries: FileEntry[] = []
      const items = readdirSync(safePath, { withFileTypes: true })

      for (const item of items) {
        if (HIDDEN_FS_ENTRIES.has(item.name)) continue
        const fullPath = resolve(safePath, item.name)
        const isDirectory = item.isDirectory()
        const size = isDirectory ? undefined : statSync(fullPath).size
        entries.push({
          name: item.name,
          path: fullPath,
          isDirectory,
          size,
        })
      }

      // 目录在前，文件在后；隐藏文件（.开头）排在同类末尾，各自按名称排序
      entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        const aHidden = a.name.startsWith('.')
        const bHidden = b.name.startsWith('.')
        if (aHidden !== bHidden) return aHidden ? 1 : -1
        return a.name.localeCompare(b.name)
      })

      return entries
    }
  )

  // ===== 非本机内核：Core 文件系统浏览（选择项目位置 / 侧栏文件面板） =====
  // 路径一律由所属 Core 解释和返回，桌面只负责转发，不拼接本地路径。
  const requireRemoteCoreClientForFiles = (): import('./lib/core-client').CoreClient => {
    if (getCurrentCoreTargetId() === 'local') throw new Error('本机内核请使用系统文件选择器')
    const client = getActiveCoreClient()
    if (!client) throw new Error('当前远程内核未连接')
    return client
  }

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_OVERVIEW,
    async (event): Promise<import('@profer/shared').CoreFsOverview> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().getFileSystemOverview()
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_LIST,
    async (event, dirPath: string, includeFiles?: boolean): Promise<import('@profer/shared').CoreDirectoryListing> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().listDirectories(String(dirPath ?? ''), includeFiles === true)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_PROBE,
    async (event, dirPath: string): Promise<import('@profer/shared').CoreDirectoryProbe> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().probeDirectory(String(dirPath ?? ''))
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_PLAN,
    async (event, input: { basePath: string; projectName?: string }): Promise<import('@profer/shared').CoreProjectPlan> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().planProject({
        basePath: String(input?.basePath ?? ''),
        ...(typeof input?.projectName === 'string' ? { projectName: input.projectName } : {}),
      })
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_CREATE_DIR,
    async (event, input: { path: string }): Promise<{ path: string }> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().createDirectory(String(input?.path ?? ''))
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_SESSION_FILE_ROOTS,
    async (event, sessionId: string): Promise<import('@profer/shared').CoreSessionFileRoots> => {
      assertSensitiveAgentIpcSender(event)
      const route = captureCoreNativeRoute(sessionId)
      if (!route) throw new Error('当前会话未由 Core 管理')
      const result = await route.client.getSessionFileRoots(route.sessionId)
      route.assertCurrent()
      return result
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_FS_OP,
    async (event, input: import('@profer/shared').CoreFsOpInput): Promise<unknown> => {
      assertSensitiveAgentIpcSender(event)
      return await requireRemoteCoreClientForFiles().fileOp(input)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_SESSION_FS_OP,
    async (event, input: import('@profer/shared').CoreSessionFsOpInput): Promise<unknown> => {
      assertSensitiveAgentIpcSender(event)
      const route = captureCoreNativeRoute(input?.sessionId)
      if (!route) throw new Error('当前会话未由 Core 管理')
      const result = await route.client.sessionFileOp({ ...input, sessionId: route.sessionId })
      route.assertCurrent()
      return result
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CORE_SESSION_LIST_DIRECTORY,
    async (event, input: { sessionId: string; path: string }): Promise<import('@profer/shared').CoreFsEntry[]> => {
      assertSensitiveAgentIpcSender(event)
      const route = captureCoreNativeRoute(input?.sessionId)
      if (!route) throw new Error('当前会话未由 Core 管理')
      const result = await route.client.listSessionDirectory(route.sessionId, String(input?.path ?? ''))
      route.assertCurrent()
      return result
    }
  )

  // 删除文件或目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_FILE,
    async (_, filePath: string): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { rmSync } = await import('node:fs')
      const { resolve } = await import('node:path')

      // 安全校验：路径必须在 agent-workspaces 目录（或 project 根）下
      const safePath = resolve(filePath)
      assertInsideAgentWorkspaces(safePath)
      // project：禁止删项目根 / 根的祖先 / 整个 .profer
      assertFileTreeMutationAllowed(safePath)

      try {
        // maxRetries/retryDelay 处理 Windows 下目录被占用/未清空的瞬态错误（EBUSY/ENOTEMPTY 等）
        rmSync(safePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        console.log(`[Agent 文件] 已删除: ${safePath}`)
      } catch (err) {
        throw new Error(await toFsErrorMessage(err, '删除', safePath))
      }
    }
  )

  // 移动文件或目录到系统回收站（可恢复）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_TO_TRASH,
    async (_, filePath: string): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { resolve } = await import('node:path')

      // 安全校验：路径必须在 agent-workspaces 目录（或 project 根）下
      const safePath = resolve(filePath)
      assertInsideAgentWorkspaces(safePath)
      // project：禁止把项目根 / 根的祖先 / 整个 .profer 移进回收站
      assertFileTreeMutationAllowed(safePath)

      try {
        await shell.trashItem(safePath)
        console.log(`[Agent 文件] 已移入回收站: ${safePath}`)
      } catch (err) {
        throw new Error(await toFsErrorMessage(err, '移入回收站', safePath))
      }
    }
  )

  // 递归读取目录中所有文件（用于文件夹上传）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_DIRECTORY_RECURSIVE,
    async (_, dirPath: string): Promise<Array<{ relativePath: string; data: Uint8Array }>> => {
      assertLocalWorkspaceFiles()
      const { readdirSync, statSync, readFileSync } = await import('node:fs')
      const { resolve, relative, join } = await import('node:path')

      const safePath = resolve(dirPath)
      assertInsideAgentWorkspaces(safePath)

      const results: Array<{ relativePath: string; data: Uint8Array }> = []
      const walk = (currentDir: string) => {
        const items = readdirSync(currentDir, { withFileTypes: true })
        for (const item of items) {
          const full = join(currentDir, item.name)
          if (item.isDirectory()) {
            walk(full)
          } else {
            const relPath = relative(safePath, full)
            const buffer = readFileSync(full)
            results.push({ relativePath: relPath, data: new Uint8Array(buffer) })
          }
        }
      }
      walk(safePath)
      return results
    }
  )

  // 打开原生文件夹选择对话框，递归读取所有文件内容
  ipcMain.handle(
    'agent:select-and-upload-folder',
    async (): Promise<Array<{ relativePath: string; data: Uint8Array; sourcePath: string }> | null> => {
      assertLocalWorkspaceFiles()
      const { readdirSync, readFileSync, statSync } = await import('node:fs')
      const { resolve, relative, join, basename } = await import('node:path')
      const { BrowserWindow, dialog } = await import('electron')

      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      if (!win) return null

      const result = await dialog.showOpenDialog(win, {
        properties: ['openDirectory'],
        title: '选择要上传的文件夹',
      })
      if (result.canceled || result.filePaths.length === 0) return null

      const dirPath = resolve(result.filePaths[0]!)
      const results: Array<{ relativePath: string; data: Uint8Array; sourcePath: string }> = []

      // 限制：最多 1000 个文件、单文件最大 50MB、跳过敏感文件名
      const MAX_FILES = 1000
      const MAX_FILE_SIZE = 50 * 1024 * 1024
      const SENSITIVE_NAMES = new Set([
        '.env', '.env.local', '.env.production',
        'credentials.json', 'secrets.json', 'secret.key',
        'id_rsa', 'id_ed25519', 'id_ecdsa',
      ])
      const SENSITIVE_EXTENSIONS = new Set(['.pem', '.pfx', '.p12', '.key', '.keystore', '.jks'])
      const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg'])

      let fileCount = 0
      const walk = (currentDir: string) => {
        const items = readdirSync(currentDir, { withFileTypes: true })
        for (const item of items) {
          if (fileCount >= MAX_FILES) break
          if (SKIP_DIRS.has(item.name)) continue
          const full = join(currentDir, item.name)
          if (item.isDirectory()) {
            walk(full)
          } else {
            // 跳过敏感文件
            const lowerName = item.name.toLowerCase()
            if (SENSITIVE_NAMES.has(item.name) || SENSITIVE_EXTENSIONS.has(lowerName.slice(lowerName.lastIndexOf('.')))) continue
            try {
              const st = statSync(full)
              if (st.size > MAX_FILE_SIZE) continue
              const buffer = readFileSync(full)
              fileCount++
              const relPath = relative(dirPath, full)
              results.push({ relativePath: relPath, data: new Uint8Array(buffer), sourcePath: full })
            } catch {
              // 跳过无法读取的文件
            }
          }
        }
      }
      walk(dirPath)
      return results
    }
  )

  // 用系统默认应用打开文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FILE,
    async (event, filePath: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      const safePath = await resolveAgentShellPath(filePath)
      assertLocalWorkspaceFiles()
      const errMsg = await shell.openPath(safePath)
      if (errMsg) throw new Error(`打开文件失败: ${errMsg}`)
    }
  )

  // 将剪贴板文本写入临时预览文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_CLIPBOARD_PREVIEW,
    async (_, filename: string, content: string): Promise<string> => {
      if (typeof filename !== 'string' || !filename) {
        throw new Error('filename 必须是非空字符串')
      }
      if (typeof content !== 'string') {
        throw new Error('content 必须是字符串')
      }

      const { isAbsolute, join, relative, resolve } = await import('node:path')
      const { tmpdir } = await import('node:os')
      const { existsSync, mkdirSync } = await import('node:fs')
      const { writeFile } = await import('node:fs/promises')

      const tmpDir = join(tmpdir(), 'profer-preview')
      if (!existsSync(tmpDir)) {
        mkdirSync(tmpDir, { recursive: true })
      }

      // 安全文件名：替换路径分隔符和特殊字符，防止目录穿越
      const safeFilename = filename.replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+/, '_')
      const tmpPath = resolve(tmpDir, safeFilename)

      // 确保 resolve 后的路径仍在 tmpDir 内，兼容 Windows 路径分隔符
      const relativePath = relative(tmpDir, tmpPath)
      if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
        throw new Error('文件名越界')
      }

      await writeFile(tmpPath, content, 'utf-8')
      console.log(`[IPC] clipboard 预览文件已写入: ${tmpPath}`)
      return tmpPath
    }
  )

  // 在系统文件管理器中显示文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SHOW_IN_FOLDER,
    async (event, filePath: string): Promise<void> => {
      assertSensitiveAgentIpcSender(event)
      const safePath = await resolveAgentShellPath(filePath)
      assertLocalWorkspaceFiles()
      shell.showItemInFolder(safePath)
    }
  )

  // 在系统文件管理器中显示任意路径（无工作区限制，用户主动点击触发）
  ipcMain.handle(
    IPC_CHANNELS.SHOW_ITEM_IN_FOLDER,
    async (_, filePath: string, candidateBasePaths?: string[]): Promise<boolean> => {
      assertLocalWorkspaceFiles()
      const { resolve } = await import('node:path')
      const { existsSync } = await import('node:fs')
      const { resolveTargetPath } = await import('./lib/file-preview-service')

      const resolvedPath = resolveTargetPath(filePath, candidateBasePaths?.length ? candidateBasePaths : undefined)
      if (!existsSync(resolvedPath)) {
        console.warn('[IPC] shell:show-item-in-folder 路径不存在:', resolvedPath)
        return false
      }
      shell.showItemInFolder(resolve(resolvedPath))
      return true
    }
  )

  // 解析文件路径并读取内容（供内联预览使用）
  ipcMain.handle(
    'file:resolve-and-read',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<{ resolvedPath: string; content: string } | null> => {
      assertLocalWorkspaceFiles()
      const { resolveAndReadFile, resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPreviewPathAllowed(resolved, options)) {
        console.warn('[IPC] file:resolve-and-read 拒绝系统/凭据敏感路径:', resolved ?? filePath)
        return null
      }
      const result = resolveAndReadFile(resolved)
      return result
    }
  )

  // 写入文本文件（供 Markdown 内联编辑使用）
  ipcMain.handle(
    'file:write-text',
    async (_, filePath: string, content: string, access?: FileAccessOptions | string[]): Promise<boolean> => {
      assertLocalWorkspaceFiles()
      if (typeof content !== 'string') return false
      const { writeFileSync } = await import('node:fs')
      const { resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPathAllowed(resolved, options)) {
        console.warn('[IPC] file:write-text 拒绝越界路径:', resolved ?? filePath)
        return false
      }
      writeFileSync(resolved, content, 'utf-8')
      return true
    }
  )

  // 文件路径 chip 的后台候选搜索：根目录只由主进程按会话元数据构造。
  ipcMain.handle(
    'file:search-candidate',
    async (_, input: import('@profer/shared').FileSearchCandidateRequest): Promise<import('@profer/shared').FileSearchCandidateResult> => {
      assertLocalWorkspaceFiles()
      if (!input || typeof input.sessionId !== 'string' || typeof input.requestId !== 'string' || typeof input.targetName !== 'string') {
        throw new Error('文件搜索请求无效')
      }
      const roots = getFileSearchRoots(input.sessionId)
      if (roots.length === 0) throw new Error('Agent 会话不存在或没有授权搜索目录')
      if (activeFileSearches.has(input.requestId)) {
        return { requestId: input.requestId, done: true, cancelled: true, error: '搜索请求已在进行中' }
      }
      const controller = new AbortController()
      activeFileSearches.set(input.requestId, controller)
      try {
        const result: FileCandidateSearchResult = await searchFileCandidate({
          requestId: input.requestId,
          targetName: input.targetName,
          roots,
          maxDepth: input.mode === 'deep' ? 12 : 3,
          maxResults: input.mode === 'deep' ? 50 : 1,
          alreadyFound: input.alreadyFound,
          signal: controller.signal,
        })
        return result
      } catch (error) {
        return {
          requestId: input.requestId,
          done: true,
          cancelled: controller.signal.aborted,
          error: error instanceof Error ? error.message : '文件搜索失败',
        }
      } finally {
        activeFileSearches.delete(input.requestId)
      }
    },
  )

  ipcMain.handle(
    'file:cancel-search',
    async (_, requestId: string): Promise<boolean> => {
      assertLocalWorkspaceFiles()
      const controller = activeFileSearches.get(requestId)
      if (!controller) return false
      controller.abort()
      return true
    },
  )

  // 仅解析文件路径（供 PDF/图片等用 profer-file:// 加载）
  ipcMain.handle(
    'file:resolve-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<ResolvedFileUrl | null> => {
      assertLocalWorkspaceFiles()
      const { resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      // 预检模式（preflight=true）下跳过全局递归搜索，只做快速查找，避免批量预检阻塞主进程
      const result = resolveFilePath(filePath, getAllowedCandidateBasePaths(options), { skipGlobalSearch: options?.preflight })
      if (result && !isPreviewPathAllowed(result, options)) {
        console.warn('[IPC] file:resolve-path 拒绝系统/凭据敏感路径:', result)
        return null
      }
      return result ? { url: registerProferFilePath(result), resolvedPath: result } : null
    }
  )

  // 预览图导出：只接受主进程签发的 profer-file URL，不接收任意路径。
  // 复制走主进程 `clipboard.writeImage`——渲染层 navigator.clipboard.write 在 macOS
  // 会受窗口焦点/剪贴板权限影响而静默失败，而且附件安全根之外的图也不在
  // chat:copy-image / chat:save-image-as 的可读范围内。
  ipcMain.handle(
    'file:copy-preview-image',
    async (_, url: string): Promise<boolean> => {
      const { resolveRegisteredProferFileUrlPath } = await import('./lib/local-file-protocol')
      const filePath = resolveRegisteredProferFileUrlPath(String(url ?? ''))
      if (!filePath) throw new Error('图片地址已失效，请重新打开会话后再试')
      const [{ readFileSync }, { clipboard, nativeImage }] = await Promise.all([
        import('node:fs'),
        import('electron'),
      ])
      const image = nativeImage.createFromBuffer(readFileSync(filePath))
      if (image.isEmpty()) return false
      clipboard.writeImage(image)
      return true
    }
  )

  ipcMain.handle(
    'file:save-preview-image-as',
    async (event, url: string, defaultFilename: string): Promise<boolean> => {
      const { resolveRegisteredProferFileUrlPath } = await import('./lib/local-file-protocol')
      const filePath = resolveRegisteredProferFileUrlPath(String(url ?? ''))
      if (!filePath) throw new Error('图片地址已失效，请重新打开会话后再试')
      const [{ readFileSync, writeFileSync }, { extname, basename }, { dialog, BrowserWindow }] = await Promise.all([
        import('node:fs'),
        import('node:path'),
        import('electron'),
      ])
      const filename = String(defaultFilename ?? '').replace(/.*[/\\]/, '') || basename(filePath) || 'image.png'
      const ext = (extname(filename) || extname(filePath)).replace('.', '').toLowerCase()
      const filterMap: Record<string, string> = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP', bmp: 'BMP' }
      const options: Electron.SaveDialogOptions = {
        defaultPath: filename,
        filters: [
          { name: `${filterMap[ext] ?? 'Image'} 图片`, extensions: [ext || 'png'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      }
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return false
      writeFileSync(result.filePath, readFileSync(filePath))
      return true
    }
  )

  // 判断一个路径是文件、目录、不存在，还是存在但不可预览。
  // 预览面板用它区分「目录链接」与「真不存在」，也给拒绝场景一个准确提示。
  ipcMain.handle(
    'file:describe-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<{ kind: 'file' | 'directory' | 'missing' | 'denied' }> => {
      assertLocalWorkspaceFiles()
      const { existsSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const { expandHomeDirectory } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const safePath = resolve(expandHomeDirectory(String(filePath ?? '')))
      if (!filePath || !existsSync(safePath)) return { kind: 'missing' }
      if (!isPreviewPathAllowed(safePath, options)) {
        console.warn('[IPC] file:describe-path 拒绝系统/凭据敏感路径:', safePath)
        return { kind: 'denied' }
      }
      try {
        return { kind: statSync(safePath).isDirectory() ? 'directory' : 'file' }
      } catch {
        return { kind: 'missing' }
      }
    }
  )

  // 为 HTML 预览注册所在目录，使相对 CSS、脚本和图片资源保持可加载。
  // 返回的仍是 token-gated profer-file URL，不向渲染进程泄露本机绝对路径。
  ipcMain.handle(
    'file:resolve-html-preview-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<ResolvedFileUrl | null> => {
      assertLocalWorkspaceFiles()
      const { resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const result = resolveFilePath(filePath, getAllowedCandidateBasePaths(options))
      if (!result || !isPreviewPathAllowed(result, options)) {
        console.warn('[IPC] file:resolve-html-preview-path 拒绝系统/凭据敏感路径:', result ?? filePath)
        return null
      }
      try {
        const directoryUrl = registerProferDirectoryPath(dirname(result))
        return { url: `${directoryUrl}/${encodeURIComponent(basename(result))}` }
      } catch (err) {
        console.warn('[IPC] file:resolve-html-preview-path 无法注册预览目录，跳过:', result, err instanceof Error ? err.message : err)
        return null
      }
    }
  )

  // 为内联 PDF 预览生成临时 HTML 文件，返回文件路径
  ipcMain.handle(
    'file:prepare-pdf-preview',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<{ tmpHtmlUrl: string } | null> => {
      assertLocalWorkspaceFiles()
      const { preparePdfPreview, resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPreviewPathAllowed(resolved, options)) {
        console.warn('[IPC] file:prepare-pdf-preview 拒绝系统/凭据敏感路径:', resolved ?? filePath)
        return null
      }
      const result = await preparePdfPreview(resolved)
      return result ? { tmpHtmlUrl: result.tmpHtmlUrl } : null
    }
  )

  // DOCX 转 HTML（内联预览使用 mammoth）
  ipcMain.handle(
    'file:docx-to-html',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<{ resolvedPath: string; html: string } | null> => {
      assertLocalWorkspaceFiles()
      const { convertDocxToHtml, resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPreviewPathAllowed(resolved, options)) {
        console.warn('[IPC] file:docx-to-html 拒绝系统/凭据敏感路径:', resolved ?? filePath)
        return null
      }
      const result = await convertDocxToHtml(resolved)
      return result
    }
  )

  // XLSX/PPTX 转 HTML（内联预览使用 OOXML 解析）
  ipcMain.handle(
    'file:office-to-html',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<import('@profer/shared').OfficePreviewResult | null> => {
      assertLocalWorkspaceFiles()
      const { convertOfficeToHtml, resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPreviewPathAllowed(resolved, options)) {
        console.warn('[IPC] file:office-to-html 拒绝系统/凭据敏感路径:', resolved ?? filePath)
        return null
      }
      return convertOfficeToHtml(resolved)
    }
  )

  // 注册文件路径到 profer-file:// 协议（只读预览）
  // 授权根内直接放行；根外按只读预览策略校验（系统/凭据敏感位置仍拒绝）。
  ipcMain.handle(
    'file:register-preview-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<string | null> => {
      assertLocalWorkspaceFiles()
      const { statSync } = await import('node:fs')
      const { registerProferFilePath } = await import('./lib/local-file-protocol')
      const { expandHomeDirectory } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      try {
        // Agent 输出常用 `~/...` 写法；statSync / 协议注册都需要真实路径
        const targetPath = expandHomeDirectory(filePath)
        if (!statSync(targetPath).isFile()) return null
        if (!isPreviewPathAllowed(targetPath, options)) {
          console.warn('[IPC] file:register-preview-path 拒绝系统/凭据敏感路径:', targetPath)
          return null
        }
        return registerProferFilePath(targetPath)
      } catch { return null }
    }
  )

  // 读取文件为 base64（带路径校验，供内联图片预览等使用）
  ipcMain.handle(
    'file:read-binary-base64',
    async (_, filePath: string, access?: FileAccessOptions | string[], maxSize?: number): Promise<string | null> => {
      assertLocalWorkspaceFiles()
      const { readFileSync, statSync } = await import('node:fs')
      const { resolveFilePath } = await import('./lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const resolved = resolveFilePath(filePath, getAllowedCandidateBasePaths(options))
      if (!resolved || !isPreviewPathAllowed(resolved, options)) return null
      const st = statSync(resolved)
      if (maxSize && st.size > maxSize) return null
      return readFileSync(resolved).toString('base64')
    }
  )

  // 重命名文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RENAME_FILE,
    async (_, filePath: string, newName: string): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { renameSync } = await import('node:fs')
      const { resolve, dirname, join, sep } = await import('node:path')

      if (newName.includes('/') || newName.includes('\\') || newName.includes('..') || newName.includes(sep)) {
        throw new Error('文件名不能包含路径分隔符或 ".."')
      }

      const safePath = resolve(filePath)
      assertInsideAgentWorkspaces(safePath)
      // project：禁止把项目根 / 根的祖先 / 整个 .profer 改名
      assertFileTreeMutationAllowed(safePath)

      const newPath = join(dirname(safePath), newName)
      try {
        renameSync(safePath, newPath)
        console.log(`[Agent 文件] 已重命名: ${safePath} → ${newPath}`)
      } catch (err) {
        throw new Error(await toFsErrorMessage(err, '重命名', safePath))
      }
    }
  )

  // 移动文件/目录到目标目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_FILE,
    async (_, filePath: string, targetDir: string): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { renameSync } = await import('node:fs')
      const { resolve, basename, join } = await import('node:path')

      const safePath = resolve(filePath)
      const safeTarget = resolve(targetDir)
      assertInsideAgentWorkspaces(safePath)
      assertInsideAgentWorkspaces(safeTarget)
      // project：禁止把项目根 / 根的祖先 / 整个 .profer 当普通条目移走
      assertFileTreeMutationAllowed(safePath)

      const newPath = join(safeTarget, basename(safePath))
      renameSync(safePath, newPath)
      console.log(`[Agent 文件] 已移动: ${safePath} → ${newPath}`)
    }
  )

  // 列出附加目录内容
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_ATTACHED_DIRECTORY,
    async (_, dirPath: string, access?: FileAccessOptions | string[]): Promise<FileEntry[]> => {
      assertLocalWorkspaceFiles()
      const { readdirSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')

      const safePath = resolve(dirPath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      const entries: FileEntry[] = []
      const items = readdirSync(safePath, { withFileTypes: true })

      for (const item of items) {
        if (HIDDEN_FS_ENTRIES.has(item.name)) continue
        const fullPath = resolve(safePath, item.name)
        const isDirectory = item.isDirectory()
        const size = isDirectory ? undefined : statSync(fullPath).size
        entries.push({
          name: item.name,
          path: fullPath,
          isDirectory,
          size,
        })
      }

      // 目录在前，文件在后；隐藏文件（.开头）排在同类末尾
      entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        const aHidden = a.name.startsWith('.')
        const bHidden = b.name.startsWith('.')
        if (aHidden !== bHidden) return aHidden ? 1 : -1
        return a.name.localeCompare(b.name)
      })

      return entries
    }
  )

  // 读取附加目录文件内容为 base64（限制在已附加目录范围内，用于侧面板添加到聊天）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_ATTACHED_FILE,
    async (_, filePath: string, sessionId?: string, workspaceSlug?: string): Promise<string> => {
      assertLocalWorkspaceFiles()
      if (!filePath || typeof filePath !== 'string') {
        throw new Error('无效的文件路径')
      }

      const { resolve, sep } = await import('node:path')
      const { readFile, stat, realpath } = await import('node:fs/promises')

      // 使用 realpath 解析符号链接，防止 symlink 绕过路径检查
      const safePath = await realpath(resolve(filePath)).catch(() => {
        throw new Error(`文件不存在: ${filePath}`)
      })

      // 收集所有允许的路径：会话/工作区附加目录、附加文件 + 工作区文件目录
      const allowedDirs: string[] = []
      const allowedFiles: string[] = []

      if (sessionId) {
        const meta = getAgentSessionMeta(sessionId)
        if (meta?.attachedDirectories) {
          allowedDirs.push(...meta.attachedDirectories)
        }
        if (meta?.attachedFiles) {
          allowedFiles.push(...meta.attachedFiles)
        }
      }
      if (workspaceSlug) {
        allowedDirs.push(...getWorkspaceAttachedDirectories(workspaceSlug))
        allowedFiles.push(...getWorkspaceAttachedFiles(workspaceSlug))
        allowedDirs.push(getWorkspaceFilesDir(workspaceSlug))
      }

      // 还允许访问 agent-workspaces 根目录下的文件（session 文件等）
      allowedDirs.push(getAgentWorkspacesDir())

      const resolvedAllowedDirs = await Promise.all(
        allowedDirs.map((dir) => realpath(resolve(dir)).catch(() => resolve(dir)))
      )
      const resolvedAllowedFiles = await Promise.all(
        allowedFiles.map((file) => realpath(resolve(file)).catch(() => resolve(file)))
      )
      const isAllowed = resolvedAllowedDirs.some((dir) => safePath.startsWith(dir + sep) || safePath === dir)
        || resolvedAllowedFiles.some((file) => safePath === file)
      if (!isAllowed) {
        throw new Error('访问路径不在允许范围内')
      }

      const MAX_FILE_SIZE = 20 * 1024 * 1024 // 20 MB
      const fileStat = await stat(safePath).catch(() => null)
      if (!fileStat) {
        throw new Error(`文件不存在: ${filePath}`)
      }
      if (fileStat.size > MAX_FILE_SIZE) {
        throw new Error(`文件过大（${Math.round(fileStat.size / 1024 / 1024)}MB），最大支持 20MB`)
      }

      const buffer = await readFile(safePath)
      return buffer.toString('base64')
    }
  )

  // 在文件管理器中显示附加目录文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SHOW_ATTACHED_IN_FOLDER,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { resolve } = await import('node:path')
      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPreviewPathAllowed(safePath, options)) {
        console.warn('[IPC] show-attached-in-folder 拒绝系统/凭据敏感路径:', safePath)
        return
      }
      shell.showItemInFolder(safePath)
    }
  )

  // 重命名附加目录文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RENAME_ATTACHED_FILE,
    async (_, filePath: string, newName: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { renameSync } = await import('node:fs')
      const { resolve, dirname, join, sep } = await import('node:path')

      if (newName.includes('/') || newName.includes('\\') || newName.includes('..') || newName.includes(sep)) {
        throw new Error('文件名不能包含路径分隔符或 ".."')
      }
      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      // project：附加目录也可能是项目根，删除/改名/移动同样受窄守卫约束
      assertFileTreeMutationAllowed(safePath)
      const newPath = join(dirname(safePath), newName)
      renameSync(safePath, newPath)
      console.log(`[附加目录] 已重命名: ${safePath} → ${newPath}`)
    }
  )

  // 移动附加目录文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_ATTACHED_FILE,
    async (_, filePath: string, targetDir: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { renameSync } = await import('node:fs')
      const { resolve, basename, join } = await import('node:path')

      const safePath = resolve(filePath)
      const safeTarget = resolve(targetDir)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options) || !isPathAllowed(safeTarget, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      // project：附加目录也可能是项目根，删除/改名/移动同样受窄守卫约束
      assertFileTreeMutationAllowed(safePath)
      const newPath = join(safeTarget, basename(safePath))
      renameSync(safePath, newPath)
      console.log(`[附加目录] 已移动: ${safePath} → ${newPath}`)
    }
  )

  // 删除附加目录文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_ATTACHED_FILE,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { rmSync } = await import('node:fs')
      const { resolve } = await import('node:path')

      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      // project：即使项目根被当成附加目录，也不允许整体删除
      assertFileTreeMutationAllowed(safePath)
      try {
        rmSync(safePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        console.log(`[附加目录] 已删除: ${safePath}`)
      } catch (err) {
        throw new Error(await toFsErrorMessage(err, '删除', safePath))
      }
    }
  )

  // 将附加目录文件/目录移入系统回收站
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_ATTACHED_TO_TRASH,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<void> => {
      assertLocalWorkspaceFiles()
      const { resolve } = await import('node:path')
      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      // project：即使项目根被当成附加目录，也不允许整体移进回收站
      assertFileTreeMutationAllowed(safePath)
      try {
        await shell.trashItem(safePath)
        console.log(`[附加目录] 已移入回收站: ${safePath}`)
      } catch (err) {
        throw new Error(await toFsErrorMessage(err, '移入回收站', safePath))
      }
    }
  )

  // 检查路径类型（文件 or 目录），用于拖拽检测
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CHECK_PATHS_TYPE,
    async (_, paths: string[]): Promise<{ directories: string[]; files: string[] }> => {
      assertLocalWorkspaceFiles()
      const { statSync } = await import('node:fs')
      const directories: string[] = []
      const files: string[] = []
      for (const p of paths) {
        try {
          const stat = statSync(p)
          if (stat.isDirectory()) {
            directories.push(p)
          } else {
            files.push(p)
          }
        } catch {
          // 无法访问的路径忽略
        }
      }
      return { directories, files }
    }
  )

  // 搜索工作区文件（用于 @ 引用，递归扫描，支持附加目录）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_WORKSPACE_FILES,
    async (_, rootPath: string, query: string, limit = 20, additionalPaths?: string[], sessionPaths?: string[]): Promise<FileSearchResult> => {
      assertLocalWorkspaceFiles()
      const { statSync } = await import('node:fs')
      const { resolve, basename } = await import('node:path')

      const safeRoot = resolve(rootPath)
      // project 工作区（rootPath 就是项目根）要剪掉 `.profer` 下的 Profer 内部条目，
      // 与远端 `searchRemoteWorkspaceFiles` 共用同一谓词；managed / 无合法 rootPath 的
      // 降级条目返回 undefined，扫描结果逐字不变。
      const projectInternalDir = isProjectWorkspaceRootPath(safeRoot)
        ? resolveProjectInternalEntryDir(safeRoot)
        : undefined
      const ignoreDirs = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv', 'build', '.cache'])
      const ignoreFiles = new Set(['.DS_Store', '.Spotlight-V100', '.Trashes', 'Thumbs.db', 'desktop.ini'])
      const BROWSE_LIMIT_PER_GROUP = 2000
      const BROWSE_TOTAL_CAP = 3000

      // 按来源分组收集文件
      type Entry = { name: string; path: string; type: 'file' | 'dir'; source: 'session' | 'workspace' }
      const rootEntries: Entry[] = []
      const workspaceEntries: Entry[] = []

      /** 目录递归扫描走共享实现（与远端 `@` 搜索同一份 ignore/深度/`.profer` 剪枝）。 */
      function scan(
        dir: string,
        depth: number,
        baseRoot: string,
        target: Entry[],
        useAbsPath: boolean,
        source: 'session' | 'workspace',
      ): void {
        if (depth > 10) return
        target.push(...scanWorkspaceRoot(dir, {
          baseRoot,
          useAbsolutePath: useAbsPath,
          source,
          projectInternalDir: dir === safeRoot ? projectInternalDir : undefined,
        }))
      }

      function addAttachedPath(pathValue: string, target: Entry[], source: 'session' | 'workspace'): void {
        try {
          const attachedPath = resolve(pathValue)
          const name = basename(attachedPath)
          if (ignoreFiles.has(name)) return

          const stats = statSync(attachedPath)
          if (stats.isFile()) {
            target.push({
              name,
              path: attachedPath,
              type: 'file',
              source,
            })
            return
          }

          if (!stats.isDirectory()) return
          if (ignoreDirs.has(name)) return

          target.push({
            name: name === 'workspace-files' ? '工作文件' : name,
            path: attachedPath,
            type: 'dir',
            source,
          })
          scan(attachedPath, 0, attachedPath, target, true, source)
        } catch {
          // 忽略不存在或无权限的附加路径
        }
      }

      // session 目录：相对路径
      scan(safeRoot, 0, safeRoot, rootEntries, false, 'session')

      // 会话级附加路径：绝对路径，标记为 session（归入会话文件分组）
      if (sessionPaths && sessionPaths.length > 0) {
        for (const sp of sessionPaths) {
          addAttachedPath(sp, rootEntries, 'session')
        }
      }

      // 工作区文件 + 工作区级附加路径：绝对路径，标记为 workspace
      if (additionalPaths && additionalPaths.length > 0) {
        for (const addPath of additionalPaths) {
          addAttachedPath(addPath, workspaceEntries, 'workspace')
        }
      }

      // 组内排序：目录优先，前缀匹配优先，路径短优先
      function sortGroup(entries: Entry[], q: string): void {
        entries.sort((a, b) => {
          const aStartsWith = a.name.toLowerCase().startsWith(q) ? 0 : 1
          const bStartsWith = b.name.toLowerCase().startsWith(q) ? 0 : 1
          if (aStartsWith !== bStartsWith) return aStartsWith - bStartsWith
          if (a.type === 'dir' && b.type !== 'dir') return -1
          if (a.type !== 'dir' && b.type === 'dir') return 1
          return a.path.length - b.path.length
        })
      }

      function matchEntries(entries: Entry[], q: string): Entry[] {
        return entries.filter((entry) => {
          const nameLower = entry.name.toLowerCase()
          const pathLower = entry.path.toLowerCase()
          if (nameLower.startsWith(q)) return true
          if (nameLower.includes(q) || pathLower.includes(q)) return true
          let qi = 0
          for (let i = 0; i < nameLower.length && qi < q.length; i++) {
            if (nameLower[i] === q[qi]) qi++
          }
          return qi === q.length
        })
      }

      // 目录优先排序：确保截断前所有目录（特别是顶层目录）排在前面
      function sortDirsFirst(entries: Entry[]): void {
        entries.sort((a, b) => {
          if (a.type === 'dir' && b.type !== 'dir') return -1
          if (a.type !== 'dir' && b.type === 'dir') return 1
          return a.path.length - b.path.length || a.name.localeCompare(b.name)
        })
      }

      const q = query.toLowerCase()

      if (!q) {
        // 空 query：目录优先排序后再截断，保证文件夹结构完整可见
        sortDirsFirst(rootEntries)
        sortDirsFirst(workspaceEntries)
        const maxPerGroup = Math.max(limit, BROWSE_LIMIT_PER_GROUP)
        const sessionSlice = rootEntries.slice(0, maxPerGroup)
        const workspaceSlice = workspaceEntries.slice(0, maxPerGroup)
        const combined = [...sessionSlice, ...workspaceSlice]
        const capped = combined.length > BROWSE_TOTAL_CAP ? combined.slice(0, BROWSE_TOTAL_CAP) : combined
        return {
          entries: capped,
          total: rootEntries.length + workspaceEntries.length,
          sessionEntries: sessionSlice,
          workspaceEntries: workspaceSlice,
        }
      }

      const sessionMatched = matchEntries(rootEntries, q)
      const workspaceMatched = matchEntries(workspaceEntries, q)
      sortGroup(sessionMatched, q)
      sortGroup(workspaceMatched, q)

      const totalMatched = sessionMatched.length + workspaceMatched.length
      let sessionSlice: Entry[]
      let workspaceSlice: Entry[]
      if (totalMatched <= limit) {
        sessionSlice = sessionMatched
        workspaceSlice = workspaceMatched
      } else {
        const sessionQuota = Math.max(
          sessionMatched.length > 0 ? 1 : 0,
          Math.round(limit * sessionMatched.length / totalMatched),
        )
        const workspaceQuota = Math.max(
          workspaceMatched.length > 0 ? 1 : 0,
          limit - sessionQuota,
        )
        sessionSlice = sessionMatched.slice(0, sessionQuota)
        workspaceSlice = workspaceMatched.slice(0, workspaceQuota)
      }

      return {
        entries: [...sessionSlice, ...workspaceSlice],
        total: sessionMatched.length + workspaceMatched.length,
        sessionEntries: sessionSlice,
        workspaceEntries: workspaceSlice,
      }
    }
  )

  // ===== 系统提示词管理 =====
  registerSystemPromptIpc()

  // ===== GitHub Release =====
  registerGitHubReleaseIpc()

  // ===== Lark CLI cloud capability ===== =====
  registerLarkIpc()

  // ===== 飞书集成 =====
  registerFeishuIpc()

  // ===== 钉钉集成 =====
  registerDingTalkIpc()

  // ===== 微信集成 =====
  registerWeChatIpc()

  // 同步协作委派子会话到 agent-sessions.json（桥接平台层 → 侧栏）
  ipcMain.handle(
    'agent:sync-delegation-session',
    async (
      _event,
      params: {
        childSessionId: string
        parentSessionId: string
        sourceDelegationId: string
        title: string
        channelId?: string
        modelId?: string
        workspaceId?: string
        delegationRole?: string
        delegationGoal?: string
        permissionMode?: import('@profer/shared').ProferPermissionMode
      }
    ): Promise<AgentSessionMeta> => {
      return createDelegatedChildSessionMeta(params)
    }
  )

  console.log('[IPC] IPC 处理器注册完成')

  // 注册更新 IPC 处理器
  registerUpdaterIpc()

  // ===== 存储管理 =====
  registerStorageIpc()

  // ===== 工作区热力图 =====
  registerHeatmapMigrationIpc()

  // ===== 快速任务窗口 =====
  registerQuickTaskIpc()

  // ===== 语音输入 =====
  registerVoiceDictationIpc()

  // ===== 数据迁移 =====
  registerMigrationIpc()

  // ===== 窗口控制（Windows 自定义标题栏按钮）=====
  registerWindowIpc()

  // ===== 任务 / 日程（Planning）=====
  registerPlanningIpc()

  // ===== 定时任务（Automation）=====
  registerAutomationIpc()

  // ===== 手写笔墨迹识别（macOS Vision）=====
  registerPenOcrIpc()

  // ===== 身份认证 =====
  // 账号 IPC 由发行版自己注册：商业版是真实登录/注册，开源版是同名空实现。
  editionProviders.registerIpc()

  // ===== 通用个人资料库相关 =====
  // ===== 桌面通知（主进程弹出原生 Notification，点击可靠） =====
  registerDesktopNotificationIpc()
}
