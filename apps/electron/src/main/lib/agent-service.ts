import { getAgentRuntimePlanMode } from './agent-runtime-plan-mode'
import { resolveEffectivePermissionMode } from '@profer/shared'
import { resolveSessionDelegationPermissionCap, resolveSessionPermissionOptions } from './agent-session-permission-policy'
import { isIndependentLocalCore, isLocalCoreEnabled } from './core-local-mode'
/**
 * Agent 服务层（IPC 薄层）
 *
 * 职责：
 * - 创建 AgentOrchestrator / EventBus / Adapter 实例
 * - 注册 EventBus IPC 转发中间件（webContents.send）
 * - 导出 IPC handler 调用的薄包装函数
 * - 文件操作（saveFilesToAgentSession）
 *
 * 所有业务逻辑已委托给 AgentOrchestrator。
 */

import { join, dirname, basename, sep } from 'node:path'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { BrowserWindow } from 'electron'
import type { WebContents } from 'electron'
import { isMainAppWindowSender, isSecondaryWindowSessionOwner, isWindowTabHandoffPending, setLocalHandoffRestore } from './main-app-windows'
import { AGENT_IPC_CHANNELS, MAX_ATTACHMENT_SIZE, resolveRunInitiator, AgentSessionRuntimeMismatchError } from '@profer/shared'
import type {
  AgentContextUsageSnapshot,
  AgentSendInput,
  AgentMessage,
  AgentGenerateTitleInput,
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentStreamEvent,
  AgentStreamPayload,
  AgentQueueMessageInput,
  AgentRunInitiator,
  ProferPermissionMode,
  AgentExternalRunSource,
  AgentRuntimeRestoreSnapshot,
  AgentStreamCompletePayload,
  BackgroundCommandSnapshot,
} from '@profer/shared'
import { createEffectiveAgentPresetPolicy, assertPiExecution, classifyAgentHistory, AgentExecutionRejectedError, normalizeAgentRuntime, projectWorkPolicy, type WorkPolicySummary } from '@profer/shared'
import type { AgentRuntime, AgentRuntimeCallbacks, AgentRuntimeQuery, AgentRunOutcome, AgentRuntimePreparedContext } from '@profer/agent-runtime'
import { AgentRuntimeCoordinator, createAgentRunOwnershipRegistry, createAgentRunRejectionError, createAgentRuntimeProviderAdapter, peekAgentRunClaimFailure } from '@profer/agent-runtime'
import { fileWriteChips } from './agent-file-write-chips'
import { createDesktopRunLedger } from './agent-run-ledger-host'
import { stripCompletionMessagesForIpc } from './agent-stream-complete-ipc'
import { getConfigDir } from './config-paths'
import { normalizeHeadlessSendInput } from './agent-input-origin'
import { queueRuntimeUserMessage } from './agent-runtime-queue'
import { buildReferencedSessionsPrompt } from './agent-prompt-utils'
import { appendAgentBehaviorUserSteer, resolveAgentBehaviorRole } from './agent-behavior-recipe'
import type { AgentRunClaimFailure } from '@profer/agent-runtime'
import { PiAgentAdapter } from './adapters/pi-agent-adapter'
import { buildBackgroundCommandResultPrompt } from './adapters/pi-agent-adapter'
import { piBackgroundTaskManager } from './pi-background-task-manager'
import { RuntimeRoutingAgentAdapter } from './adapters/runtime-routing-agent-adapter'
import { AgentEventBus } from './agent-event-bus'
import { fanoutSessionEvent } from './agent-event-fanout'
import { AgentCatalogInvalidationPublisher } from './agent-catalog-invalidation'
import { AgentOrchestrator, AgentSessionWorkspaceMissingError, requireAgentRunWorkspace, serializeErrorDetail } from './agent-orchestrator'
import { AgentRunAlreadyActiveError } from './agent-orchestrator-p0-guards'
import { createAgentRunOutcomeReporter } from './agent-run-outcome'
import { forwardHeadlessAgentCompletion, setHeadlessAgentRunner, setAgentStopper, type HeadlessAgentCompletionOptions, type HeadlessAgentRunCallbacks } from './agent-headless-runner-registry'
import { createAgentStopRouter } from './agent-stop-router'
import { stopDelegationsForParent } from './agent-collaboration-tools'
import { getAgentSessionWorkspacePath, getWorkspaceFilesDir, getSdkConfigDir } from './config-paths'
import {
  configureSessionPersistenceStatusPublisher,
  getAgentSessionMeta,
  getAgentSessionMessages,
  appendSDKMessages,
  createBackgroundTaskNoticeMessage,
  setAgentSessionActiveChecker,
  updateAgentSessionMeta,
  resolveAgentSessionCwd,
} from './agent-session-manager'
import { backupAgentAttachment } from './agent-attachment-backup'
import {
  configureAgentSessionProjectionPublisher,
  hasAgentSessionProjectionPublisher,
  publishAgentSessionProjection,
  setAgentSessionUnread,
} from './agent-session-ui-projection-publisher'
import { shouldClearSessionUnreadOnRunStart, shouldMarkSessionUnreadOnCompletion } from './agent-unread-policy'
import { getAgentUnreadPolicyMode } from './agent-unread-mode'
import { AgentRuntimeContextStore } from './agent-runtime-context'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { listCoreTargets, localAgentWindows, agentStreamOwner } from './core-target-service'
import { createStreamBindingLog } from './stream-binding-log'
import { sessionWebContents, invalidateAgentActivity } from './agent-window-delivery'
import { createContextUsageRecorder } from './agent-context-usage-recorder'
import { deleteAgentContextUsageSnapshot, readAgentContextUsageSnapshot, saveAgentContextUsageSnapshot } from './agent-context-usage-store'
import { createExecutionService } from './execution-service'
import { buildPiBuiltinTools } from './adapters/pi-builtin-tools'
import { createElectronAgentHost, getActiveRuntimeRunId } from './agent-runtime-host'
import { runRuntimeHeadlessEntry, type RuntimeEntryRunContext, type RuntimeEntryTitleNaming } from './agent-runtime-entry'
import { resolveDesktopRunChain } from './agent-runtime-desktop-switch'
import { getLocalCoreClient, shouldUseLocalCorePi, isLocalCoreSessionActive, registerLocalCoreSession, prepareLocalCoreMessage, prepareIndependentCoreMessage, sendLocalCoreMessage, stopLocalCoreSession } from './core-local-bridge'
import { startCoreSessionMirror } from './core-session-mirror'
import { captureCoreNativeRoute } from './core-native-routing'
import { getChannelById } from './channel-manager'
import { runDesktopRuntimeAgent } from './agent-runtime-desktop-entry'
import { agentRuntimePolicyRuns, type AgentRuntimePolicyResolutionInput } from './agent-runtime-policy-snapshot'
import { ensurePresetSystemReady, getAgentPresetByReference, resolveSessionPresetReference } from './agent-preset-manager'
import { DEFAULT_MODEL_ID, DEFAULT_SESSION_TITLE } from './agent-prompt-utils'
import { evaluatePptCapability } from './ppt-capability-gate'
import { sdkPermissionModeForProferMode } from './agent-retry-utils'
import { createElectronPiImageTranscoder } from './agent-image-compression'
import { createElectronPiToolResultPersist } from './agent-tool-result-store'
import { buildPiRuntimeCredentialOptions } from './agent-runtime-credentials'

// ===== 实例创建 =====

const eventBus = new AgentEventBus()
const writtenBackgroundNotices = new Set<string>()

function writeDetachedBackgroundNotice(sessionId: string, content: string, proferFileChanges?: Array<{ path: string; source: string }>, taskId?: string): void {
  if (!getAgentSessionMeta(sessionId)) return
  if (taskId) {
    const key = `${sessionId}:${taskId}`
    if (writtenBackgroundNotices.has(key)) return
    writtenBackgroundNotices.add(key)
    if (writtenBackgroundNotices.size > 2048) writtenBackgroundNotices.delete(writtenBackgroundNotices.values().next().value!)
  }
  const sdkMessage = createBackgroundTaskNoticeMessage(content, proferFileChanges)
  // 后台命令通知必须按 SDK 系统消息落盘：旧格式 role='status' 读回会被 convertLegacyMessage
  // 当成 assistant error，正常输出整段显示成红字。
  appendSDKMessages(sessionId, [sdkMessage])
  setAgentSessionUnread(sessionId, true)
  eventBus.emit(sessionId, { kind: 'sdk_message', message: sdkMessage })
}

/** 订阅任意会话的运行结束（含桌面与 headless 入口），回传本轮发起者。返回取消函数。 */
export function onAgentRunComplete(listener: (sessionId: string, initiator: AgentRunInitiator | undefined) => void): () => void {
  return eventBus.on((sessionId, payload) => {
    if (payload.kind === 'run_complete') listener(sessionId, payload.completion.initiator)
  })
}
configureAgentSessionProjectionPublisher(eventBus)
configureSessionPersistenceStatusPublisher((sessionId, status, error) => {
  eventBus.emit(sessionId, {
    kind: 'profer_event',
    event: { type: 'session_persistence', status, ...(error ? { message: error } : {}) },
  })
})
// 目录失效发布器单例：ipc.ts / remote-service.ts / workspace-watcher.ts 共享同一 revision 序列，
// 保证 Pocket 按 (catalog, workspaceSlug) 去重时看到的 revision 单调可信。
export const agentCatalogInvalidationPublisher = new AgentCatalogInvalidationPublisher(eventBus)
const executionService = createExecutionService()
/**
 * Pi 内置工具装配的原始构建器。
 *
 * 不在这里自己包端口：宿主（`createElectronAgentHost`）会用**同一份**产品能力把授权根、
 * 可视化回调与正式文件预览回调投影进装配 context（B8-Pi），避免在 service 里重算一套授权根。
 */
const toolAssemblyBuild = async (sdk: unknown, context: unknown) => {
  const result = await buildPiBuiltinTools(sdk as Parameters<typeof buildPiBuiltinTools>[0], context as Parameters<typeof buildPiBuiltinTools>[1])
  return { tools: result.tools, collaborationAvailable: result.collaborationAvailable }
}
/** Runtime ports 的 Electron 组合根；旧 orchestrator 通过显式 ports 逐步脱离宿主 service。 */
export const agentRuntimeHost = createElectronAgentHost({ eventBus, execution: executionService, toolAssemblyBuild })
const piAdapter = new PiAgentAdapter({
  commands: agentRuntimeHost.ports.commands,
  backgroundTasks: agentRuntimeHost.ports.backgroundTasks,
  backgroundWaitMs: 3 * 60 * 1000,
  beforeBackgroundWake: (sessionId) => runOwnership.resumeParked(sessionId),
  onDetachedResult: (sessionId, snapshot, output) => writeDetachedBackgroundNotice(sessionId, `${snapshot.command}\n退出码: ${snapshot.exitCode ?? 'unknown'}\n${output}`),
  processRegistration: agentRuntimeHost.ports.processRegistration,
  imageTranscoder: createElectronPiImageTranscoder(),
  toolResultPersist: createElectronPiToolResultPersist(),
})
// 两个编排入口共用宿主权限，Pi 命令执行使用组合根注入的端口。
const adapter = new RuntimeRoutingAgentAdapter({ pi: piAdapter })
/**
 * 新旧两条执行链共用的唯一执行权登记表（跨引擎互斥的唯一事实源）。
 *
 * 互斥由 `claim` 保证，而不是由「查两个 map 再各写自己」保证：
 * 桌面 `runAgent` 与 runtime 入口在同一张表上原子取得同一 session 的执行权，
 * 两个引擎内部的 map（coordinator 的控制表、编排器的运行令牌视图）只承担各自的
 * stop/wait 路由与诊断，不再承担互斥。
 */
const runOwnership = createAgentRunOwnershipRegistry({ desktopParking: true })
piBackgroundTaskManager.onCommandsChanged((sessionId) => {
  const meta = getAgentSessionMeta(sessionId)
  if (meta) publishAgentSessionProjection(meta)
})
const desktopRuns = createDesktopRunLedger(() => join(getConfigDir(), 'agent-runs.json'))
/** 启动与首次执行共用幂等对账；读取失败会阻止后续执行。 */
export function initializeAgentRunLedger(): void { desktopRuns.initialize() }
/** 定时调度按已持久化 Trigger 对账；查询不授予任何执行权限。 */
export function findAgentRunForTrigger(triggerId: string): import('@profer/agent-runtime').AgentRun | undefined {
  return desktopRuns.ledger.findByTrigger(triggerId)
}
const orchestrator = new AgentOrchestrator(adapter, eventBus, {
  runLedger: desktopRuns.ledger,
  sessions: agentRuntimeHost.sessions,
  credentials: agentRuntimeHost.credentials,
  resources: agentRuntimeHost.resources,
  permissions: agentRuntimeHost.ports.permissions,
  events: agentRuntimeHost.ports.events,
  toolAssembly: agentRuntimeHost.ports.toolAssembly,
  preview: agentRuntimeHost.ports.preview,
  // 旧链在自身已构造策略与 prepared context；不经过新链的 manifest finalizer。
  // 不注入 queryPreparation 时，orchestrator 按同一组 ports 构造中性准备器。
}, runOwnership)
const runtimeCoordinator = new AgentRuntimeCoordinator({
  adapters: {
    // 出口装饰：把本轮受控写入挂到 tool_result 上（消息气泡里的文件改动 chip）。
    pi: createAgentRuntimeProviderAdapter('pi', piAdapter, {
      mapMessage: (message, input) => fileWriteChips.attach(input.sessionId, message),
    }),
  },
  ports: agentRuntimeHost.ports,
  ownership: runOwnership,
  runLedger: desktopRuns.ledger,
})
const stopAgentOwner = createAgentStopRouter({
  runtimeActive: sessionId => runtimeCoordinator.isRunning(sessionId),
  stopRuntime: (sessionId, reason) => runtimeCoordinator.stop(sessionId, reason),
  stopLegacy: (sessionId, source) => orchestrator.stop(sessionId, source),
  stopChildren: stopDelegationsForParent,
  onError: (sessionId, error) => console.error(`[Agent 服务] 请求停止失败: sessionId=${sessionId}`, error),
})
setAgentStopper((sessionId, source) => {
  if (isLocalCoreSessionActive(sessionId)) {
    void stopLocalCoreSession(sessionId).catch(error => console.error('[Core] 停止失败：', error))
    return
  }
  stopAgentOwner(sessionId, source)
})
/**
 * 只读的「是否有活跃 run」查询（backlog / 恢复路由用）。
 *
 * 这里保留 OR 写法是为了让渲染层刷新重连与快照清理能同时看到两个引擎；
 * 接线后 `orchestrator.isActive` 本身就读共享登记表，因此 OR 的语义是
 * 「登记表里是否有 owner」（两个分支实际同源），**不是**互斥手段。
 */
setAgentSessionActiveChecker((sessionId) => getAgentSessionRunState(sessionId) === 'running')
const runtimeContextStore = new AgentRuntimeContextStore()
const usageRecorder = createContextUsageRecorder({ save: saveAgentContextUsageSnapshot, remove: deleteAgentContextUsageSnapshot })

export async function getAgentContextUsageSnapshot(sessionId: string): Promise<AgentContextUsageSnapshot | null> {
  if (listCoreTargets().currentId !== 'local' || localCoreOwnsBusinessData()) {
    throw new Error('当前 Core 尚未实现上下文用量快照读取；不会回退桌面本机')
  }
  // 初始化项目会话布局，并排除不存在的会话；压缩后不能把尚待刷盘的旧历史回填进来。
  if (!getAgentSessionMeta(sessionId) || usageRecorder.hidesPreCompactReading(sessionId)) return null
  return readAgentContextUsageSnapshot(sessionId)
}

/** 导出 EventBus 供飞书 Bridge 等外部服务订阅事件 */
export { eventBus as agentEventBus }

export async function withAgentSessionExclusive<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) throw new Error(`Agent 会话不存在: ${sessionId}`)
  const runtime = assertPiExecution('pi', classifyAgentHistory(meta.agentRuntime))
  await detachParkedAgentSession(sessionId)
  const claim = runOwnership.claim({ sessionId, runtime })
  if (!claim.ok) throw new Error('会话正在运行中，请停止后再回退')
  try {
    return await operation()
  } finally {
    runOwnership.release(sessionId, claim.owner.token)
  }
}

/**
 * 非破坏性执行权预检：供入口在**做任何副作用之前**同步失败。
 *
 * - remote：不能让客户端先收到 `accepted: true` 再永远等不到 `run_completed`；
 * - automation：不能把「未取得执行权」记成一次失败运行（含连续失败退避计数）。
 *
 * 它本身不是互斥手段（读后写仍可能竞争）；互斥仍由 coordinator / 编排器的 `claim` 保证，
 * 因此调用方在预检与真正运行之间**不得有 await**。返回 `undefined` 表示当前无 owner。
 */
export function peekAgentRunClaimFailureForSession(
  sessionId: string,
  runtime: AgentRuntime,
): AgentRunClaimFailure | undefined {
  return peekAgentRunClaimFailure(runOwnership, sessionId, runtime)
}

/** 把结构化拒绝原因映射为可展示的文案（不做字符串判断）。 */
export function describeAgentRunRejection(failure: AgentRunClaimFailure): string {
  return createAgentRunRejectionError(failure).message
}

/**
 * 返回当前活跃会话的运行时上下文窗口快照，供 Pocket 在首次连接/重连时水合。
 * 该数据不持久化，run_idle 到达后会立刻清除，避免向历史会话注入旧窗口。
 */
export function listActiveAgentRuntimeContexts(sessionIds?: readonly string[]) {
  return runtimeContextStore.list(sessionIds)
}

/**
 * 当前活跃 run 的可回放事件。renderer 刷新会丢掉 Jotai 内存，但 main 中的
 * orchestrator 仍在运行；保存本轮已发出的事件可让新 renderer 重建相同 UI 状态。
 * 最终历史仍由 session JSONL 保存，故这里只保留 active run，结束立即释放。
 */
const activeStreamEventBacklogs = new Map<string, AgentStreamPayload[]>()
/** 旁观端复用当前轮未落盘帧，不绑定或抢占任何窗口。 */
export function getActiveAssistantFrame(sessionId: string) {
  const last = activeStreamEventBacklogs.get(sessionId)?.findLast(item => item.kind === 'sdk_message'
    && (item.message.type === 'assistant' || item.message.type === 'result'))
  if (last?.kind === 'sdk_message' && (last.message as { _partial?: boolean })._partial) return last
}

/** 已结束但尚未被刷新 Renderer 消费的终态快照，短暂保留以覆盖刷新竞态。 */
const completedStreamEventBacklogs = new Map<string, AgentStreamPayload[]>()
const COMPLETED_BACKLOG_TTL_MS = 60_000

function isTerminalBacklogEvent(payload: AgentStreamPayload): boolean {
  return payload.kind === 'run_complete'
    || payload.kind === 'run_error'
    || (payload.kind === 'profer_event' && payload.event.type === 'run_completed')
}

function preserveCompletedBacklog(sessionId: string): void {
  const backlog = activeStreamEventBacklogs.get(sessionId)
  if (!backlog?.some(isTerminalBacklogEvent)) return
  completedStreamEventBacklogs.set(sessionId, backlog)
  // unref：只是过期清理，不应在进程退出前锁住事件循环。
  setTimeout(() => {
    if (completedStreamEventBacklogs.get(sessionId) === backlog) completedStreamEventBacklogs.delete(sessionId)
  }, COMPLETED_BACKLOG_TTL_MS).unref?.()
}

/**
 * 已挂载 destroyed 回收钩子的 webContents 集合。
 *
 * 同一个主窗口 webContents 可能被多次注册（飞书 Bridge 每条消息触发一次 runAgentHeadless），
 * 用 WeakSet 去重避免 once listener 在同一 wc 上累积，触发 MaxListenersExceededWarning。
 */
const wcWithCleanupHook = new WeakSet<WebContents>()

/** 绑定抢占按时间记录；轮转保留最近两份日志，失败时不中断主流程。 */
const recordStreamBinding = createStreamBindingLog(() => join(getConfigDir(), 'diagnostics', 'stream-binding.log'))

/**
 * 注册 sessionId → webContents 映射，并在 webContents 销毁时自动清理所有相关条目。
 *
 * 仅依赖 finally 块清理无法覆盖窗口关闭、渲染进程崩溃、headless 路径主窗口被替换等
 * webContents 提前销毁的场景——destroyed 事件兜底。
 */
export function registerWebContents(sessionId: string, wc: WebContents): void {
  // 同一 sessionId 切换 webContents（拆窗 / 刷新）时通知旧窗口释放本地运行态，
  // 否则旧窗口的侧边栏会一直停在“运行中”，直到下一次整页刷新。
  const previous = sessionWebContents.get(sessionId)
  if (previous && previous !== wc && !previous.isDestroyed()) {
    recordStreamBinding({ kind: 'rebind', sessionId, from: previous.id, to: wc.id })
    try {
      previous.send(AGENT_IPC_CHANNELS.SESSION_RELEASED, sessionId)
    } catch {
      // 旧窗口可能正在关闭；释放通知失败不影响新绑定。
    }
  } else if (!previous) {
    recordStreamBinding({ kind: 'bind', sessionId, to: wc.id })
  }
  // 同一 sessionId 切换 webContents 时直接覆盖；旧 wc 的 destroyed 钩子仍由 WeakSet 持有，
  // 触发时会扫描 sessionWebContents 清理所有指向旧 wc 的条目（见下方实现）。
  sessionWebContents.set(sessionId, wc)
  if (wcWithCleanupHook.has(wc)) return
  wcWithCleanupHook.add(wc)
  wc.once('destroyed', () => {
    // 单个 wc 可能映射到多个 sessionId（同窗口多 tab），需要清理所有指向它的条目
    for (const [sid, mappedWc] of sessionWebContents) {
      if (mappedWc === wc) sessionWebContents.delete(sid)
    }
  })
}

/**
 * 从 session → webContents 映射中移除指定会话。
 * 用于子会话 headless runner 完成后的清理，避免映射残留。
 */
export function unregisterWebContents(sessionId: string): void {
  if (sessionWebContents.has(sessionId)) recordStreamBinding({ kind: 'unbind', sessionId })
  sessionWebContents.delete(sessionId)
}

/** 当前会话已绑定的 renderer（可能来自任一主应用窗口）；未绑定或已销毁时返回 null。 */
export function getSessionWebContents(sessionId: string): WebContents | null {
  const wc = sessionWebContents.get(sessionId)
  return wc && !wc.isDestroyed() ? wc : null
}

function getAgentSessionRunState(sessionId: string): 'running' | 'parked' | 'idle' {
  if (isLocalCoreSessionActive(sessionId)) return 'running'
  return runOwnership.getSessionRunState(sessionId)
}

function isAgentExecutionActive(sessionId: string): boolean {
  return getAgentSessionRunState(sessionId) === 'running'
}

function beginActiveStreamBacklog(sessionId: string): void {
  if (isAgentExecutionActive(sessionId)) return
  usageRecorder.begin(sessionId)
  activeStreamEventBacklogs.set(sessionId, [])
  completedStreamEventBacklogs.delete(sessionId)
}

function finishActiveStreamBacklog(sessionId: string): void {
  if (isAgentExecutionActive(sessionId)) return
  runtimeContextStore.clear(sessionId)
  usageRecorder.finish(sessionId)
  if (sessionWebContents.has(sessionId)) recordStreamBinding({ kind: 'unbind-on-finish', sessionId })
  sessionWebContents.delete(sessionId)
  preserveCompletedBacklog(sessionId)
  activeStreamEventBacklogs.delete(sessionId)
}

function isSessionWindowContents(wc: WebContents | null, sessionId: string): boolean {
  if (!wc || wc.isDestroyed()) return false
  if (isSecondaryWindowSessionOwner(wc, { type: 'agent', sessionId })) return true
  // 已注册的完整窗口必须按实际上报的 Tab 集合判断；旧轻量窗口保留 URL 兼容。
  try {
    return wc.getURL().includes('window=session')
  } catch {
    return false
  }
}

/**
 * renderer 刷新后的重连入口：先把当前 webContents 绑定为活跃 run 的接收方，
 * 再同步回放本轮事件。调用方必须先安装 STREAM_EVENT listener，避免回放丢失。
 *
 * `sessionIds` 用于多窗口：次级窗口只接管自己标签页上的会话，
 * 否则新窗口启动时会把主窗口正在运行的流全部“抢”过来。
 *
 * 注意：不传 sessionIds 等于「声称自己是主窗口，打包接管所有会话」。任何非主窗口
 * 用这种形式调用，都会把其它窗口正在展示的会话 release 掉，使它们冻结在快照上
 * （现象：过程区一直折叠、没有 spinner、消息不再增长）。
 */
export function restoreActiveAgentStreams(
  webContents: WebContents,
  sessionIds?: readonly string[],
): AgentRuntimeRestoreSnapshot[] {
  const restored: AgentRuntimeRestoreSnapshot[] = []
  const allowed = sessionIds ? new Set(sessionIds) : null
  const snapshots = new Map([...completedStreamEventBacklogs, ...activeStreamEventBacklogs])
  if (allowed) {
    for (const sessionId of [...snapshots.keys()]) {
      if (!allowed.has(sessionId) || isWindowTabHandoffPending(webContents, sessionId)) {
        snapshots.delete(sessionId)
        continue
      }
      // 认领（主动声明）同样不能让主窗口抢走独立会话窗口正在展示的会话：
      // 抢走会给那个窗口发 SESSION_RELEASED，它的运行态与实时消息被清掉，
      // 页面冻结在快照上（过程区一直折叠）。
      const owner = getSessionWebContents(sessionId)
      if (owner && owner !== webContents && isSessionWindowContents(owner, sessionId)) {
        snapshots.delete(sessionId)
      }
    }
  } else {
    // 主窗口刷新/启动时不要把手动拆到独立会话窗口里的活跃流抢回来：
    // 否则会话窗口会收到 SESSION_RELEASED，正在看的流和引用高亮都会被打断。
    for (const sessionId of [...snapshots.keys()]) {
      const owner = getSessionWebContents(sessionId)
      if (owner && owner !== webContents && isSessionWindowContents(owner, sessionId)) {
        snapshots.delete(sessionId)
      }
    }
  }
  const contextSnapshots = new Map(runtimeContextStore.list().map((snapshot) => [snapshot.sessionId, snapshot]))
  for (const [sessionId, backlog] of snapshots) {
    const runState = getAgentSessionRunState(sessionId)
    if (runState === 'idle' && !completedStreamEventBacklogs.has(sessionId)) continue
    registerWebContents(sessionId, webContents)
    const active = runState === 'running'
    const context = contextSnapshots.get(sessionId)
    restored.push({
      sessionId,
      active,
      ...(runState === 'parked' ? { parked: true } : {}),
      hasTerminalEvent: backlog.some(isTerminalBacklogEvent),
      ...(context ? { contextWindow: context.contextWindow, contextUpdatedAt: context.updatedAt } : {}),
    })
    for (const payload of backlog) {
      if (webContents.isDestroyed()) break
      webContents.send(AGENT_IPC_CHANNELS.STREAM_EVENT, { sessionId, payload } as AgentStreamEvent)
      // 终态也走 backlog，但 renderer 仍有独立完成/错误 IPC 兼容入口；刷新恢复时补发它。
      // 补发走脱敏副本：renderer 不读 messages，回放不再为此全量读盘（P1-4）。
      if (payload.kind === 'run_complete') {
        webContents.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(payload.completion))
      } else if (payload.kind === 'run_error') {
        webContents.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId, error: payload.error })
      } else if (payload.kind === 'profer_event' && payload.event.type === 'run_completed') {
        webContents.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, {
          sessionId,
          stoppedByUser: payload.event.stoppedByUser,
          resultSubtype: payload.event.resultSubtype,
          resultErrors: payload.event.resultErrors,
          backgroundTasksPending: payload.event.backgroundTasksPending,
          endReason: payload.event.endReason,
          endReasonLabel: payload.event.endReasonLabel,
        })
      }
    }
    if (!isAgentExecutionActive(sessionId)) completedStreamEventBacklogs.delete(sessionId)
  }
  // 活跃但尚未产出事件的会话不在 backlog 里，也必须完成绑定；否则第一次事件会丢。
  // 但「没有 backlog」不等于「没有归属」：独立会话窗口正展示的会话仍不能被认领抢走，
  // 否则那个窗口会收到 SESSION_RELEASED 并冻结在快照上。
  if (allowed) {
    for (const sessionId of allowed) {
      const runState = getAgentSessionRunState(sessionId)
      if (isWindowTabHandoffPending(webContents, sessionId) || snapshots.has(sessionId) || runState === 'idle') continue
      const owner = getSessionWebContents(sessionId)
      if (owner && owner !== webContents && isSessionWindowContents(owner, sessionId)) continue
      registerWebContents(sessionId, webContents)
      const context = contextSnapshots.get(sessionId)
      restored.push({
        sessionId,
        active: runState === 'running',
        ...(runState === 'parked' ? { parked: true } : {}),
        hasTerminalEvent: false,
        ...(context ? { contextWindow: context.contextWindow, contextUpdatedAt: context.updatedAt } : {}),
      })
    }
  }
  return restored
}

function isMainRendererWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false
  if (isMainAppWindowSender(win.webContents)) return true
  const url = win.webContents.getURL()
  if (!url) return false
  if (url.startsWith('data:')) return false
  return !url.includes('window=quick-task')
    && !url.includes('window=voice-dictation')
    && !url.includes('window=detached-preview')
    // 独立会话窗口不是完整主界面，headless / 自动化事件仍应优先落到主窗口。
    && !url.includes('window=session')
}

export function getMainRendererWebContents(): WebContents | null {
  const win = BrowserWindow.getAllWindows().find(isMainRendererWindow)
  return win && !win.webContents.isDestroyed() ? win.webContents : null
}

// ===== EventBus IPC 转发中间件 =====

// 运行时上下文窗口是会话级状态，不应只依赖 Pocket 恰好在线时收到的瞬时事件。
// 在事件总线统一记录，覆盖桌面、远程和 headless 的 Agent 入口。
eventBus.use((sessionId, payload, next) => {
  if (payload.kind === 'profer_event') {
    if (payload.event.type === 'context_window') {
      runtimeContextStore.setContextWindow(sessionId, payload.event.contextWindow)
    } else if (payload.event.type === 'run_idle') {
      runtimeContextStore.clear(sessionId)
    }
  }
  usageRecorder.observe(sessionId, payload, runtimeContextStore.get(sessionId)?.contextWindow)
  next()
})

// 必须先于 IPC 转发记录，确保刷新重连时能按原顺序回放所有已发生的实时事件。
eventBus.use((sessionId, payload, next) => {
  if (payload.kind !== 'session_projection' && payload.kind !== 'catalog_invalidation') {
    const backlog = activeStreamEventBacklogs.get(sessionId)
    if (backlog) backlog.push(payload)
  }
  next()
})

eventBus.use((sessionId, payload, next) => {
  // 新 runtime 统一投影 external_run_started；旧桌面链在真实 onRunStarted 提示。
  if (!sessionId.startsWith('core:') && payload.kind === 'profer_event' && (payload.event.type === 'external_run_started' || payload.event.type === 'run_idle')) {
    invalidateAgentActivity(localAgentWindows(), sessionId)
  }
  const targets = payload.kind === 'session_projection' || payload.kind === 'catalog_invalidation'
    ? BrowserWindow.getAllWindows().map((window) => window.webContents)
    : [sessionWebContents.get(sessionId)]
  for (const wc of targets) {
    if (!wc || wc.isDestroyed()) continue
    try {
      wc.send(AGENT_IPC_CHANNELS.STREAM_EVENT, { sessionId, payload } as AgentStreamEvent)
    } catch (err) {
      console.error(`[EventBus] wc.send 失败: sessionId=${sessionId}, payload.kind=${(payload as Record<string, unknown>)?.kind}`, err)
    }
  }
  next()
})

// ===== 统一事件出口 =====

/**
 * 把一个会话实时事件扇出到「事件总线 + 必要的兜底直发」。
 *
 * 事件总线侧负责：remote-service 广播给所有 Pocket 客户端、写入 WS 事件重放日志，
 * 以及 EventBus IPC 中间件对该 session 已绑定 webContents 的转发。
 *
 * 因此当发起方就是已绑定的 webContents 时，中间件已经送达，这里不再直发 —— 否则
 * 同一窗口的渲染层会收到两份同事件。只有在未绑定（如窗口关闭后重开，该 session 不在
 * restoreActiveAgentStreams 的快照里，因而不会被重新绑定）、绑定已销毁或绑定不是
 * 发起方时，才补一次直发，避免横幅不消失。
 *
 * sessionId 为空表示 request 已过期，整件事都不做。
 */
export function emitSessionStreamEvent(
  sessionId: string | undefined | null,
  payload: AgentStreamPayload,
  fallbackSender?: WebContents | null,
): void {
  fanoutSessionEvent(
    {
      // 模块内使用本地实例名 eventBus，对外通过 `export { eventBus as agentEventBus }` 暴露。
      emitToBus: (sid, p) => eventBus.emit(sid, p as AgentStreamPayload),
      getBoundSender: (sid) => sessionWebContents.get(sid),
      sendToSender: (sender, sid, p) => {
        try {
          (sender as WebContents).send(AGENT_IPC_CHANNELS.STREAM_EVENT, {
            sessionId: sid,
            payload: p,
          } as AgentStreamEvent)
        } catch (err) {
          console.error(
            `[EventBus] 兜底 send 失败: sessionId=${sid}, payload.kind=${(p as Record<string, unknown>)?.kind}`,
            err,
          )
        }
      },
    },
    sessionId,
    payload,
    fallbackSender,
  )
}

// ===== IPC 薄包装函数 =====

/**
 * 自动标题写回后的补发投影。
 *
 * 标题生成已改为终态之后的后台任务（`setImmediate` + 标题模型请求），此时本轮 run 早已结束，
 * `finishActiveStreamBacklog` 已把 `sessionWebContents` 里的会话绑定删除。只按绑定表直发
 * `TITLE_UPDATED` 会把事件投给不存在的目标而静默丢弃：渲染层只能等之后某次全量列表刷新
 * 才看到新标题，于是左侧列表（读会话列表）与顶栏 Tab（读打开时的标题快照）长期不一致。
 *
 * `session_projection` 是事件总线里唯一按窗口广播（不依赖会话绑定）的类型，渲染层收到后
 * 同帧更新会话列表与 Tab 标题。发布器未接线（单测 / 非 Electron 宿主）时静默跳过。
 */
function publishTitleUpdateProjection(sessionId: string): void {
  if (!hasAgentSessionProjectionPublisher()) return
  try {
    const meta = getAgentSessionMeta(sessionId)
    if (meta) publishAgentSessionProjection(meta)
  } catch (error) {
    // 标题是增强能力：投影失败不得影响标题落盘与运行终态。
    console.warn(`[Agent 服务] 标题更新投影广播失败: sessionId=${sessionId}`, error)
  }
}

/**
 * 自动命名窗口的宿主接线（GAP-D1）。
 *
 * 判据与编排在 `agent-session-title-naming.ts`（旧链同一实现，由共享入口
 * `runRuntimeHeadlessEntry` 在同一时机调用）；这里只提供旧链同源的宿主事实：
 *
 * - **生成器**：`orchestrator.generateTitle` —— 旧链 `autoGenerateTitle` 用的就是它，
 *   不另写渠道解析 / 请求构造（因此重试、兜底标题、"1M"模型后缀处理全部一致）。
 * - **投影**：与旧链入口逐字同形 —— 先（可选）回给 headless 调用方
 *   （旧链 `runAgentHeadless` 的 `callbacks.onTitleUpdated`），再发一条
 *   `profer_event: title_updated`，最后向该会话**已登记**的 webContents 直发
 *   `TITLE_UPDATED`（旧链用 `sessionWebContents.get`，不是请求时的 sender ——
 *   刷新后旧窗口已销毁时不丢事件）；末尾再补一次不依赖绑定的投影广播。
 * - **两个常量**：`DEFAULT_SESSION_TITLE`（`planTitleWindow` 的「人工命名」判定）与
 *   `DEFAULT_MODEL_ID`（旧链 `input.modelId || DEFAULT_MODEL_ID` 的同一个常量）。
 */
function buildRuntimeTitleNaming(
  sessionId: string,
  forwardToCaller?: (title: string) => void,
): RuntimeEntryTitleNaming {
  return {
    generate: input => orchestrator.generateTitle(input),
    onTitleUpdated: title => {
      forwardToCaller?.(title)
      eventBus.emit(sessionId, {
        kind: 'profer_event',
        event: { type: 'title_updated', title },
      })
      const currentWc = sessionWebContents.get(sessionId)
      if (currentWc && !currentWc.isDestroyed()) {
        currentWc.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, { sessionId, title })
      }
      publishTitleUpdateProjection(sessionId)
    },
    defaultTitle: DEFAULT_SESSION_TITLE,
    defaultModelId: DEFAULT_MODEL_ID,
  }
}

/** 解析一轮 run 的规范化发起者：显式 initiator 优先，否则按 triggeredBy / headless source 推断。 */
function resolveInputInitiator(input: AgentSendInput, headlessSource: AgentExternalRunSource | undefined): AgentRunInitiator {
  return input.initiator ?? resolveRunInitiator(input.triggeredBy, headlessSource)
}

/**
 * 关闭态（`auto`）下「开始新一轮执行时清除完成未确认标记」——**原实现的位置与原语义**。
 *
 * 基线实现把它放在 `runAgent()` 最开头、`orchestrator.sendMessage` 之前，无条件执行并容忍任何写入失败；
 * 也就是说：即使请求随后被并发守卫拒绝、遇删除/分叉守卫或 preflight 失败，也会顺带清掉持久化未读。
 * 为保证「不开开关的人行为零变化」，关闭态必须保持这一点（开启态改由 `onRunStarted` 按发起者判定）。
 *
 * 与原实现的两点细微差别（均不影响可观测行为）：① 写走唯一写入口 `setAgentSessionUnread`
 * （会话不存在时返回 null 而不是抛错）；② 该写入口会同步广播一次 `session_projection`。
 */
function clearSessionUnreadOnRequestEntry(sessionId: string): void {
  try {
    if (getAgentUnreadPolicyMode() !== 'auto') return
    setAgentSessionUnread(sessionId, false)
  } catch { /* 与原 M1 的 try/catch 容错一致：新会话可能尚未写入索引 / 设置尚未加载 */ }
}

/**
 * run 真正进入运行（`onRunStarted`）时按模式清未读。
 *
 * **只在开启态生效**：关闭态的清未读已经在 `runAgent()` 入口按原位置（原 M1）做过，这里再写
 * 一次只会多出一次无意义的写盘与广播；headless 在基线里本就没有这一步，保持不新增。
 * 开启态下只有用户自己发起的运行才清（Pocket `send_message` 的 `initiator === 'user'` 也算用户发起）。
 */
function applyRunStartUnreadPolicy(sessionId: string, initiator: AgentRunInitiator): void {
  const mode = getAgentUnreadPolicyMode()
  if (mode === 'auto') return
  if (!shouldClearSessionUnreadOnRunStart(initiator, mode)) return
  try {
    setAgentSessionUnread(sessionId, false)
  } catch (error) {
    // 与既有实现一致：未读写入失败不得影响本轮 run（原 M1 的无条件写同样被 try/catch 包围）。
    console.error(`[Agent 服务] 清除会话未读失败: sessionId=${sessionId}`, error)
  }
}

/**
 * 一轮 run 到达终态（完成 / 失败 / 用户停止）时按模式写入未读。
 *
 * 关闭态下恒不写（完成类未读由渲染层 presence 判定写入内存集合）；开启态下子会话、
 * 后台续轮、从未启动的请求都不写。会话若已删除，`setAgentSessionUnread` 幂等返回 null。
 */
function applyCompletionUnreadPolicy(input: {
  sessionId: string
  initiator: AgentRunInitiator
  backgroundTasksPending?: boolean
  started?: boolean
}): void {
  const mode = getAgentUnreadPolicyMode()
  if (!shouldMarkSessionUnreadOnCompletion({
    initiator: input.initiator,
    delegationDepth: getAgentSessionMeta(input.sessionId)?.delegationDepth,
    backgroundTasksPending: input.backgroundTasksPending,
    started: input.started,
  }, mode)) return
  try {
    setAgentSessionUnread(input.sessionId, true)
  } catch (error) {
    // 未读只是 UI 状态：写入失败不得影响终态广播与用户可见的完成流程。
    console.error(`[Agent 服务] 写入会话未读失败: sessionId=${input.sessionId}`, error)
  }
}

function isLocalCorePiInput(input: AgentSendInput): boolean {
  const session = getAgentSessionMeta(input.sessionId)
  return shouldUseLocalCorePi(input.agentRuntime ?? session?.agentRuntime)
}

async function runAgentThroughLocalCore(input: AgentSendInput, webContents?: WebContents, callbacks?: HeadlessAgentRunCallbacks): Promise<void> {
  const independent = isIndependentLocalCore()
  const route = independent ? captureCoreNativeRoute(input.sessionId) : null
  if (independent && (!route || route.coreId !== 'local' || !route.client.isConnected)) throw new Error('独立本机 Core 未连接')
  if (isAgentExecutionActive(input.sessionId)) throw new AgentRunAlreadyActiveError(false)

  if (webContents) registerWebContents(input.sessionId, webContents)
  beginActiveStreamBacklog(input.sessionId)
  // Core 在 runtime_started 时清未读/晋升草稿；桌面不再写共享索引。

  let settled = false
  let resolveTerminal: (() => void) | undefined
  const terminal = new Promise<void>(resolve => {
    resolveTerminal = resolve
  })
  let release: (() => void) | undefined
  const finish = (): void => {
    if (settled) return
    settled = true
    release?.()
    finishActiveStreamBacklog(input.sessionId)
    resolveTerminal?.()
  }
  const target = (): WebContents | undefined => getSessionWebContents(input.sessionId) ?? webContents
  let observedError: string | undefined
  let expectedTriggerId: string | undefined
  let admittedRunId: string | undefined
  const runMessages = new Map<string, AgentMessage>()

  release = registerLocalCoreSession(input.sessionId, event => {
    const payload = event.payload
    if (!payload || typeof payload !== 'object') return
    const record = payload as Record<string, unknown>
    if (record.kind === 'profer_event' && record.event && typeof record.event === 'object') {
      const event = record.event as Record<string, unknown>
      if (event.type === 'runtime_started' || event.type === 'runtime_claimed') {
        if (!expectedTriggerId || event.triggerId !== expectedTriggerId) return
        if (typeof event.runId === 'string') admittedRunId = event.runId
      }
      if (event.type === 'run_completed' && (!expectedTriggerId || (event.triggerId !== expectedTriggerId && event.runId !== admittedRunId))) return
    }
    if (record.kind === 'sdk_message' && record.message && typeof record.message === 'object') {
      const provenance = (record.message as { _provenance?: { runId?: string; triggerId?: string } })._provenance
      if (admittedRunId && provenance?.runId && provenance.runId !== admittedRunId) return
      if (!admittedRunId && provenance?.triggerId && provenance.triggerId !== expectedTriggerId) return
      const message = record.message as import('@profer/shared').SDKMessage
      input.onRuntimeMessage?.(message)
      const assistant = message as { type?: string; uuid?: string; _createdAt?: number; message?: { model?: string; content?: unknown } }
      if (assistant.type === 'assistant' && Array.isArray(assistant.message?.content)) {
        const content = assistant.message.content.filter((block): block is { type: string; text: string } => !!block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
        if (content) {
          const id = assistant.uuid ?? `${admittedRunId ?? expectedTriggerId}:assistant`
          runMessages.set(id, { id, role: 'assistant', content, createdAt: assistant._createdAt ?? Date.now(), model: assistant.message.model })
        }
      }
      emitSessionStreamEvent(input.sessionId, { kind: 'sdk_message', message })
      return
    }
    if (record.kind === 'session_projection') {
      emitSessionStreamEvent(input.sessionId, record as unknown as import('@profer/shared').AgentStreamPayload)
      return
    }
    if (record.kind === 'run_error') {
      const error = typeof record.error === 'string' ? record.error : 'Core Pi 执行失败'
      emitSessionStreamEvent(input.sessionId, { kind: 'run_error', error })
      observedError = error
      try { callbacks?.onError(error) } catch (observerError) { console.warn('[Core] headless错误观察者异常：', observerError) }
      try { const wc = target(); if (wc && !wc.isDestroyed()) wc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: input.sessionId, error }) } catch {}
      // Core的run_completed是唯一终态；错误帧本身不释放本轮处理器。
      return
    }
    if (record.kind !== 'profer_event' || !record.event || typeof record.event !== 'object') return
    const proferEvent = record.event as Record<string, unknown>
    emitSessionStreamEvent(input.sessionId, { kind: 'profer_event', event: proferEvent as import('@profer/shared').ProferEvent })
    if (proferEvent.type === 'title_updated' && typeof proferEvent.title === 'string') callbacks?.onTitleUpdated(proferEvent.title)
    if (proferEvent.type !== 'run_completed') return
    if (settled) return
    const completion: AgentStreamCompletePayload = {
      sessionId: input.sessionId,
      messages: callbacks ? [...runMessages.values()] : getAgentSessionMessages(input.sessionId),
      runId: typeof proferEvent.runId === 'string' ? proferEvent.runId : undefined,
      stopReason: typeof proferEvent.stopReason === 'string' ? proferEvent.stopReason : undefined,
      outcomeStatus: proferEvent.outcomeStatus === 'completed' || proferEvent.outcomeStatus === 'failed' || proferEvent.outcomeStatus === 'stopped' ? proferEvent.outcomeStatus : proferEvent.stoppedByUser === true ? 'stopped' : proferEvent.resultSubtype === 'success' ? 'completed' : 'failed',
      stoppedByUser: proferEvent.stoppedByUser === true,
      startedAt: typeof input.startedAt === 'number' ? input.startedAt : undefined,
      resultSubtype: typeof proferEvent.resultSubtype === 'string' ? proferEvent.resultSubtype : undefined,
      resultErrors: Array.isArray(proferEvent.resultErrors) ? proferEvent.resultErrors.filter((value): value is string => typeof value === 'string') : undefined,
      backgroundTasksPending: proferEvent.backgroundTasksPending === true,
      initiator: input.initiator,
    }
    try {
      if (callbacks) {
        if (completion.outcomeStatus === 'failed' && !observedError) {
          try { callbacks.onError(completion.resultErrors?.join('\n') || 'Core执行失败') } catch (error) { console.warn('[Core] headless错误观察者异常：', error) }
        }
        try { callbacks.onComplete(completion.messages, { ...completion, messagesScope: 'run' }) } catch (error) { console.warn('[Core] headless终态观察者异常：', error) }
      }
      try { input.onRunOutcome?.(completion.outcomeStatus === 'completed' ? { status: 'completed' } : completion.outcomeStatus === 'stopped' ? { status: 'stopped', stopReason: completion.stopReason } : { status: 'failed', error: completion.resultErrors?.join('\n') || observedError || 'Core执行失败' }) } catch (error) { console.warn('[Core] 运行结果观察者异常：', error) }
      emitSessionStreamEvent(input.sessionId, { kind: 'run_complete', completion })
      const wc = target(); if (wc && !wc.isDestroyed()) wc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(completion))
    } finally { finish() }
  })

  // 用户发起的 Core 轮次沿用桌面镜像：先建群/开卡，后续事件才能完整落到卡片。
  // 镜像关闭或 Bot 未连接时桥内部直接返回，不改变发送行为。
  const beforeSend = async () => {
    if ((input.initiator ?? 'user') !== 'user') return
    const mirrorSession = getAgentSessionMeta(input.sessionId) ?? {
      id: input.sessionId, title: '', channelId: input.channelId, modelId: input.modelId, workspaceId: input.workspaceId,
      agentRuntime: input.agentRuntime, createdAt: Date.now(), updatedAt: Date.now(),
    } as import('@profer/shared').AgentSessionMeta
    await startCoreSessionMirror(mirrorSession)
  }
  try {
    const options = route ? await prepareIndependentCoreMessage(input, route.client, route.assertCurrent) : await prepareLocalCoreMessage(input, {
      getSession: getAgentSessionMeta,
      getChannel: getChannelById,
      credentials: agentRuntimeHost.credentials,
    })
    expectedTriggerId = options.context?.trigger.id
    const prompt = input.internalPrompt ?? input.userMessage
    if (route) await route.client.sendMessage(route.sessionId, prompt, options, route.assertCurrent, beforeSend)
    else await sendLocalCoreMessage(input.sessionId, prompt, options, beforeSend)
    await terminal
  } catch (error) {
    release?.()
    finishActiveStreamBacklog(input.sessionId)
    throw error
  }
}

/**
 * 本地 Core 的 Pi 最小桌面闭环。Core 负责 Pi 执行与 SDK 消息持久化，
 * Electron 只负责把 Core 事件投影到现有 renderer 流协议。
 */

export async function runAgent(
  input: AgentSendInput,
  webContents: WebContents,
  onDraftPromoted?: (session: import('@profer/shared').AgentSessionMeta) => void | Promise<void>,
): Promise<void> {
  const boundSession = getAgentSessionMeta(input.sessionId)
  assertPiExecution(input.agentRuntime, boundSession && classifyAgentHistory(boundSession.agentRuntime))
  if (runOwnership.isParked(input.sessionId)) {
    await queueAgentMessage({
      sessionId: input.sessionId,
      userMessage: input.userMessage,
      rawUserMessage: input.rawUserMessage,
      uuid: input.uuid,
      mentionedSkills: input.mentionedSkills,
      mentionedMcpServers: input.mentionedMcpServers,
      mentionedSessionIds: input.mentionedSessionIds,
    }, webContents)
    return
  }
  // IR-D1：桌面 runtime 开关**默认开启**（v0.16.11 起）；显式置为 `0` 回旧编排器，便于发版后止损。
  // 判定实现在 agent-runtime-desktop-switch.ts：`isDesktopRuntimeSwitchEnabled` 只认值 `'0'` 为关闭；
  // 未设置或其他值都走新链。
  // 本函数不自读环境变量（parity 断言：函数体内不得出现开关字面量），只调判定函数一次。
  // 顺序：开关判定 → 桌面入口自承担 registerWebContents / backlog / 入口清未读 → 守卫 → claim；
  // claim 之前不得有 await（runDesktopRuntimeAgent 内部同样保证）。
  // 桌面 IPC 发送默认按用户发起；显式传入的 initiator（自动化 / 委派等）优先。
  // Core Pi 路径和桌面 runtime 路径都必须带上它，否则 run_complete 的
  // completion.initiator 会缺失，依赖它的收尾逻辑（未读策略、输入建议等）会静默跳过。
  const resolvedInitiator = input.initiator ?? resolveInputInitiator(input, undefined)
  if (isIndependentLocalCore() || isLocalCorePiInput(input)) {
    await runAgentThroughLocalCore({ ...input, initiator: resolvedInitiator }, webContents)
    return
  }
  if (resolveDesktopRunChain(input) === 'runtime') {
    await runDesktopRuntimeAgent({ ...input, initiator: resolvedInitiator }, {
      // 桌面入口在结束时调用 sender；原始窗口可能已交出会话，按当前绑定送达一次。
      sender: {
        isDestroyed: () => !getSessionWebContents(input.sessionId),
        send: (channel, payload) => getSessionWebContents(input.sessionId)?.send(channel, payload),
      },
      registerWebContents: sessionId => registerWebContents(sessionId, webContents),
      isExecutionActive: isAgentExecutionActive,
      beginActiveStreamBacklog,
      finishActiveStreamBacklog,
      emit: (sessionId, payload) => eventBus.emit(sessionId, payload),
      clearUnreadOnRequestEntry: clearSessionUnreadOnRequestEntry,
      applyRunStartUnreadPolicy,
      applyCompletionUnreadPolicy,
      getSessionMeta: getAgentSessionMeta,
      promoteDraftSession: (sessionId) => {
        const before = getAgentSessionMeta(sessionId)
        if (before?.draft !== true) return { session: before, promoted: false }
        return { session: updateAgentSessionMeta(sessionId, { draft: false }), promoted: true }
      },
      publishSessionProjection: publishAgentSessionProjection,
      // 删除 / 分叉守卫的唯一来源（与旧链 sendMessage 共用）。
      checkEntryGuards: (sessionId) => orchestrator.checkEntryGuards(sessionId),
      ...(onDraftPromoted ? { onDraftPromoted } : {}),
      // GAP-D1：标题自动命名（旧链同一判据 + 同一投影）。
      titleNaming: buildRuntimeTitleNaming(input.sessionId),
      resolveRunContext: (sendInput) => buildRuntimeHeadlessRunContext(sendInput),
      execution: { ownership: runOwnership, isRunning: sessionId => runtimeCoordinator.isRunning(sessionId) },
      run: (query, callbacks) => runtimeCoordinator.run(query, callbacks),
      onIdle: sessionId => eventBus.emit(sessionId, { kind: 'profer_event', event: { type: 'run_idle', sessionId } }),
      sessions: agentRuntimeHost.sessions,
      messages: getAgentSessionMessages,
      emitPlanModeEvent: (sessionId, event) => {
        void agentRuntimeHost.ports.host?.emit({ type: 'host_event', sessionId, event })
      },
      setProviderPermissionMode: (sessionId, mode) => {
        void adapter.setPermissionMode?.(sessionId, sdkPermissionModeForProferMode(mode))
      },
    })
    return
  }
  // 更新 webContents 映射（允许覆盖 — 由 orchestrator.activeSessions 处理真正的并发保护）
  registerWebContents(input.sessionId, webContents)
  // Goal 提议事件可能在本轮结束后才发（用户稍后确认），上面已绑定窗口，
  // 这里不再重复注册；保留注释说明绑定顺序对提议同样必需。
  // 被 active-run 并发保护拒绝的请求不能清空已有 run 的恢复记录。
  if (!isAgentExecutionActive(input.sessionId)) {
    beginActiveStreamBacklog(input.sessionId)
  }
  // 本轮发起者：run 内不变。未显式给 initiator 时按 triggeredBy 推断（桌面 IPC 发送缺省 = 用户）。
  const initiator = resolveInputInitiator(input, undefined)
  // 关闭态（默认）：与原实现逐点保真 —— 请求入口无条件清未读（早于并发守卫 / 删除 / 分叉 /
  // preflight 判定，因此这些「没真正启动」的请求同样清；helper 内部按模式短路 + try/catch）。
  clearSessionUnreadOnRequestEntry(input.sessionId)
  const outcomeReporter = createAgentRunOutcomeReporter(input.onRunOutcome)
  let runStarted = false
  try {
    await orchestrator.sendMessage(input, {
      onRunOwned: () => { runStarted = true },
      onError: (error) => {
        outcomeReporter.onError(error)
        eventBus.emit(input.sessionId, { kind: 'run_error', error })
        const wc = sessionWebContents.get(input.sessionId)
        if (wc && !wc.isDestroyed()) wc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: input.sessionId, error })
      },
      onComplete: (messages, opts) => {
        outcomeReporter.onComplete(opts)
        const completion = {
          sessionId: input.sessionId,
          runId: opts?.runId,
          messages,
          stoppedByUser: opts?.stoppedByUser ?? false,
          stopReason: opts?.stopReason,
          outcomeStatus: opts?.outcomeStatus,
          startedAt: opts?.startedAt,
          resultSubtype: opts?.resultSubtype,
          resultErrors: opts?.resultErrors,
          backgroundTasksPending: opts?.backgroundTasksPending,
          endReason: opts?.endReason,
          endReasonLabel: opts?.endReasonLabel,
          initiator,
        }
        // 未读先于终态广播落盘：渲染层收到 STREAM_COMPLETE 时侧边栏绿标与角标已经就绪。
        // `started` 必须透传：经 `onComplete` 收敛但从未真正启动的请求（删除/分叉守卫、
        // preflight 失败）在开启态不得写未读（`design.md` §5.4）。
        applyCompletionUnreadPolicy({
          sessionId: input.sessionId,
          initiator,
          backgroundTasksPending: opts?.backgroundTasksPending,
          started: runStarted,
        })
        eventBus.emit(input.sessionId, { kind: 'run_complete', completion })
        const wc = sessionWebContents.get(input.sessionId)
        if (wc && !wc.isDestroyed()) wc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(completion))
      },
      onTitleUpdated: (title) => {
        eventBus.emit(input.sessionId, {
          kind: 'profer_event',
          event: { type: 'title_updated', title },
        })
        const currentWc = sessionWebContents.get(input.sessionId)
        if (currentWc && !currentWc.isDestroyed()) {
          currentWc.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: input.sessionId,
            title,
          })
        }
        // 标题生成晚于 run 结束：绑定可能已被清理，必须再走一次不依赖绑定的广播投影。
        publishTitleUpdateProjection(input.sessionId)
      },
      onRunStarted: async ({ startedAt }) => {
        runStarted = true
        invalidateAgentActivity(localAgentWindows(), input.sessionId)
        // 用户自己发出新一轮：旧未读随新 run 失效（非用户发起的运行不清，见 agent-unread-policy）。
        applyRunStartUnreadPolicy(input.sessionId, initiator)
        const beforePromotion = getAgentSessionMeta(input.sessionId)
        const session = beforePromotion?.draft
          ? updateAgentSessionMeta(input.sessionId, { draft: false })
          : beforePromotion
        if (beforePromotion?.draft && session) {
          await onDraftPromoted?.(session)
          publishAgentSessionProjection(session)
        }
        if (input.triggeredBy === 'goal') {
          // 仅在真实 run 已启动后建立 UI 流状态，不把恢复/排队的 Goal 伪装为运行中。
          eventBus.emit(input.sessionId, {
            kind: 'profer_event',
            event: { type: 'external_run_started', source: 'goal', sessionId: input.sessionId, startedAt, title: session?.title, workspaceId: session?.workspaceId, modelId: input.modelId, session },
          })
        }
      },
    })
  } catch (err) {
    // 请求没有获得 run ownership：不要向同 session 的 owner run 广播假的错误/终态。
    // 让 ipcRenderer.invoke 直接 reject，renderer 会恢复发送前状态和用户草稿。
    if (err instanceof AgentRunAlreadyActiveError || err instanceof AgentSessionRuntimeMismatchError || err instanceof AgentExecutionRejectedError) {
      outcomeReporter.rejectBeforeStart()
      throw err
    }
    console.error(`[Agent 服务] ══════════ runAgent 未处理异常 ══════════`)
    console.error(`[Agent 服务] sessionId: ${input.sessionId}`)
    console.error(`[Agent 服务] raw error 详细诊断:\n${serializeErrorDetail(err)}`)
    console.error(`[Agent 服务] err instanceof Error: ${err instanceof Error}`)
    console.error(`[Agent 服务] typeof err: ${typeof err}`)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    outcomeReporter.onError(errorMessage)
    console.error(`[Agent 服务] errorMessage: ${errorMessage || '(空)'}`)
    console.error(`[Agent 服务] ══════════ runAgent 未处理异常 结束 ══════════`)
    // 已经在运行的一轮以异常结束：这一轮仍需用户确认（失败不自动已读）。
    // 从未真正启动的请求失败（runStarted === false）不算一轮，不产生未读。
    applyCompletionUnreadPolicy({ sessionId: input.sessionId, initiator, started: runStarted })
    eventBus.emit(input.sessionId, { kind: 'run_error', error: errorMessage })
    const completion = { sessionId: input.sessionId, messages: [], stoppedByUser: false, startedAt: input.startedAt, initiator }
    eventBus.emit(input.sessionId, { kind: 'run_complete', completion })
    const currentWc = sessionWebContents.get(input.sessionId)
    if (currentWc && !currentWc.isDestroyed()) {
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: input.sessionId, error: errorMessage })
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(completion))
    }
  } finally {
    // 仅在 orchestrator 已完成此会话时清理映射
    // 避免被拒绝的请求误删仍在运行的会话映射
    if (!isAgentExecutionActive(input.sessionId)) {
      finishActiveStreamBacklog(input.sessionId)
    }
    if (runStarted) outcomeReporter.finish()
  }
}

/**
 * 直接使用 runtime coordinator 的 headless 入口（runtime 链**唯一**一条宿主入口接线）。
 *
 * 桌面 bridge headless、协作子会话、remote（Pocket）与 automation 全部走这里，
 * 因此它们共用：同一份有效策略快照、同一份终态投影、同一张执行权登记表、
 * 同一份未读与 draft 投影、同一份原生 session 持久化、同一份会话 cwd。
 *
 * 执行权由 coordinator 的 `claim` 统一保证（与旧链共用同一登记表），这里**不再预检**：
 * 预检是 TOCTOU 的，而且会把具名拒绝压成 failed 伪终态（G1 的根因）。
 * 被拒绝时 `handle.promise` 直接抛具名错误，本函数不投递任何终态。
 *
 * cwd：**不再接受**调用方覆盖。旧链（remote / automation / bridge 都走 `orchestrator.sendMessage`）
 * 的 cwd 语义已统一为 `resolveAgentSessionCwd`（managed = 会话目录，project = 项目根）。
 * 会话所属工作区解析不到时拒绝执行（不回落 `$HOME`）；只有完全无工作区的历史会话保留主目录语义。
 * 新链曾让 remote / automation 传 workspace 根，导致多个 session
 * 共享 cwd、Pi checkpoint 与相对路径文件串线。现在统一由 `buildRuntimeHeadlessRunContext` 推导。
 */
export async function runAgentRuntimeHeadless(
  input: AgentSendInput,
  callbacks: HeadlessAgentRunCallbacks & Pick<AgentRuntimeQuery, 'takeTodoWrapUp'>,
  terminal?: { runId: string; signal: AbortSignal; onAdmitted(): void },
): Promise<void> {
  const boundSession = getAgentSessionMeta(input.sessionId)
  assertPiExecution(input.agentRuntime, boundSession && classifyAgentHistory(boundSession.agentRuntime))
  input = normalizeHeadlessSendInput(input, callbacks.source)
  // 终端只能接管空闲会话，不把另一个入口的停驻运行当成本次可取消的执行。
  if (terminal && runOwnership.isParked(input.sessionId)) throw new Error('会话仍在后台运行，请先在桌面停止')
  if (runOwnership.isParked(input.sessionId)) {
    const owner = runOwnership.getReservation(input.sessionId)
    if (owner) {
      await queueRuntimeUserMessage({ sessionId: input.sessionId, userMessage: input.userMessage, rawUserMessage: input.rawUserMessage, uuid: input.uuid }, {
        runtime: owner.runtime,
        queue: queued => runtimeCoordinator.queueMessage(queued),
        send: (sessionId, message, options) => adapter.sendQueuedMessage!(sessionId, message, options),
      })
      return
    }
  }
  if (isIndependentLocalCore() || isLocalCorePiInput(input)) {
    if (terminal) throw new Error('此会话不由桌面本机执行')
    const initiator = input.initiator ?? resolveRunInitiator(input.triggeredBy, callbacks.source)
    await runAgentThroughLocalCore({ ...input, initiator }, getSessionWebContents(input.sessionId) ?? agentStreamOwner(localAgentWindows(), input.sessionId) ?? undefined, callbacks)
    return
  }
  // 已有窗口绑定时不得改绑到主窗口：会话可能正被独立会话窗口展示。
  // 改绑会给旧窗口发 SESSION_RELEASED（清掉它的运行态与实时消息），而新绑的主窗口
  // 并没有在展示这个会话——用户看到的子会话页从此收不到任何事件，过程区永远折叠。
  const existingOwner = getSessionWebContents(input.sessionId)
  if (!existingOwner) {
    const wc = agentStreamOwner(localAgentWindows(), input.sessionId)
    if (wc) registerWebContents(input.sessionId, wc)
  }
  beginActiveStreamBacklog(input.sessionId)
  // 本轮发起者：run 内不变。headless 运行没有显式 initiator 时按 source 推断（缺省 external，不清未读）。
  const initiator = input.initiator ?? resolveRunInitiator(input.triggeredBy, callbacks.source)
  const runtimeCallbacks: AgentRuntimeCallbacks = { onEvent: () => {}, onRunStarted: terminal?.onAdmitted }
  let runtimeError: string | undefined
  const forwardRuntimeError = (error: string): void => {
    runtimeError = error
    callbacks.onError(error)
    eventBus.emit(input.sessionId, { kind: 'run_error', error })
    const currentWc = sessionWebContents.get(input.sessionId)
    if (currentWc && !currentWc.isDestroyed()) {
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: input.sessionId, error })
    }
  }
  const forwardRuntimeCompletion = (
    messages: AgentMessage[] | undefined,
    fields: HeadlessAgentCompletionOptions,
  ): void => {
    try { callbacks.onComplete(messages, fields) } catch (error) {
      console.warn('[Agent 服务] headless 完成观察者异常，继续广播:', error)
    }
    const completion: AgentStreamCompletePayload = {
      sessionId: input.sessionId,
      messages,
      runId: fields.runId,
      eventId: fields.eventId,
      stopReason: fields.stopReason,
      outcomeStatus: fields.outcomeStatus,
      persistence: fields.persistence,
      messagesScope: fields.messagesScope,
      stoppedByUser: fields.stoppedByUser ?? false,
      startedAt: fields.startedAt,
      resultSubtype: fields.resultSubtype,
      resultErrors: fields.resultErrors ?? (runtimeError ? [runtimeError] : undefined),
      backgroundTasksPending: fields.backgroundTasksPending,
      endReason: fields.endReason,
      endReasonLabel: fields.endReasonLabel,
      initiator,
    }
    // runtime host 的 run_completed 负责跨端事件；这里补桌面 renderer 的专用终态通道。
    eventBus.emit(input.sessionId, { kind: 'run_complete', completion })
    const currentWc = sessionWebContents.get(input.sessionId)
    if (currentWc && !currentWc.isDestroyed()) {
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(completion))
    }
  }
  try {
    await runRuntimeHeadlessEntry(input, runtimeCallbacks, {
      ...(callbacks.source !== undefined ? { source: callbacks.source } : {}),
      initiator,
      resolveRunContext: sendInput => buildRuntimeHeadlessRunContext(sendInput),
      execution: { ownership: runOwnership, isRunning: sessionId => runtimeCoordinator.isRunning(sessionId) },
      run: (query, cbs) => runtimeCoordinator.run(terminal
        ? { ...query, runId: terminal.runId, abortSignal: terminal.signal, metadata: { ...query.metadata, terminalInteractive: true } }
        : callbacks.takeTodoWrapUp && query.initiator === 'todo' && query.runId === input.runId
        ? { ...query, takeTodoWrapUp: callbacks.takeTodoWrapUp }
        : query, cbs),
      onIdle: sessionId => eventBus.emit(sessionId, { kind: 'profer_event', event: { type: 'run_idle', sessionId } }),
      sessions: agentRuntimeHost.sessions,
      messages: getAgentSessionMessages,
      emitPlanModeEvent: (sessionId, event) => {
        // host port 的 host_event 会被 Electron createElectronEventPort 转成 profer_event 推给 UI。
        void agentRuntimeHost.ports.host?.emit({ type: 'host_event', sessionId, event })
      },
      setProviderPermissionMode: (sessionId, mode) => {
        void adapter.setPermissionMode?.(sessionId, sdkPermissionModeForProferMode(mode))
      },
      // GAP-D1：标题自动命名。headless 链与旧链一致地先回调用方（`callbacks.onTitleUpdated`），
      // 再走同一事件出口与专用 IPC —— remote / automation / 协作子会话因此也拿到旧链行为。
      titleNaming: buildRuntimeTitleNaming(input.sessionId, title => callbacks.onTitleUpdated(title)),
      onRunStarted: async (input, startedAt) => {
        // 用户自己发出新一轮（Pocket send_message 也算）清未读；定时自动化 / 外部 IM / 委派子会话不清。
        if (input.initiator) applyRunStartUnreadPolicy(input.sessionId, input.initiator)
        // draft 晋升（与 runAgent.onRunStarted 对齐）：对话真正开始后草稿会话转为正式。
        const beforePromotion = getAgentSessionMeta(input.sessionId)
        const session = beforePromotion?.draft
          ? updateAgentSessionMeta(input.sessionId, { draft: false })
          : beforePromotion
        if (beforePromotion?.draft && session) publishAgentSessionProjection(session)
        if (input.triggeredBy === 'goal') {
          // 仅在真实 run 已启动后建立 UI 流状态，不把恢复/排队的 Goal 伪装为运行中。
          eventBus.emit(input.sessionId, {
            kind: 'profer_event',
            event: { type: 'external_run_started', source: 'goal', sessionId: input.sessionId, startedAt, title: session?.title, workspaceId: session?.workspaceId, modelId: input.modelId, session },
          })
        }
      },
      applyCompletionUnread: (input, fields, runStarted) => {
        // 未读先于终态广播落盘：渲染层收到 STREAM_COMPLETE 时侧边栏绿标与角标必须已就绪。
        // `started` 必须透传：从未真正启动的请求（并发拒绝 / 准备失败）在开启态不得写未读。
        applyCompletionUnreadPolicy({
          sessionId: input.sessionId,
          initiator,
          backgroundTasksPending: fields.backgroundTasksPending,
          started: runStarted,
        })
      },
      sink: {
        onError: forwardRuntimeError,
        onComplete: forwardRuntimeCompletion,
      },
    })
  } catch (error) {
    // 工作区已不存在是「执行前拒绝」，不是 owner run 的终态：
    // - 没有其它 run 持有会话时，把错误作为终态投给调用方（IM / Pocket / 自动化才看得到原因）；
    // - 已有 owner 时按既有约定原样抛出，绝不伪造终态破坏正在运行的那一轮。
    if (!(error instanceof AgentSessionWorkspaceMissingError) || isAgentExecutionActive(input.sessionId)) throw error
    forwardRuntimeError(error.message)
    forwardRuntimeCompletion([], { stoppedByUser: false, endReason: 'error', endReasonLabel: '执行出错' })
  } finally {
    finishActiveStreamBacklog(input.sessionId)
  }
}

export async function stopAgentRuntime(sessionId: string, reason = 'stopped_by_user'): Promise<void> {
  await runtimeCoordinator.stop(sessionId, reason)
}

function canUseRuntimeHeadless(input: AgentSendInput): boolean {
  // 默认走新链；显式 `0` 回旧链（发版后的止损开关）。
  return process.env.PROFER_RUNTIME_HEADLESS !== '0'
    && !input.goalRunId
    && !input.reportGoalResult
    // Goal 提议需要宿主回调，headless 路径不承载。
    && !input.goalProposal
    && !input.onRuntimeSessionId
    && !input.onRuntimeMessage
}

/**
 * 将完整 headless 输入交给 runtime coordinator 所需的宿主环境（runtime / cwd / 工具装配基座 / 策略）。
 *
 * cwd 与旧链（`AgentOrchestrator.sendMessage`）同源：两边都调 `resolveAgentSessionCwd`
 * （managed = `<configDir>/<sessionId>`；project = 工作区 rootPath）。
 * 会话所属工作区解析不到时**拒绝执行**（抛 `AgentSessionWorkspaceMissingError`），绝不把 `$HOME`
 * 当 cwd：否则无人值守命令会以用户主目录为项目根运行（P1-残留-1）。只有完全没有工作区的
 * 历史会话才保留 `resolveAgentSessionCwd` 的无工作区语义。
 * 不用 `process.cwd()`：桌面应用启动目录可能是安装目录 / 快捷方式目录，不稳定。
 *
 * 导出供回归测试直接断言 cwd / 拒绝行为（不经 provider）。
 */
export function buildRuntimeHeadlessRunContext(
  input: AgentSendInput,
): RuntimeEntryRunContext {
  const sessionMeta = getAgentSessionMeta(input.sessionId)
  const runtime = assertPiExecution(input.agentRuntime, sessionMeta && classifyAgentHistory(sessionMeta.agentRuntime))
  // 工作区归属的权威事实在会话元数据里：headless 调用方可能只带 sessionId。两条来源都看。
  const workspace = requireAgentRunWorkspace({
    sessionId: input.sessionId,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    ...(sessionMeta?.workspaceId !== undefined ? { sessionWorkspaceId: sessionMeta.workspaceId } : {}),
  })
  const workspaceSlug = workspace?.slug
  // 保留历史副作用：该函数带 mkdir（会话存储目录按需创建），cwd 解析本身不 mkdir。
  // project 下存储目录在中央 runtimeDir，绝不进项目。
  if (workspaceSlug) getAgentSessionWorkspacePath(workspaceSlug, input.sessionId)
  const cwd = resolveAgentSessionCwd(workspaceSlug, input.sessionId)
  const policy = resolveRuntimeHeadlessPolicyContext(input, runtime, sessionMeta, workspaceSlug)
  return {
    runtime,
    cwd,
    toolAssemblyContext: {
      sessionId: input.sessionId,
      // 派生任务和委派继承已通过准入的运行时。
      agentRuntime: runtime,
      channelId: input.channelId,
      modelId: input.modelId,
      workspaceId: input.workspaceId,
      workspaceSlug,
      agentCwd: cwd,
      permissionMode: input.permissionModeOverride,
      triggeredBy: input.triggeredBy,
    },
    ...(policy ? { policy } : {}),
  }
}

/**
 * 解析本轮的有效策略上下文（唯一规则来源是 @profer/shared 的共享实现）。
 *
 * 这里只负责「把宿主事实收集齐」，不做任何权限 / 工具 / 能力判定：
 * 判定与收敛全部交给 `createEffectiveAgentPresetPolicy`，避免出现第二份规则。
 */
function resolveRuntimeHeadlessPolicyContext(
  input: AgentSendInput,
  runtime: AgentRuntime,
  sessionMeta: ReturnType<typeof getAgentSessionMeta>,
  workspaceSlug: string | undefined,
): AgentRuntimePolicyResolutionInput | undefined {
  ensurePresetSystemReady()
  const presetReference = resolveSessionPresetReference(sessionMeta, workspaceSlug)
  if (!presetReference) throw new Error('AGENT_PRESET_REQUIRED: 当前工作区还没有可用预设，请先在设置中创建或启用一个 Agent 预设')
  const preset = getAgentPresetByReference(presetReference, workspaceSlug)
  // PPT 能力门禁：复用既有判定，不另写一套。
  const pptDecision = evaluatePptCapability({
    userMessage: input.userMessage,
    active: sessionMeta?.pptCapabilityActive === true,
    hasActiveDeckProject: sessionMeta?.pptCapabilityActive === true,
  })
  const modes = resolveSessionPermissionOptions(sessionMeta, input.permissionModeOverride)
  return {
    preset,
    presetReference,
    ...(modes.userPermissionMode ? { userPermissionMode: modes.userPermissionMode } : {}),
    ...(modes.permissionMode ? { permissionModeOverride: modes.permissionMode } : {}),
    ...(input.triggeredBy === 'goal' ? { triggeredBy: 'goal' as const } : {}),
    pptCapabilityActive: !preset.disabledToolGroups?.includes('ppt-materials') && pptDecision.active,
    runtimeSupportsSubagents:
      adapter.getRuntimeCapabilities?.(runtime)?.runtimeSupportsSubagents
      ?? false,
  }
}

/**
 * 无渲染进程的 Agent 运行（供飞书 Bridge 等外部调用方使用）
 *
 * 如果桌面窗口存在，同时注册主窗口 webContents 以便事件同步到桌面端 UI。
 * 事件同时通过 EventBus listeners 分发给飞书 Bridge。
 */
export async function runAgentHeadless(
  input: AgentSendInput,
  callbacks: HeadlessAgentRunCallbacks,
): Promise<void> {
  const boundSession = getAgentSessionMeta(input.sessionId)
  assertPiExecution(input.agentRuntime, boundSession && classifyAgentHistory(boundSession.agentRuntime))
  input = normalizeHeadlessSendInput(input, callbacks.source)
  if (isIndependentLocalCore() || isLocalCorePiInput(input)) {
    const initiator = input.initiator ?? (callbacks.source ? resolveRunInitiator(input.triggeredBy, callbacks.source) : 'external')
    await runAgentThroughLocalCore({ ...input, initiator }, getSessionWebContents(input.sessionId) ?? agentStreamOwner(localAgentWindows(), input.sessionId) ?? undefined, callbacks)
    return
  }
  if (canUseRuntimeHeadless(input)) {
    await runAgentRuntimeHeadless(input, callbacks)
    return
  }
  // 尝试注册 webContents，让流式事件同步推送到正在展示该会话的窗口。
  // 已有绑定时保持不动：改绑到主窗口会 release 掉真正的展示窗口，子会话页随后
  // 收不到任何运行事件（过程区一直折叠、看不出在运行）。
  const runInput: AgentSendInput = input.startedAt != null ? input : { ...input, startedAt: Date.now() }
  const existingOwner = getSessionWebContents(runInput.sessionId)
  const wc = existingOwner ?? agentStreamOwner(localAgentWindows(), runInput.sessionId)
  const startedAt = runInput.startedAt!
  // 本轮发起者：run 内不变。
  // fail-safe（design §2.3）：headless 运行没有显式 source 时按 'external' 处理（不清未读），
  // 绝不因为 triggeredBy 缺省而误判成用户发起。
  const initiator = runInput.initiator
    ?? (callbacks.source ? resolveRunInitiator(runInput.triggeredBy, callbacks.source) : 'external')
  let runStarted = false
  if (wc && !existingOwner) {
    registerWebContents(runInput.sessionId, wc)
  }
  // 同理：外部入口的重复请求不得覆盖仍在运行的会话快照。
  beginActiveStreamBacklog(runInput.sessionId)

  try {
    await orchestrator.sendMessage(runInput, {
      onError: (error) => {
        callbacks.onError(error)
        eventBus.emit(runInput.sessionId, { kind: 'run_error', error })
        const currentWc = sessionWebContents.get(runInput.sessionId)
        if (currentWc && !currentWc.isDestroyed()) {
          currentWc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: runInput.sessionId, error })
        }
      },
      onComplete: (messages, opts) => {
        forwardHeadlessAgentCompletion({
          callbacks,
          messages,
          opts,
          forwardToRenderer: (completionMessages, completionOpts) => {
            const completion = {
              sessionId: runInput.sessionId,
              messages: completionMessages,
              runId: completionOpts?.runId,
              outcomeStatus: completionOpts?.outcomeStatus,
              stoppedByUser: completionOpts?.stoppedByUser ?? false,
              startedAt: completionOpts?.startedAt,
              resultSubtype: completionOpts?.resultSubtype,
              resultErrors: completionOpts?.resultErrors,
              backgroundTasksPending: completionOpts?.backgroundTasksPending,
              endReason: completionOpts?.endReason,
              endReasonLabel: completionOpts?.endReasonLabel,
              initiator,
            }
            applyCompletionUnreadPolicy({
              sessionId: runInput.sessionId,
              initiator,
              backgroundTasksPending: completionOpts?.backgroundTasksPending,
              started: runStarted,
            })
            eventBus.emit(runInput.sessionId, { kind: 'run_complete', completion })
            const currentWc = sessionWebContents.get(runInput.sessionId)
            if (currentWc && !currentWc.isDestroyed()) {
              currentWc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(completion))
            }
          },
        })
      },
      onTitleUpdated: (title) => {
        callbacks.onTitleUpdated(title)
        eventBus.emit(runInput.sessionId, {
          kind: 'profer_event',
          event: { type: 'title_updated', title },
        })
        // 同步到渲染进程
        const currentWc = sessionWebContents.get(runInput.sessionId)
        if (currentWc && !currentWc.isDestroyed()) {
          currentWc.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: runInput.sessionId,
            title,
          })
        }
        // 标题生成晚于 run 结束：绑定可能已被清理，必须再走一次不依赖绑定的广播投影。
        publishTitleUpdateProjection(runInput.sessionId)
      },
      onRunStarted: ({ startedAt: persistedStartedAt }) => {
        runStarted = true
        // 用户自己发出新一轮（Pocket send_message）清未读；定时自动化 / 外部 IM / 委派子会话不清。
        applyRunStartUnreadPolicy(runInput.sessionId, initiator)
        // draft 晋升（与 runAgent.onRunStarted 对齐）：对话真正开始后草稿会话转为正式，
        // 否则 ensureProjectDraftAgentSession 永远复用旧草稿——
        // runAgentHeadless 路径点击项目将不会像桌面那样产生新对话（“点击项目仍指向刚才的对话”）。
        const beforePromotion = getAgentSessionMeta(runInput.sessionId)
        const session = beforePromotion?.draft
          ? updateAgentSessionMeta(runInput.sessionId, { draft: false })
          : beforePromotion
        // 用当前登记的窗口发送，而不是 run 启动时捕获的 wc（刷新后旧窗口已销毁，事件会丢）。
        if (beforePromotion?.draft && session) publishAgentSessionProjection(session)
        eventBus.emit(runInput.sessionId, {
          kind: 'profer_event',
          event: {
            type: 'external_run_started',
            source: callbacks.source ?? 'bridge',
            sessionId: runInput.sessionId,
            title: session?.title,
            workspaceId: runInput.workspaceId ?? session?.workspaceId,
            modelId: runInput.modelId,
            startedAt: persistedStartedAt,
            session,
            initiator,
          },
        })
      },
    })
  } catch (err) {
    // 并发或内核不匹配的请求从未取得 owner；不得广播终态破坏已有运行。
    if (err instanceof AgentRunAlreadyActiveError || err instanceof AgentSessionRuntimeMismatchError || err instanceof AgentExecutionRejectedError) throw err
    console.error(`[Agent 服务] ══════════ runAgentHeadless 未处理异常 ══════════`)
    console.error(`[Agent 服务] sessionId: ${runInput.sessionId}`)
    console.error(`[Agent 服务] raw error 详细诊断:\n${serializeErrorDetail(err)}`)
    console.error(`[Agent 服务] err instanceof Error: ${err instanceof Error}`)
    console.error(`[Agent 服务] typeof err: ${typeof err}`)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    console.error(`[Agent 服务] errorMessage: ${errorMessage || '(空)'}`)
    console.error(`[Agent 服务] ══════════ runAgentHeadless 未处理异常 结束 ══════════`)
    callbacks.onError(errorMessage)
    const completion = { stoppedByUser: false, startedAt, endReason: 'error' as const, endReasonLabel: '执行出错' }
    // 已在运行的一轮异常结束：仍需手动确认；从未启动的请求失败不产生未读。
    applyCompletionUnreadPolicy({ sessionId: runInput.sessionId, initiator, started: runStarted })
    callbacks.onComplete([], completion)
    eventBus.emit(runInput.sessionId, { kind: 'run_error', error: errorMessage })
    const terminal = { sessionId: runInput.sessionId, messages: [], initiator, ...completion }
    eventBus.emit(runInput.sessionId, { kind: 'run_complete', completion: terminal })
    const currentWc = sessionWebContents.get(runInput.sessionId)
    if (currentWc && !currentWc.isDestroyed()) {
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: runInput.sessionId, error: errorMessage })
      currentWc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, stripCompletionMessagesForIpc(terminal))
    }
  } finally {
    if (!isAgentExecutionActive(runInput.sessionId)) {
      finishActiveStreamBacklog(runInput.sessionId)
    }
  }
}

// headless run 的渲染进程 completion 必须与普通桌面 run 走同一 service 转发，
// 不能由协作层另行构造字段不完整的 STREAM_COMPLETE。
setHeadlessAgentRunner((input, callbacks) => runAgentHeadless(input, callbacks))

/**
 * 生成 Agent 会话标题
 */
export async function generateAgentTitle(input: AgentGenerateTitleInput): Promise<string | null> {
  return orchestrator.generateTitle(input)
}

/**
 * 手动重新生成 Agent 会话标题（不受定稿锁定限制）。
 *
 * channelId/modelId 缺省时回退到会话元数据上的上次选择；两者都没有就无法生成，返回 null。
 */
export async function regenerateAgentTitle(
  sessionId: string,
  channelId?: string,
  modelId?: string,
): Promise<{ title: string; session: import('@profer/shared').AgentSessionMeta } | null> {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) return null
  const resolvedChannelId = channelId || meta.channelId
  const resolvedModelId = modelId || meta.modelId
  if (!resolvedChannelId || !resolvedModelId) {
    const error = new Error('重新生成标题失败：当前会话没有可用渠道或模型')
    console.warn('[Agent 服务] 重新生成标题缺少可用渠道/模型:', { sessionId })
    throw error
  }
  const title = await orchestrator.regenerateTitle(sessionId, resolvedChannelId, resolvedModelId)
  if (!title) throw new Error('重新生成标题失败：标题模型没有返回可用结果')
  // 手动入口与自动命名链必须同源：只在调用窗口用 IPC 返回值更新，其它窗口的侧栏/Tab、
  // 归档视图与 Pocket/桥接都会长期停在旧标题（自动链已由 publishTitleUpdateProjection 兜住）。
  eventBus.emit(sessionId, {
    kind: 'profer_event',
    event: { type: 'title_updated', title },
  })
  const currentWc = sessionWebContents.get(sessionId)
  if (currentWc && !currentWc.isDestroyed()) {
    currentWc.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, { sessionId, title })
  }
  publishTitleUpdateProjection(sessionId)
  const session = getAgentSessionMeta(sessionId)
  return session ? { title, session } : null
}

/**
 * 中止指定会话的 Agent 执行
 */
export function stopAgent(sessionId: string): void {
  if (isLocalCoreSessionActive(sessionId)) {
    void stopLocalCoreSession(sessionId).catch(error => console.error('[Core] 停止失败：', error))
    return
  }
  stopAgentOwner(sessionId, 'user')
}

/** 不创建运行、不装载资源；运行中的策略只来自对应快照。 */
export function getAgentWorkPolicy(sessionId: string): WorkPolicySummary | null {
  const session = getAgentSessionMeta(sessionId)
  if (!session) throw new Error('会话不存在')
  const active = agentRuntimePolicyRuns.getForRun(sessionId)?.policy ?? orchestrator.getRunningPresetPolicy(sessionId)
  if (active) return projectWorkPolicy(active, 'running', getAgentRuntimePlanMode(sessionId)?.getMode())
  if (isAgentSessionActive(sessionId)) return null
  const slug = requireAgentRunWorkspace({ sessionId, sessionWorkspaceId: session.workspaceId })?.slug
  const reference = resolveSessionPresetReference(session, slug)
  if (!reference) throw new Error('当前工作区没有可用预设')
  const policy = createEffectiveAgentPresetPolicy(getAgentPresetByReference(reference, slug), reference, {
    ...resolveSessionPermissionOptions(session),
    runtimeSupportsSubagents: getAgentRuntimeCapabilities(normalizeAgentRuntime(session.agentRuntime)).runtimeSupportsSubagents,
  })
  return projectWorkPolicy(policy, 'preview')
}

export function getAgentRuntimeCapabilities(runtime: import('@profer/shared').AgentRuntime): import('@profer/shared').AgentRuntimeCapabilities {
  return adapter.getRuntimeCapabilities(runtime)
}

export function getAgentTaskOutput(sessionId: string, taskId: string, options?: { block?: boolean; timeoutMs?: number }): Promise<import('@profer/shared').GetTaskOutputResult> {
  return adapter.getTaskOutput(sessionId, taskId, options)
}

export async function stopAgentTask(sessionId: string, taskId: string, type?: 'agent' | 'shell'): Promise<void> {
  // SDK 后台任务（包含 shell）必须由产生它的 runtime adapter 停止；Pi 没有
  // Claude Task API 等价物时由 adapter 明确拒绝。长期 Pi 服务进程继续使用
  // KILL_PROCESS 的 ownership registry + PID/startTime 双因子路径，避免把不同
  // 命名空间的 taskId 与服务记录 id 错配后误杀进程。
  await adapter.stopTask(sessionId, taskId, type)
}

/** 停止请求的结果：主进程已无该会话运行时返回 already_finished，便于渲染层清掉残留状态。 */
export type AgentStopOutcome = 'stopped' | 'already_finished'

/** 删除运行中会话前停止并等待其真实运行生命周期结束。 */
export async function stopAgentAndWait(sessionId: string): Promise<AgentStopOutcome> {
  if (getAgentSessionRunState(sessionId) === 'parked') {
    const owner = runOwnership.getReservation(sessionId)
    if (owner?.runtime === 'pi' || owner?.runtime === 'claude') {
      await runOwnership.detachParkedChannel(sessionId)
      return 'stopped'
    }
  }
  if (runtimeCoordinator.isRunning(sessionId)) {
    stopAgentOwner(sessionId, 'user')
    await runtimeCoordinator.stopAndWait(sessionId)
    return 'stopped'
  }
  // 没有 owner 就说明这一轮早已结束（可能是终态事件丢失）：必须明确告知渲染层，
  // 否则它的 stopping 会永久保持，用户只能整页重载才能恢复。
  if (!orchestrator.isActive(sessionId)) return 'already_finished'
  await orchestrator.stopAndWait(sessionId)
  return 'stopped'
}

/** 检查指定 session 是否由给定 Goal runId 持有运行锁。 */
export function isGoalRunActive(sessionId: string, runId?: string): boolean {
  return orchestrator.isGoalRunActive(sessionId, runId)
}

/** 请求停止指定 Goal owner 并等待其 owner finally 真正释放。 */
export async function stopGoalRunAndWait(sessionId: string, runId: string): Promise<void> {
  await orchestrator.stopGoalRunAndWait(sessionId, runId)
}

/** 标记/解除会话删除锁，覆盖 UI、队列和 headless 等所有编排入口。 */
export function beginAgentSessionDeletion(sessionId: string): void {
  orchestrator.beginDeletion(sessionId)
}

export function endAgentSessionDeletion(sessionId: string): void {
  orchestrator.endDeletion(sessionId)
}

/**
 * 快照回退 / 清空对话：截断到指定消息点，恢复文件 + 截断对话。
 *
 * `assistantMessageUuid` 省略时表示清空整个对话（重置到会话起点），
 * 用于首轮就失败、没有可保留锚点的场景。
 */
export async function rewindAgentSession(
  sessionId: string,
  assistantMessageUuid?: string,
): Promise<import('@profer/shared').RewindSessionResult> {
  return orchestrator.rewindSession(sessionId, assistantMessageUuid)
}

/**
 * 检查指定会话是否正在运行
 */
export async function detachParkedAgentSession(sessionId: string): Promise<void> {
  if (!runOwnership.isParked(sessionId)) return
  const owner = runOwnership.getReservation(sessionId)
  if (owner?.runtime === 'claude' || owner?.runtime === 'pi') {
    await runOwnership.detachParkedChannel(sessionId)
  }
}

export async function prepareAgentSessionConfigurationChange(sessionId: string): Promise<void> {
  await detachParkedAgentSession(sessionId)
}

export function isAgentSessionActive(sessionId: string): boolean {
  return getAgentSessionRunState(sessionId) === 'running'
}

/** 带 Goal 提议的桌面输入走编排器；两条链共享执行锁，但各自持有本轮身份。 */
export function getDesktopActiveRunId(sessionId: string): string | undefined {
  return getActiveRuntimeRunId(sessionId) ?? orchestrator.getActiveRunId(sessionId)
}

export function getAgentSessionActivity(sessionId: string): { active: boolean; parked: boolean; serviceRunning: boolean } {
  const state = getAgentSessionRunState(sessionId)
  return {
    active: state === 'running',
    parked: state === 'parked',
    serviceRunning: piBackgroundTaskManager.listCommands(sessionId).some(task => task.kind === 'service' && task.status === 'running'),
  }
}

/** 中止所有活跃的 Agent 会话（应用退出时调用） */
export function stopAllAgents(): void {
  orchestrator.stopAll()
  void runtimeCoordinator.stopAll().catch((error) => {
    console.error('[Agent 服务] runtime coordinator 批量停止失败', error)
  })
}

/**
 * 运行中动态切换会话的权限模式
 *
 * 同时更新 Profer 侧（canUseTool 动态读取）和 SDK 侧（query.setPermissionMode）。
 */
export async function updateAgentPermissionMode(sessionId: string, mode: ProferPermissionMode): Promise<void> {
  if (isLocalCoreSessionActive(sessionId) || isLocalCoreEnabled() && getLocalCoreClient()) {
    const client = getLocalCoreClient()
    if (!client) throw new Error('本地Core未连接')
    await client.updateSessionMeta(sessionId, { permissionMode: mode })
    return
  }
  if (runtimeCoordinator.isRunning(sessionId)) {
    const controller = getAgentRuntimePlanMode(sessionId)
    if (!controller) throw new Error('运行权限尚未准备完成，请稍后重试')
    const cap = resolveSessionDelegationPermissionCap(getAgentSessionMeta(sessionId))
    const effectiveMode = cap ? resolveEffectivePermissionMode(cap, mode) : mode
    const previousMode = controller.getMode()
    try {
      await adapter.setPermissionMode?.(sessionId, sdkPermissionModeForProferMode(effectiveMode))
    } catch (error) {
      if (getAgentRuntimePlanMode(sessionId) === controller) {
        await adapter.setPermissionMode?.(sessionId, sdkPermissionModeForProferMode(previousMode)).catch((rollbackError: unknown) => {
          console.warn('[Agent 运行时] SDK 权限回滚失败，停止原运行:', rollbackError)
          if (getAgentRuntimePlanMode(sessionId) === controller) {
            void runtimeCoordinator.stop(sessionId, 'user').catch(stopError => console.error('[Agent 运行时] 停止权限未知运行失败:', stopError))
          }
        })
      }
      throw error
    }
    if (getAgentRuntimePlanMode(sessionId) === controller) controller.setMode(effectiveMode, 'permission')
    return
  }
  await orchestrator.updateSessionPermissionMode(sessionId, mode)
}

// ===== 流式追加消息 =====

/**
 * 在 Agent 流式中追加发送消息
 *
 * 使用 'now' 优先级立即注入 SDK 并持久化。
 */
export async function queueAgentMessage(
  input: AgentQueueMessageInput,
  _webContents: WebContents,
): Promise<string> {
  if (isLocalCoreSessionActive(input.sessionId)) {
    const client = getLocalCoreClient()
    if (!client) throw new Error('本地Core未连接')
    const result = await client.queueMessage(input.sessionId, input.userMessage, { uuid: input.uuid, rawUserMessage: input.rawUserMessage, interrupt: input.interrupt })
    if (result.recordingError) console.error('[Core] 追加已接收，但运行记账失败：', result.recordingError)
    return result.messageId
  }
  const parkedOwner = runOwnership.isParked(input.sessionId) ? runOwnership.getReservation(input.sessionId) : undefined
  if (parkedOwner && !runOwnership.resumeParked(input.sessionId)) throw new Error('会话正在结束，请稍后重试')
  const parkedRuntimeOwner = parkedOwner !== undefined && typeof parkedOwner.token === 'symbol'
  if (runtimeCoordinator.isRunning(input.sessionId) || parkedRuntimeOwner) {
    return queueRuntimeUserMessage(input, {
      runtime: assertPiExecution('pi', classifyAgentHistory(getAgentSessionMeta(input.sessionId)?.agentRuntime)),
      queue: queued => runtimeCoordinator.queueMessage(queued),
      send: (sessionId, message, options) => {
        if (!adapter.sendQueuedMessage) return Promise.reject(new Error('当前适配器不支持流式追加消息'))
        return adapter.sendQueuedMessage(sessionId, message, options)
      },
      interrupt: sessionId => adapter.interruptQuery?.(sessionId) ?? Promise.resolve(),
      enrich: queued => {
        const meta = getAgentSessionMeta(queued.sessionId)
        const references = buildReferencedSessionsPrompt(queued.sessionId, queued.mentionedSessionIds, meta?.workspaceId)
        const message = references ? `${references}\n\n${queued.userMessage}` : queued.userMessage
        return appendAgentBehaviorUserSteer(message, resolveAgentBehaviorRole(meta ?? {}), 'standard', queued.rawUserMessage ?? queued.userMessage)
      },
    })
  }
  return orchestrator.queueMessage(
    input.sessionId,
    input.userMessage,
    input.rawUserMessage,
    undefined,
    input.uuid,
    { interrupt: input.interrupt },
    input.mentionedSkills,
    input.mentionedMcpServers,
    input.mentionedSessionIds,
  )
}

// ===== 文件操作 =====

/**
 * 保存文件到 Agent session 工作目录
 *
 * 将 base64 编码的文件写入 session 的 cwd，供 Agent 通过 Read 工具读取。
 */
export function saveFilesToAgentSession(input: AgentSaveFilesInput): AgentSavedFile[] {
  const sessionDir = getAgentSessionWorkspacePath(input.workspaceSlug, input.sessionId)
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  for (const file of input.files) {
    // 防御：文件名不能包含路径分隔符、.. 或为绝对路径，防止路径穿越
    const safeFilename = basename(file.filename)
    if (safeFilename !== file.filename || safeFilename === '..' || file.filename.includes(sep) || file.filename.includes('/')) {
      console.warn(`[Agent 服务] 文件名包含非法路径字符，已净化: ${file.filename} → ${safeFilename}`)
    }
    let targetPath = join(sessionDir, safeFilename)

    // 防止同名文件覆盖
    if (usedPaths.has(targetPath) || existsSync(targetPath)) {
      const dotIdx = file.filename.lastIndexOf('.')
      const baseName = dotIdx > 0 ? file.filename.slice(0, dotIdx) : file.filename
      const ext = dotIdx > 0 ? file.filename.slice(dotIdx) : ''
      let counter = 1
      let candidate = join(sessionDir, `${baseName}-${counter}${ext}`)
      while (usedPaths.has(candidate) || existsSync(candidate)) {
        counter++
        candidate = join(sessionDir, `${baseName}-${counter}${ext}`)
      }
      targetPath = candidate
    }
    usedPaths.add(targetPath)

    mkdirSync(dirname(targetPath), { recursive: true })

    // 防御性检查：base64 字符串长度估算是否超 100MB 限制
    // base64 编码膨胀率约 4/3，data.length * 0.75 ≈ 原始字节数
    if (file.data.length * 0.75 > MAX_ATTACHMENT_SIZE) {
      console.warn(`[Agent 服务] 文件超过 100MB 限制，跳过: ${file.filename} (预估 ${(file.data.length * 0.75 / 1024 / 1024).toFixed(1)}MB)`)
      continue
    }

    const buffer = Buffer.from(file.data, 'base64')
    writeFileSync(targetPath, buffer)
    // 会话 cwd 对 Agent 可写：留一份 cwd 外的备份，避免模型清理临时文件时把用户附件一起删掉。
    backupAgentAttachment(input.sessionId, targetPath)

    const actualFilename = targetPath.slice(sessionDir.length + 1)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}

/**
 * 保存文件到工作区文件目录
 *
 * 将 base64 编码的文件写入工作区 workspace-files/ 目录，所有会话均可访问。
 */
export function saveFilesToWorkspaceFiles(input: AgentSaveWorkspaceFilesInput): AgentSavedFile[] {
  const wsFilesDir = getWorkspaceFilesDir(input.workspaceSlug)
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  for (const file of input.files) {
    // 防御：文件名不能包含路径分隔符、.. 或为绝对路径，防止路径穿越
    const safeFilename = basename(file.filename)
    if (safeFilename !== file.filename || safeFilename === '..' || file.filename.includes(sep) || file.filename.includes('/')) {
      console.warn(`[Agent 服务] 工作区文件名包含非法路径字符，已净化: ${file.filename} → ${safeFilename}`)
    }
    let targetPath = join(wsFilesDir, safeFilename)

    // 防止同名文件覆盖
    if (usedPaths.has(targetPath) || existsSync(targetPath)) {
      const dotIdx = safeFilename.lastIndexOf('.')
      const baseName = dotIdx > 0 ? safeFilename.slice(0, dotIdx) : safeFilename
      const ext = dotIdx > 0 ? safeFilename.slice(dotIdx) : ''
      let counter = 1
      let candidate = join(wsFilesDir, `${baseName}-${counter}${ext}`)
      while (usedPaths.has(candidate) || existsSync(candidate)) {
        counter++
        candidate = join(wsFilesDir, `${baseName}-${counter}${ext}`)
      }
      targetPath = candidate
    }
    usedPaths.add(targetPath)

    mkdirSync(dirname(targetPath), { recursive: true })

    const buffer = typeof file.data === 'string'
      ? Buffer.from(file.data, 'base64')
      : Buffer.from(file.data)

    if (buffer.length > MAX_ATTACHMENT_SIZE) {
      console.warn(`[Agent 服务] 工作区文件超过 100MB 限制，跳过: ${file.filename} (${(buffer.length / 1024 / 1024).toFixed(1)}MB)`)
      continue
    }
    writeFileSync(targetPath, buffer)

    const actualFilename = targetPath.slice(wsFilesDir.length + 1)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 工作区文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}

setLocalHandoffRestore((sender, sessionId) => { registerWebContents(sessionId, sender); restoreActiveAgentStreams(sender, [sessionId]) })

// ===== 后台命令兜底续跑 =====
//
// 主路径：本轮仍在运行时，Pi provider 用 keep-open + 结果回注自动续轮，结果与上下文都在同一会话内。
// 本段只兜底「运行已经结束、命令才结束」的情况（上一轮提前收束、命令跨轮等）。
// 用户主动停止的会话、已删除会话、正在运行的会话都不自动续跑，避免与主路径重复开跑。

const MAX_BACKGROUND_WAKE_PER_SESSION = 8
const backgroundWakeSessions = new Set<string>()
const backgroundWakeCounts = new Map<string, number>()
let backgroundWakeRegistered = false

/** 注册一次即可；重复调用幂等。 */
export function registerBackgroundCommandWake(): void {
  if (backgroundWakeRegistered) return
  backgroundWakeRegistered = true
  piBackgroundTaskManager.onDetachedResult((sessionId, task, output) => {
    writeDetachedBackgroundNotice(sessionId, `${task.command}\n退出码: ${task.exitCode ?? 'unknown'}\n${output}`, task.proferFileChanges, task.taskId)
  })
  piBackgroundTaskManager.onCommandCompleted((sessionId, task, output) => {
    if (task.kind === 'service') return
    writeDetachedBackgroundNotice(sessionId, `${task.command}\n退出码: ${task.exitCode ?? 'unknown'}\n${output}`, task.proferFileChanges, task.taskId)
    void wakeAgentAfterBackgroundCommand(sessionId, task, output)
  })
}

async function wakeAgentAfterBackgroundCommand(
  sessionId: string,
  task: BackgroundCommandSnapshot,
  output: string,
): Promise<void> {
  if (backgroundWakeSessions.has(sessionId)) return
  const meta = getAgentSessionMeta(sessionId)
  if (!meta?.channelId || meta.stoppedByUser) return
  if (classifyAgentHistory(meta.agentRuntime) !== 'pi') return
  // 运行仍活着：由 provider 的轮内续跑交付结果，这里再开一轮会双跑。
  if (isAgentSessionActive(sessionId)) return
  const rounds = backgroundWakeCounts.get(sessionId) ?? 0
  if (rounds >= MAX_BACKGROUND_WAKE_PER_SESSION) {
    console.warn(`[Agent 服务] 后台命令兜底续跑已达上限，停止自动续跑: ${sessionId}`)
    return
  }
  backgroundWakeSessions.add(sessionId)
  backgroundWakeCounts.set(sessionId, rounds + 1)
  try {
    await runAgentHeadless({
      sessionId,
      userMessage: buildBackgroundCommandResultPrompt([{ ...task, output }]),
      rawUserMessage: `后台命令已结束：${task.command}`,
      channelId: meta.channelId,
      ...(meta.modelId ? { modelId: meta.modelId } : {}),
      ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      agentRuntime: 'pi',
      initiator: 'external',
    }, {
      onError: error => console.warn(`[Agent 服务] 后台命令兜底续跑失败 (${sessionId}):`, error),
      onComplete: () => {},
      onTitleUpdated: () => {},
    })
  } catch (error) {
    // 并发拒绝、会话已删除、运行限制都是正常竞态，不打扰用户。
    console.warn(`[Agent 服务] 后台命令兜底续跑未执行 (${sessionId}):`, error)
  } finally {
    backgroundWakeSessions.delete(sessionId)
  }
}

registerBackgroundCommandWake()
