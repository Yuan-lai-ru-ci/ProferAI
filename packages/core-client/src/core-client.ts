import WebSocket from 'ws'
import { createPinnedCoreTransport } from './core-pinned-transport'
import { assertPiExecution, buildAgentSessionUiProjection, CHAT_IPC_CHANNELS, CORE_CHAT_REQUEST_OPERATIONS, hasWorkContract, WORK_CONTRACT_KEYS } from '@profer/shared'
import type { AgentWorkspace, ProjectWorkspaceOpenResult, TurnResourcePolicy } from '@profer/shared'
import type { AgentRuntimeQuery, RuntimeCredential } from '@profer/agent-runtime'

/** 已核实准入的回执；旧版服务不提供运行标识。 */
export interface CoreMessageReceipt {
  accepted: boolean
  sessionId: string
  runId?: string
  deduplicated?: boolean
}

/** 本轮宿主快照只经已鉴权请求传送，不写入持久化配置或事件。 */
export interface CoreMessageOptions extends TurnResourcePolicy {
  /** 用户消息幂等键。与 uuid 是同一业务身份；双写时内容必须一致。 */
  requestId?: string
  channelId?: string
  modelId?: string
  uuid?: string
  rawUserMessage?: string
  /** 渲染进程生成的流式开始时间戳；Core 原样回传终态，跨时钟也不影响竞态保护。 */
  startedAt?: number
  compactRequest?: boolean
  context?: AgentRuntimeQuery['context']
  credentials?: RuntimeCredential
}

export interface CoreChannel {
  id: string
  name: string
  provider: import('@profer/shared').ProviderType
  baseUrl?: string
  agentBaseUrl?: string
  credentialMode?: 'api-key' | 'oauth'
  apiProtocol?: 'responses' | 'chat-completions'
  models?: Array<{ id: string; name: string; enabled: boolean; context1m?: boolean }>
  enabled?: boolean
  agentRuntimes?: Array<'claude' | 'pi'>
  /** Core 权威 Chat 资格判定；远程配对 Core 脱敏 baseUrl 后由该字段给出结果。 */
  chatUnavailableReason?: import('@profer/shared').ChatUnavailableReason | null
}

export interface CoreSession {
  id: string
  title: string
  agentRuntime?: string
  channelId?: string
  modelId?: string
  workspaceId?: string
  presetId?: string
  presetReference?: import('@profer/shared').PresetReference
  permissionMode?: import('@profer/shared').ProferPermissionMode
  createdAt?: number
  updatedAt?: number
  [key: string]: unknown
}

export interface CoreAgentEvent {
  kind: string
  sessionId: string
  payload?: unknown
  [key: string]: unknown
}

export interface CoreChatEvent {
  kind: 'chat_event'
  conversationId: string
  channel: string
  payload: unknown
}

export interface CoreRecoverySnapshot {
  chat?: { conversations: import('@profer/shared').ConversationMeta[]; activeRuns: Array<{ conversationId: string; runId: string }> }
  deletionStatuses?: import('@profer/shared').AgentSessionDeletionStatusPayload[]
  tombstones?: Array<{ sessionId: string; revision: number }>
  sessions: CoreSession[]
  goals: import('@profer/shared').AgentGoalState[]
  automations: import('@profer/shared').Automation[]
  delegations: Array<Record<string, unknown>>
  pending: Array<{ sessionId: string; permissions: import('@profer/shared').PermissionRequest[]; askUsers: import('@profer/shared').AskUserRequest[]; exitPlans: import('@profer/shared').ExitPlanModeRequest[] }>
  runs?: import('@profer/agent-runtime').AgentRun[]
  cursor: string
}
export interface CoreRecoveryResult {
  requiresSnapshot: boolean
  latestEventId: string
  replayed: number
  snapshot?: CoreRecoverySnapshot
}

export interface CoreClientOptions {
  baseUrl: string
  token: string
  /** 仅配对连接使用；高级 HTTPS 入口继续使用系统 CA。 */
  identityPin?: string
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  webSocketFactory?: (url: string, options: { headers: Record<string, string>; protocols: string[] }) => CoreWebSocket
  reconnect?: boolean
  reconnectDelayMs?: number
  onChatEvent?: (event: CoreChatEvent) => void
  onEvent?: (event: CoreAgentEvent) => void
  onAutomationEvent?: (payload: unknown) => void
  onWorkspaceEvent?: () => void
  onPlanningEvent?: (payload: unknown) => void
  onSnapshot?: (snapshot: CoreRecoverySnapshot) => void
  onChatSnapshot?: (chat: CoreRecoverySnapshot['chat']) => void
  recoverEvents?: boolean
  /** 候选线路先验证连接，提交后再启用现有事件流。 */
  deferEventRecovery?: boolean
  onStatus?: (status: CoreConnectionStatus) => void
}

export type CoreConnectionStatus = 'connecting' | 'open' | 'closed' | 'error'

export const REMOTE_STOP_TIMEOUT_MS = 30_000

export function createRemoteStopTimeoutSignal(timeoutMs = REMOTE_STOP_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(timeoutMs)
}


export interface CoreWebSocket {
  readyState: number
  onopen: (() => void) | null
  onerror: ((error: unknown) => void) | null
  onclose: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  send(data: string): void
  close(): void
}

export interface CoreHostIncomingRequest {
  coreId: string
  sessionId: string
  runId: string
  requestId: string
  operation: string
  payload: unknown
}
export type CoreHostOutgoingResponse = Pick<CoreHostIncomingRequest, 'coreId' | 'sessionId' | 'runId' | 'requestId'> & ({ ok: true; value: unknown } | { ok: false; error: string })

export class CoreClientError extends Error {
  readonly status?: number
  readonly code?: string
  readonly disposition?: 'rejected' | 'unknown' | 'not_sent' | 'sent_unknown'

  constructor(message: string, options?: { status?: number; code?: string; disposition?: 'rejected' | 'unknown' | 'not_sent' | 'sent_unknown' }) {
    super(message)
    this.name = 'CoreClientError'
    this.status = options?.status
    this.code = options?.code
    this.disposition = options?.disposition
  }
}

const OPEN = 1

function normalizeBaseUrl(value: string): string {
  const base = value.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) throw new CoreClientError('Core 地址必须使用 http 或 https')
  return base
}

function parseResponseBody(text: string): unknown {
  if (!text.trim()) return undefined
  try { return JSON.parse(text) as unknown } catch { return text }
}

/**
 * 连接建立阶段的本机网络错误。这类错误发生在请求字节发出之前，重试不会重复写副作用；
 * macOS 在 socket/mbuf 瞬时紧张时会对 127.0.0.1 返回 EADDRNOTAVAIL/ENOBUFS。
 */
const RETRYABLE_TRANSPORT_CODES = new Set([
  'EADDRNOTAVAIL', 'ENOBUFS', 'ECONNREFUSED', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH',
])

/** 超过该耗时的 Core 请求打一条日志；用真实调用名定位“按钮转一会”的来源。 */
const SLOW_CORE_REQUEST_MS = 100

function transportErrorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  const visit = (value: unknown): string | undefined => {
    if (!value || typeof value !== 'object' || seen.has(value)) return undefined
    seen.add(value)
    const record = value as { code?: unknown; cause?: unknown; errors?: unknown }
    if (typeof record.code === 'string') return record.code
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        const code = visit(item)
        if (code) return code
      }
    }
    return visit(record.cause)
  }
  return visit(error)
}

function wsUrlFromHttp(baseUrl: string): string {
  return `${baseUrl.replace(/^http/i, 'ws')}/ws`
}

export class CoreClient {
  private readonly baseUrl: string
  private readonly token: string
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
  private readonly webSocketFactory: (url: string, options: { headers: Record<string, string>; protocols: string[] }) => CoreWebSocket
  private readonly reconnect: boolean
  private readonly reconnectDelayMs: number
  private readonly onChatEvent?: (event: CoreChatEvent) => void
  private readonly chatEventListeners = new Set<(event: CoreChatEvent) => void>()
  private readonly onEvent?: (event: CoreAgentEvent) => void
  private readonly onAutomationEvent?: (payload: unknown) => void
  private readonly onWorkspaceEvent?: () => void
  private readonly onPlanningEvent?: (payload: unknown) => void
  private readonly onSnapshot?: (snapshot: CoreRecoverySnapshot) => void
  private readonly onChatSnapshot?: CoreClientOptions['onChatSnapshot']
  private readonly chatSnapshotListeners = new Set<NonNullable<CoreClientOptions['onChatSnapshot']>>()
  private readonly recoverEvents: boolean
  private readonly deferEventRecovery: boolean
  private eventFlowActive = false
  private connecting?: Promise<void>
  private recovery?: Promise<void>
  private eventCursor: string | null = null
  private bufferedEvents: Record<string, unknown>[] | undefined
  private readonly onStatus?: (status: CoreConnectionStatus) => void
  private readonly statusListeners = new Set<(status: CoreConnectionStatus) => void>()
  private status: CoreConnectionStatus = 'closed'
  private readonly snapshotListeners = new Set<(snapshot: CoreRecoverySnapshot) => void>()
  private readonly automationEventListeners = new Set<(payload: unknown) => void>()
  private readonly workspaceEventListeners = new Set<() => void>()
  private latestSnapshot?: CoreRecoverySnapshot
  private latestChatSnapshot?: CoreRecoverySnapshot['chat']
  private readonly planningEventListeners = new Set<(payload: unknown) => void>()
  private readonly eventListeners = new Set<(event: CoreAgentEvent) => void>()
  private readonly pendingCommands = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private socket: CoreWebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private closedByUser = false
  private readonly hostSessionIds = new Set<string>()
  private hostRegistration?: Promise<unknown>
  private cancelHandshake?: (error: Error) => void
  private latencyProbe?: { promise: Promise<number>; finish: (error?: Error) => void }
  private waitingPong = false
  private readonly hostCalls = new Set<Promise<void>>()
  private readonly closeTransport?: () => void
  private hostRequestHandler?: (request: CoreHostIncomingRequest) => Promise<CoreHostOutgoingResponse>

  constructor(options: CoreClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl)
    this.token = options.token
    if (!this.token.trim()) throw new CoreClientError('Core token 不能为空')
    const pairedTransport = options.identityPin ? createPinnedCoreTransport(this.baseUrl, options.identityPin) : undefined
    this.closeTransport = pairedTransport?.close
    this.fetchImpl = options.fetchImpl ?? pairedTransport?.fetchImpl ?? ((input, init) => fetch(input, init))
    this.webSocketFactory = options.webSocketFactory ?? pairedTransport?.webSocketFactory ?? ((url, connectionOptions) => new WebSocket(url, connectionOptions.protocols, { headers: connectionOptions.headers }) as unknown as CoreWebSocket)
    this.reconnect = options.reconnect ?? true
    this.reconnectDelayMs = options.reconnectDelayMs ?? 500
    this.onChatEvent = options.onChatEvent
    this.onEvent = options.onEvent
    this.onAutomationEvent = options.onAutomationEvent
    this.onWorkspaceEvent = options.onWorkspaceEvent
    this.onPlanningEvent = options.onPlanningEvent
    this.onSnapshot = options.onSnapshot
    this.onChatSnapshot = options.onChatSnapshot
    this.recoverEvents = options.recoverEvents ?? false
    this.deferEventRecovery = options.deferEventRecovery ?? false
    this.onStatus = options.onStatus
  }

  setHostRequestHandler(handler: (request: CoreHostIncomingRequest) => Promise<CoreHostOutgoingResponse>): void {
    this.hostRequestHandler = handler
    const socket = this.socket
    if (socket?.readyState === OPEN) {
      this.hostRegistration = this.sendOnSocket(socket, { type: 'register_desktop_host', sessionIds: [...this.hostSessionIds] })
      void this.hostRegistration.catch(error => console.error('[Core] 桌面宿主注册失败:', error))
    }
  }

  async health(): Promise<{ status: string; service: string; version: string }> {
    return this.request('/health', { auth: false }) as Promise<{ status: string; service: string; version: string }>
  }

  async identity(timeoutMs?: number): Promise<{ protocolVersion: number; coreId: string; version: string; capabilities: string[]; platform?: string; osId?: string }> {
    return this.request('/identity', { timeoutMs }) as Promise<{ protocolVersion: number; coreId: string; version: string; capabilities: string[]; platform?: string; osId?: string }>
  }

  async connectionState(): Promise<import('@profer/shared').CoreConnectionState> {
    return this.request('/connection/state', { timeoutMs: 5_000 }) as Promise<import('@profer/shared').CoreConnectionState>
  }

  async setSharing(enabled: boolean): Promise<import('@profer/shared').CoreConnectionState> {
    return this.request('/connection/sharing', { method: 'PUT', body: { enabled }, timeoutMs: 10_000 }) as Promise<import('@profer/shared').CoreConnectionState>
  }

  async createInvitation(input: { addresses?: string[]; name?: string; ttlSeconds?: number; bindingTtlSeconds?: number } = {}): Promise<import('@profer/shared').CoreConnectionInvitation> {
    return this.request('/connection/invitations', { method: 'POST', body: input, timeoutMs: 5_000 }) as Promise<import('@profer/shared').CoreConnectionInvitation>
  }

  async revokeBinding(bindingId: string): Promise<void> {
    await this.request(`/connection/bindings/${encodeURIComponent(bindingId)}`, { method: 'DELETE', timeoutMs: 5_000 })
  }

  /** Core 的文件浏览起点；仅非本机内核的选择器使用。 */
  async getFileSystemOverview(): Promise<import('@profer/shared').CoreFsOverview> {
    return this.request('/fs/roots') as Promise<import('@profer/shared').CoreFsOverview>
  }

  async listDirectories(path: string, includeFiles = false): Promise<import('@profer/shared').CoreDirectoryListing> {
    return this.request(`/fs/entries?path=${encodeURIComponent(path)}${includeFiles ? '&includeFiles=1' : ''}`) as Promise<import('@profer/shared').CoreDirectoryListing>
  }

  /** 系统文件操作：rename/move/copy/trash/preview。 */
  async fileOp(input: import('@profer/shared').CoreFsOpInput): Promise<{ path: string } | import('@profer/shared').CoreFilePreview | null> {
    if (input.op === 'rename') return this.request('/fs/rename', { method: 'POST', body: { path: input.path, name: input.name ?? '' } }) as Promise<{ path: string }>
    if (input.op === 'move') return this.request('/fs/move', { method: 'POST', body: { path: input.path, toDir: input.toDir ?? '', overwrite: input.overwrite === true } }) as Promise<{ path: string }>
    if (input.op === 'copy') return this.request('/fs/copy', { method: 'POST', body: { path: input.path, toDir: input.toDir ?? '', overwrite: input.overwrite === true } }) as Promise<{ path: string }>
    if (input.op === 'trash') return this.request('/fs/trash', { method: 'POST', body: { path: input.path } }) as Promise<{ path: string }>
    try {
      return await this.request(`/fs/preview?path=${encodeURIComponent(input.path)}`) as import('@profer/shared').CoreFilePreview
    } catch (error) {
      if (error instanceof CoreClientError && error.status === 415) return null
      throw error
    }
  }

  /** 会话授权范围内的文件操作。 */
  async sessionFileOp(input: import('@profer/shared').CoreSessionFsOpInput): Promise<{ path: string } | import('@profer/shared').CoreFilePreview | null> {
    const base = `/sessions/${encodeURIComponent(input.sessionId)}/files`
    if (input.op === 'rename') return this.request(`${base}/rename`, { method: 'POST', body: { path: input.path, name: input.name ?? '' } }) as Promise<{ path: string }>
    if (input.op === 'move') return this.request(`${base}/move`, { method: 'POST', body: { path: input.path, toDir: input.toDir ?? '', overwrite: input.overwrite === true } }) as Promise<{ path: string }>
    if (input.op === 'copy') return this.request(`${base}/copy`, { method: 'POST', body: { path: input.path, toDir: input.toDir ?? '', overwrite: input.overwrite === true } }) as Promise<{ path: string }>
    if (input.op === 'trash') return this.request(`${base}/trash`, { method: 'POST', body: { path: input.path } }) as Promise<{ path: string }>
    try {
      return await this.request(`${base}/preview?path=${encodeURIComponent(input.path)}`) as import('@profer/shared').CoreFilePreview
    } catch (error) {
      if (error instanceof CoreClientError && error.status === 415) return null
      throw error
    }
  }

  async probeDirectory(path: string): Promise<import('@profer/shared').CoreDirectoryProbe> {
    return this.request(`/fs/probe?path=${encodeURIComponent(path)}`) as Promise<import('@profer/shared').CoreDirectoryProbe>
  }

  async planProject(input: { basePath: string; projectName?: string }): Promise<import('@profer/shared').CoreProjectPlan> {
    return this.request('/fs/plan', { method: 'POST', body: input }) as Promise<import('@profer/shared').CoreProjectPlan>
  }

  async createDirectory(path: string): Promise<{ path: string }> {
    return this.request('/fs/dirs', { method: 'POST', body: { path } }) as Promise<{ path: string }>
  }

  async getSessionFileRoots(sessionId: string): Promise<import('@profer/shared').CoreSessionFileRoots> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/files/roots`) as Promise<import('@profer/shared').CoreSessionFileRoots>
  }

  async listSessionDirectory(sessionId: string, dirPath: string): Promise<import('@profer/shared').CoreFsEntry[]> {
    const body = await this.request(`/sessions/${encodeURIComponent(sessionId)}/files/entries?path=${encodeURIComponent(dirPath)}`) as { entries?: import('@profer/shared').CoreFsEntry[] }
    return body.entries ?? []
  }

  async listChannels(): Promise<CoreChannel[]> {
    const body = await this.request('/channels', { timeoutMs: 15_000 }) as { channels?: CoreChannel[] }
    return body.channels ?? []
  }

  async createChannel(input: import('@profer/shared').ChannelCreateInput): Promise<CoreChannel> {
    return this.request('/channels', { method: 'POST', body: input }) as Promise<CoreChannel>
  }

  async updateChannel(id: string, input: import('@profer/shared').ChannelUpdateInput): Promise<CoreChannel> {
    return this.request(`/channels/${encodeURIComponent(id)}`, { method: 'PATCH', body: input }) as Promise<CoreChannel>
  }

  /** 桌面完成浏览器 OAuth 后把凭据写回所属 Core；仅 owner 连接可用。 */
  async writeChannelOAuth(input: {
    provider: 'xai' | 'openai-codex'
    channelId?: string
    channel?: unknown
    credentials: unknown
  }, assertCurrent?: () => void): Promise<CoreChannel> {
    return this.request('/channels/oauth', { method: 'POST', body: input, assertCurrent, redirect: 'error' }) as Promise<CoreChannel>
  }

  async deleteChannel(id: string): Promise<void> {
    await this.request(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  async fetchChannelModels(input: import('@profer/shared').FetchModelsInput): Promise<import('@profer/shared').FetchModelsResult> {
    return this.request('/channels/discover', { method: 'POST', body: input }) as Promise<import('@profer/shared').FetchModelsResult>
  }

  async testChannel(input: import('@profer/shared').FetchModelsInput): Promise<import('@profer/shared').ChannelTestResult> {
    return this.request('/channels/test', { method: 'POST', body: input }) as Promise<import('@profer/shared').ChannelTestResult>
  }

  async listWorkspaces(): Promise<AgentWorkspace[]> {
    const body = await this.request('/workspaces', { timeoutMs: 15_000 }) as { workspaces?: AgentWorkspace[] }
    return body.workspaces ?? []
  }

  async getGlobalExecutionPreferences(): Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot> {
    return this.request('/execution-preferences') as Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot>
  }

  async updateGlobalExecutionPreferences(preferences: import('@profer/shared').ExecutionPreferences, expectedUpdatedAt: number): Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot> {
    return this.request('/execution-preferences', { method: 'PUT', body: { preferences, expectedUpdatedAt } }) as Promise<import('@profer/shared').GlobalExecutionPreferencesSnapshot>
  }

  async updateWorkspace(id: string, updates: import('@profer/shared').AgentWorkspaceUpdate): Promise<AgentWorkspace> {
    return this.request(`/workspaces/${encodeURIComponent(id)}`, { method: 'PATCH', body: updates }) as Promise<AgentWorkspace>
  }

  async reorderWorkspaces(orderedIds: string[]): Promise<AgentWorkspace[]> {
    const result = await this.request('/workspaces/reorder', { method: 'POST', body: { orderedIds } }) as { workspaces: AgentWorkspace[] }
    return result.workspaces
  }

  async relocateProjectWorkspace(input: { id: string; rootPath: string }): Promise<ProjectWorkspaceOpenResult> {
    return await this.request('/workspaces/projects/relocate', { method: 'POST', body: input }) as ProjectWorkspaceOpenResult
  }

  async removeProjectWorkspace(id: string): Promise<void> {
    // 专用解绑路径禁止旧 Core 将 managed 工作区误当普通删除。
    await this.request(`/workspaces/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  async deleteWorkspace(id: string): Promise<void> {
    await this.request(`/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  async createManagedWorkspace(name: string): Promise<AgentWorkspace> {
    return this.request('/workspaces', { method: 'POST', body: { name } }) as Promise<AgentWorkspace>
  }

  async bindProjectWorkspace(input: { rootPath: string; name?: string; open?: boolean }): Promise<ProjectWorkspaceOpenResult> {
    return this.request('/workspaces/projects', { method: 'POST', body: input }) as Promise<ProjectWorkspaceOpenResult>
  }

  async listSessions(options: { includeArchived?: boolean } = {}): Promise<CoreSession[]> {
    const suffix = options.includeArchived === false ? '?includeArchived=0' : ''
    const body = await this.request(`/sessions${suffix}`, { timeoutMs: 15_000 }) as { sessions?: CoreSession[] }
    return body.sessions ?? []
  }

  /**
   * 把调用方带来的渠道/模型收敛到本 Core 的真实目录。
   *
   * 桌面持久化的默认渠道属于桌面自有目录；远程 Core 与独立本机 Core 的渠道 ID
   * 与桌面不同，Core 对显式无效选择会直接拒绝（“Core没有可用的所属渠道，或所选
   * 渠道不支持当前runtime”）。不存在的选择降级为交给 Core 自己的默认值，
   * 避免切换内核后新建会话必然失败；目录读取失败时不改动调用方的显式选择。
   */
  private async resolveCreateSelection(channelId?: string, modelId?: string): Promise<{ channelId?: string; modelId?: string }> {
    if (!channelId) return { channelId: undefined, modelId: undefined }
    const channels = await this.listChannels().catch(() => null)
    // 目录读不到时保留调用方的显式选择，交给 Core 做权威判定。
    if (!channels) return { channelId, modelId }
    const channel = channels.find(item => item.id === channelId && item.enabled !== false)
    if (!channel) return { channelId: undefined, modelId: undefined }
    const model = modelId && channel.models?.some(item => item.id === modelId && item.enabled) ? modelId : undefined
    return { channelId: channel.id, modelId: model }
  }

  async ensureProjectDraftSession(input: { workspaceId: string; channelId?: string; modelId?: string; useCoreDefaults?: boolean }): Promise<CoreSession> {
    // 旧 Core 不提供原子草稿语义时明确失败，不改用普通 create 或桌面写入。
    const selection = await this.resolveCreateSelection(input.channelId, input.modelId)
    return await this.request(input.useCoreDefaults ? '/project-draft-sessions/configured' : '/project-draft-sessions', { method: 'POST', body: { ...input, channelId: selection.channelId, modelId: selection.modelId } }) as CoreSession
  }

  async ensureWorkspaceSession(input: { workspaceId: string; channelId?: string; modelId?: string }): Promise<CoreSession> {
    const selection = await this.resolveCreateSelection(input.channelId, input.modelId)
    try {
      return await this.request('/workspace-sessions', { method: 'POST', body: { ...input, channelId: selection.channelId, modelId: selection.modelId } }) as CoreSession
    } catch (error) {
      if (!(error instanceof CoreClientError) || error.status !== 404 || (error.code ?? error.message) !== 'not_found') throw error

      // 旧版 Core 没有原子 ensure 接口时，兼容其 sessions API；新版本始终走原子接口。
      const existing = (await this.listSessions()).find(session => session.workspaceId === input.workspaceId)
      if (existing) return existing
      throw this.legacyWorkspaceUnsupportedError()
    }
  }

  async createSession(input?: { strictSelection?: boolean; useCoreDefaults?: boolean; title?: string; runtime?: 'pi'; channelId?: string; modelId?: string; workspaceId?: string; presetId?: string; presetReference?: import('@profer/shared').PresetReference; permissionMode?: import('@profer/shared').ProferPermissionMode }): Promise<CoreSession> {
    // 新请求按需显式 Pi：兼容不认识缺省 pi 的旧 Core；外部旧引擎/未知值在发请求前拒绝。
    if (input?.runtime !== undefined) assertPiExecution(input.runtime)
    const selection = input?.strictSelection ? { channelId: input.channelId, modelId: input.modelId }
      : input ? await this.resolveCreateSelection(input.channelId, input.modelId) : { channelId: undefined, modelId: undefined }
    const body = input ? { ...input, strictSelection: undefined, runtime: input.runtime ?? 'pi', channelId: selection.channelId, modelId: selection.modelId } : { runtime: 'pi' }
    try {
      return await this.request(input?.useCoreDefaults ? '/sessions/configured' : '/sessions', { method: 'POST', body }) as CoreSession
    } catch (error) {
      if (!(error instanceof CoreClientError) || error.status !== 404 || (error.code ?? error.message) !== 'not_found') throw error
      if (input?.workspaceId || input?.useCoreDefaults) throw this.legacyWorkspaceUnsupportedError()
      return await this.sendCommand({ type: 'create_session', ...body }) as CoreSession
    }
  }

  private legacyWorkspaceUnsupportedError(): CoreClientError {
    return new CoreClientError('远程 Core 版本过旧，无法在指定工作区创建会话。请更新服务器上的 Profer Core 后重试。', { status: 404, code: 'core_version_unsupported' })
  }

  private async sendCommand(command: Record<string, unknown>, nativePreflight?: { assertCurrent?: () => void }): Promise<unknown> {
    nativePreflight?.assertCurrent?.()
    const connecting = this.connect()
    const connectingSocket = this.socket
    await connecting
    const socket = this.socket
    if (!socket || socket.readyState !== OPEN) throw new CoreClientError('远程 Core WebSocket 未连接')
    if (this.recovery && command.type !== 'resume_agent_events') await this.recovery
    if (nativePreflight) {
      // 恢复完成可能已推进路由代际；最后一次 await 后验路由与原 socket，不重试写入。
      nativePreflight.assertCurrent?.()
      if (socket !== connectingSocket || this.socket !== socket || socket.readyState !== OPEN) throw new CoreClientError('Core 连接已变化，未发送会话操作')
    }
    return this.sendOnSocket(socket, command)
  }

  private sendOnSocket(socket: CoreWebSocket, command: Record<string, unknown>): Promise<unknown> {
    const commandId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId)
        reject(new CoreClientError('远程 Core 命令超时'))
      }, 15_000)
      this.pendingCommands.set(commandId, { resolve, reject, timer })
      socket.send(JSON.stringify({ ...command, _cmdId: commandId }))
    })
  }

  /** 发送前连接事件流；connect/recovery异步等待后必须重新核对调用目标。 */
  async domainOperation<T>(operation: string, args: unknown[], assertCurrent?: () => void, profilePassword?: string): Promise<T> {
    const body = { operation, args, ...(profilePassword !== undefined ? { profilePassword } : {}) }
    const response = await this.request('/domain/operations', { method: 'POST', body, assertCurrent }) as { result: T }
    return response.result
  }

  /** 用户档案访问密码状态；`owner` 表示当前连接是否有权设置/清除密码。 */
  async getProfileAccessState(): Promise<{ configured: boolean; updatedAt?: number; owner: boolean }> {
    return await this.request('/profile/access') as { configured: boolean; updatedAt?: number; owner: boolean }
  }

  /** 设置或清除用户档案访问密码（传 null 清除）；仅 owner 连接可用。 */
  async setProfileAccessPassword(password: string | null): Promise<{ configured: boolean; updatedAt?: number }> {
    return await this.request('/profile/access', { method: 'POST', body: { password } }) as { configured: boolean; updatedAt?: number }
  }

  async chatOperation<T>(operation: string, args: unknown[] = [], assertCurrent?: () => void): Promise<T> {
    const submit = operation === CORE_CHAT_REQUEST_OPERATIONS.SUBMIT
    try {
      assertCurrent?.()
      if (operation === CHAT_IPC_CHANNELS.SEND_MESSAGE || submit) await this.connect()
      assertCurrent?.()
    } catch (error) {
      if (submit) throw new CoreClientError('未发送Chat请求：Core连接或目标已变化', { disposition: 'rejected' })
      throw error
    }
    const body = await this.request('/chat/operations', { method: 'POST', body: { operation, args }, timeoutMs: submit || operation === CORE_CHAT_REQUEST_OPERATIONS.STATUS || operation === CHAT_IPC_CHANNELS.STOP_GENERATION ? 20_000 : undefined }) as { result: T }
    // The durable receipt belongs to the original target even if selection changed in flight.
    if (!submit) assertCurrent?.()
    return body.result
  }

  /** open 仅在事件恢复完成后发布；注入现有 client 时可据此区分握手与可用连接。 */
  get connectionStatus(): CoreConnectionStatus { return this.status }

  addStatusListener(listener: (status: CoreConnectionStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => { this.statusListeners.delete(listener) }
  }

  private emitStatus(status: CoreConnectionStatus): void {
    this.status = status
    // 状态观察者不能中断握手收尾、其它订阅者或自动重连；日志不携带异常/凭据。
    const notify = (listener: (status: CoreConnectionStatus) => void): void => {
      try { listener(status) } catch { console.warn('[Core] 连接状态订阅回调失败，已隔离') }
    }
    if (this.onStatus) notify(this.onStatus)
    for (const listener of this.statusListeners) notify(listener)
  }

  addChatEventListener(listener: (event: CoreChatEvent) => void): () => void {
    this.chatEventListeners.add(listener)
    return () => this.chatEventListeners.delete(listener)
  }

  private accountEventListeners = new Set<() => void>()
  addAccountEventListener(listener: () => void): () => void { this.accountEventListeners.add(listener); return () => this.accountEventListeners.delete(listener) }
  private emitAccountEvent(): void { for (const listener of this.accountEventListeners) listener() }

  async accountOperation<T>(operation: string, args: unknown[] = []): Promise<T> {
    const body = await this.request('/account/operations', { method: 'POST', body: { operation, args } }) as { result: T }
    if (['login', 'register', 'logout', 'refresh', 'revokeDevice'].includes(operation)) this.emitAccountEvent()
    return body.result
  }

  async resourceOperation<T>(operation: string, args: unknown[] = []): Promise<T> {
    // 资源读取不能无限挂起：页面停在“正在加载预设”通常就是这里没有硬顶。
    const body = await this.request('/resources/operations', { method: 'POST', body: { operation, args }, timeoutMs: 15_000 }) as { result: T }
    return body.result
  }

  async planningOperation<T>(operation: string, args: unknown[] = []): Promise<T> {
    const body = await this.request('/planning/operations', { method: 'POST', body: { operation, args } }) as { result: T }
    return body.result
  }

  async respondPermission(input: { sessionId: string; requestId: string; runId?: string; behavior: 'allow' | 'deny'; alwaysAllow?: boolean }): Promise<boolean> {
    return await this.sendCommand({ type: 'respond_permission', ...input }) as boolean
  }

  async listPendingRequests(sessionId: string): Promise<import('@profer/shared').PendingRequestsSnapshot> {
    return await this.sendCommand({ type: 'list_pending_requests', sessionId }) as import('@profer/shared').PendingRequestsSnapshot
  }

  /** 一次聚合查询全部待处理请求；逐会话查询会对每个会话各跑一次 WS 往返。 */
  async listAllPendingRequests(): Promise<import('@profer/shared').PendingRequestsSnapshot> {
    try {
      return await this.sendCommand({ type: 'pending_requests' }) as import('@profer/shared').PendingRequestsSnapshot
    } catch (error) {
      // 旧版 Core 没有聚合命令；保持兼容时退回逐会话查询。
      if (!(error instanceof CoreClientError) || !/unsupported command/.test(error.message)) throw error
      const sessions = await this.listSessions()
      const snapshots = await Promise.all(sessions.map(session => this.listPendingRequests(session.id)))
      return {
        permissions: snapshots.flatMap(snapshot => snapshot.permissions),
        askUsers: snapshots.flatMap(snapshot => snapshot.askUsers),
        exitPlans: snapshots.flatMap(snapshot => snapshot.exitPlans),
        goalProposals: snapshots.flatMap(snapshot => snapshot.goalProposals ?? []),
      }
    }
  }

  async nativeSnapshot(sessionId: string, since?: string, assertCurrent?: () => void): Promise<import('./core-native-routing').CoreNativeSnapshot> {
    return await this.sendCommand({ type: 'native_snapshot', sessionId, since }, { assertCurrent }) as import('./core-native-routing').CoreNativeSnapshot
  }

  async getContextUsageSnapshot(sessionId: string, assertCurrent?: () => void): Promise<import('@profer/shared').AgentContextUsageSnapshot | null> {
    return this.nativeOperation(sessionId, 'context_usage', {}, assertCurrent)
  }

  async nativeOperation<T>(sessionId: string, operation: string, input: Record<string, unknown> = {}, assertCurrent?: () => void): Promise<T> {
    return await this.sendCommand({ type: 'native_operation', sessionId, operation, input }, { assertCurrent }) as T
  }

  async automationRequest<T>(operation: string, input: Record<string, unknown> = {}): Promise<T> {
    return await this.sendCommand({ type: `automation_${operation}`, ...input }) as T
  }

  async syncDesktopChannels(channels: Array<CoreChannel & { apiKey: string; codexOAuthCredentials?: unknown; xaiOAuthCredentials?: unknown }>): Promise<void> {
    await this.sendCommand({ type: 'desktop_channels_snapshot', channels })
  }

  async delegationRequest<T>(sessionId: string, operation: string, input: Record<string, unknown> = {}, operationId = crypto.randomUUID()): Promise<T> {
    return await this.sendCommand({ type: 'delegation_operation', sessionId, operation, input, operationId }) as T
  }

  async restoreState(cursor: string | null = null): Promise<CoreRecoveryResult> {
    return await this.sendCommand({ type: 'resume_agent_events', cursor }) as CoreRecoveryResult
  }

  async goalRequest<T>(operation: string, input: Record<string, unknown> = {}): Promise<T> {
    return await this.sendCommand({ type: `goal_${operation}`, ...input }) as T
  }

  async startGoal(input: { sessionId: string; goal: string; limits?: import('@profer/shared').AgentGoalLimits; contract?: import('@profer/shared').AgentGoalContract }): Promise<import('@profer/shared').AgentGoalState> { return await this.sendCommand({ type: 'goal_start', ...input }) as import('@profer/shared').AgentGoalState }
  async listGoals(sessionId?: string): Promise<import('@profer/shared').AgentGoalState[]> { return await this.sendCommand({ type: 'goal_list', ...(sessionId ? { sessionId } : {}) }) as import('@profer/shared').AgentGoalState[] }
  async goalControl(type: 'goal_pause' | 'goal_resume' | 'goal_stop', goalId: string): Promise<import('@profer/shared').AgentGoalState> { return await this.sendCommand({ type, goalId }) as import('@profer/shared').AgentGoalState }

  async respondExitPlan(input: import('@profer/shared').ExitPlanModeResponse & { sessionId: string }): Promise<boolean> {
    return await this.sendCommand({ type: 'respond_exit_plan_mode', ...input }) as boolean
  }

  async respondAskUser(input: { sessionId: string; requestId: string; runId?: string; answers: Record<string, string> }): Promise<boolean> {
    return await this.sendCommand({ type: 'respond_ask_user', ...input }) as boolean
  }

  async listPendingPermissions(sessionId: string): Promise<import('@profer/shared').PermissionRequest[]> {
    return await this.sendCommand({ type: 'list_pending_permissions', sessionId }) as import('@profer/shared').PermissionRequest[]
  }

  async updateSessionMeta(sessionId: string, patch: { channelId?: string; modelId?: string; presetId?: string; presetReference?: import('@profer/shared').PresetReference; permissionMode?: import('@profer/shared').ProferPermissionMode; agentRuntime?: 'pi'; codexFastMode?: boolean; openAIThinkingLevel?: import('@profer/shared').AgentThinkingLevel | null; agentEffort?: import('@profer/shared').AgentEffort | null; title?: string; expectedRevision?: number }): Promise<CoreSession> {
    // 引擎已不可改：只允许显式 Pi 幂等声明（旧 Core 可能把缺省归一成 claude），旧引擎/未知值在发送前拒绝。
    if (patch.agentRuntime !== undefined) assertPiExecution(patch.agentRuntime)
    return this.request(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: patch }) as Promise<CoreSession>
  }

  async deleteSession(sessionId: string, assertCurrent?: () => void): Promise<{ requestId: string; sessionIds: string[] }> {
    return await this.sendCommand({ type: 'delete_session', sessionId }, { assertCurrent }) as { requestId: string; sessionIds: string[] }
  }

  async importLegacyDeletion(input: { sourceRequestId: string; sessionId: string; sessionIds: string[]; workspaceId?: string; requestedAt?: number; reason?: 'user' | 'workspace' | 'resume' }): Promise<{ requestId: string; sessionIds: string[] }> {
    return await this.sendCommand({ type: 'import_legacy_deletion', ...input }) as { requestId: string; sessionIds: string[] }
  }

  async applySessionUiAction(sessionId: string, action: import('@profer/shared').AgentSessionUiAction, expectedRevision?: number): Promise<CoreSession> {
    return await this.sendCommand({ type: 'session_ui_action', sessionId, action, expectedRevision }) as CoreSession
  }

  async getWorkPolicy(sessionId: string, assertCurrent: () => void): Promise<import('@profer/shared').WorkPolicySummary | null> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/work-policy`, { assertCurrent }) as import('@profer/shared').WorkPolicySummary | null
  }

  async getSessionDetail(sessionId: string): Promise<{ session: CoreSession; active: boolean }> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/detail`) as { session: CoreSession; active: boolean }
  }

  async stopAgent(sessionId: string, runId?: string): Promise<{ stopped: boolean; sessionId: string }> {
    return await this.sendCommand({ type: 'stop_agent', sessionId, runId }) as { stopped: boolean; sessionId: string }
  }

  async saveAttachment(sessionId: string, filename: string, base64: string): Promise<{ filename: string; path: string; size: number }> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/attachments`, { method: 'POST', body: { filename, base64 } }) as { filename: string; path: string; size: number }
  }

  /** 会话文件区导入：直接写会话工作台根目录，不再是消息附件的上传批次目录。 */
  async importSessionFile(sessionId: string, filename: string, base64: string): Promise<{ filename: string; path: string; size: number }> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/files/import`, { method: 'POST', body: { filename, base64 } }) as { filename: string; path: string; size: number }
  }

  async searchFiles(sessionId: string, query: string, limit?: number): Promise<import('@profer/shared').FileSearchResult> {
    const params = new URLSearchParams({ query, ...(limit !== undefined ? { limit: String(limit) } : {}) })
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/files/search?${params}`) as Promise<import('@profer/shared').FileSearchResult>
  }

  async readFile(sessionId: string, filePath: string): Promise<{ resolvedPath: string; base64: string; mime: string; version: { revision: string; mtimeMs: number; size: number; hash: string } }> {
    return await this.request(`/sessions/${encodeURIComponent(sessionId)}/files/read?path=${encodeURIComponent(filePath)}`) as { resolvedPath: string; base64: string; mime: string; version: { revision: string; mtimeMs: number; size: number; hash: string } }
  }

  async getMessagePage(sessionId: string, input: import('@profer/shared').CoreMessagePageInput = {}, assertCurrent?: () => void): Promise<import('@profer/shared').CoreMessagePage> {
    const query = new URLSearchParams()
    if (input.tail !== undefined) query.set('tail', String(input.tail))
    if (input.turns !== undefined) query.set('turns', String(input.turns))
    if (input.before !== undefined) query.set('before', String(input.before))
    const suffix = query.size ? `?${query}` : ''
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/messages/page${suffix}`, { assertCurrent }) as Promise<import('@profer/shared').CoreMessagePage>
  }

  async resolveMessagePayload(sessionId: string, input: import('@profer/shared').CoreMessagePayloadInput, assertCurrent?: () => void): Promise<import('@profer/shared').CoreMessagePayload> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/messages/payload`, {
      method: 'POST', body: { messageUuid: input.messageUuid, expectedRevision: input.expectedRevision }, assertCurrent,
    }) as Promise<import('@profer/shared').CoreMessagePayload>
  }

  async getMessages(sessionId: string): Promise<readonly unknown[]> {
    const body = await this.request(`/sessions/${encodeURIComponent(sessionId)}/messages`) as { messages?: readonly unknown[] }
    return body.messages ?? []
  }

  async sendMessage(sessionId: string, prompt: string, options: CoreMessageOptions = {}, assertCurrent: () => void = () => {},
    beforeSend?: () => Promise<void>): Promise<CoreMessageReceipt> {
    assertCurrent()
    const contract = hasWorkContract(options)
    for (const key of ['skipSkillsOnce', 'skipUserMcpOnce', ...WORK_CONTRACT_KEYS] as const) {
      if (options[key] !== undefined && options[key] !== true) throw new Error(`invalid turn policy: ${key}`)
    }
    if (options.skipSkillsOnce || options.skipUserMcpOnce || contract) {
      const trigger = options.context?.trigger
      if (trigger?.kind !== 'user_message' || trigger.actor.type !== 'user'
        || (options.context?.messageAuthor && options.context.messageAuthor.type !== 'user')) throw new Error('单轮限制仅支持手动发送')
      const { capabilities } = await this.identity()
      assertCurrent()
      if (contract && !capabilities.includes('agent.work-contract.v1')) throw new Error('当前 Core 不支持单轮工作约束，请更新 Core 后重试')
      if (options.skipSkillsOnce && !capabilities.includes('agent.turn-skills.v1')) throw new Error('当前 Core 不支持单轮关闭 Skill，请更新 Core 后重试')
      if (options.skipUserMcpOnce && !capabilities.includes('agent.turn-user-mcp.v1')) throw new Error('当前 Core 不支持单轮跳过用户 MCP，请更新 Core 后重试')
    }
    // 旧 Core 仍按显式执行引擎路由：消息请求显式 Pi；core-client 不接收外部旧引擎值。
    assertPiExecution((options as { agentRuntime?: unknown }).agentRuntime)
    if (beforeSend) {
      await beforeSend()
      assertCurrent()
    }
    if (this.hostRequestHandler) {
      this.hostSessionIds.add(sessionId)
      await this.connect()
      assertCurrent()
      await this.hostRegistration
      assertCurrent()
      await this.sendCommand({ type: 'bind_desktop_host', sessionId })
      assertCurrent()
    }
    assertCurrent()
    const uuid = options.uuid ?? options.requestId
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/messages`, { method: 'POST', body: { ...options, uuid, runtime: 'pi', prompt } }) as Promise<CoreMessageReceipt>
  }

  async generateTitle(input: import('@profer/shared').AgentGenerateTitleInput): Promise<string | null> {
    return await this.sendCommand({ type: 'generate_title', ...input }) as string | null
  }

  async regenerateTitle(sessionId: string): Promise<CoreSession> {
    return await this.sendCommand({ type: 'regenerate_title', sessionId }) as CoreSession
  }

  async getTaskOutput(sessionId: string, taskId: string, options: { block?: boolean; timeoutMs?: number } = {}): Promise<import('@profer/shared').GetTaskOutputResult> {
    return await this.sendCommand({ type: 'get_task_output', sessionId, taskId, ...options }) as import('@profer/shared').GetTaskOutputResult
  }

  async stopTask(sessionId: string, taskId: string, taskType: 'agent' | 'shell'): Promise<void> {
    await this.sendCommand({ type: 'stop_task', sessionId, taskId, taskType })
  }

  async queueMessage(sessionId: string, prompt: string, options: { uuid?: string; rawUserMessage?: string; interrupt?: boolean } = {}): Promise<import('@profer/agent-runtime').AgentRuntimeQueuedInputResult> {
    // 旧 Core 按显式引擎派发队列消息：显式 Pi，不随缺省猜。
    return await this.sendCommand({ type: 'queue_message', sessionId, prompt, runtime: 'pi', ...options }) as import('@profer/agent-runtime').AgentRuntimeQueuedInputResult
  }

  async stop(sessionId: string, runId?: string, assertCurrent?: () => void): Promise<{ stopped: boolean; sessionId: string }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/stop${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`, { method: 'POST', timeoutMs: REMOTE_STOP_TIMEOUT_MS, assertCurrent }) as Promise<{ stopped: boolean; sessionId: string }>
  }

  async isChatGenerationActive(conversationId: string, assertCurrent?: () => void): Promise<boolean> {
    const snapshot = await this.readRecoverySnapshot(assertCurrent)
    if (!snapshot.chat) throw new CoreClientError('Core未提供Chat运行状态')
    return snapshot.chat.activeRuns.some(run => run.conversationId === conversationId)
  }

  async refreshChatSnapshot(assertCurrent?: () => void): Promise<void> {
    const snapshot = await this.readRecoverySnapshot(assertCurrent)
    this.publishChatSnapshot(snapshot.chat)
  }

  addChatSnapshotListener(listener: NonNullable<CoreClientOptions['onChatSnapshot']>): () => void {
    this.chatSnapshotListeners.add(listener)
    if (this.latestChatSnapshot) listener(this.latestChatSnapshot)
    return () => this.chatSnapshotListeners.delete(listener)
  }

  private publishChatSnapshot(chat: CoreRecoverySnapshot['chat']): void {
    if (!chat) return
    this.latestChatSnapshot = chat
    this.onChatSnapshot?.(chat)
    for (const listener of this.chatSnapshotListeners) listener(chat)
  }

  addSnapshotListener(listener: (snapshot: CoreRecoverySnapshot) => void): () => void {
    this.snapshotListeners.add(listener)
    if (this.latestSnapshot) listener(this.latestSnapshot)
    return () => this.snapshotListeners.delete(listener)
  }

  addWorkspaceEventListener(listener: () => void): () => void {
    this.workspaceEventListeners.add(listener)
    return () => this.workspaceEventListeners.delete(listener)
  }

  private notifyWorkspaceChanged(): void {
    this.onWorkspaceEvent?.()
    for (const listener of this.workspaceEventListeners) listener()
  }

  addAutomationEventListener(listener: (payload: unknown) => void): () => void {
    this.automationEventListeners.add(listener)
    return () => this.automationEventListeners.delete(listener)
  }

  async readSessionActivity(sessionId: string) {
    return await this.sendCommand({ type: 'session_detail', sessionId, includeActivity: true }, {}) as {
      meta: CoreSession; messages: unknown[]; partial?: unknown; usage?: import('@profer/shared').AgentContextUsageSnapshot | null; cursor: string; run?: import('@profer/agent-runtime').AgentRun
    } & Pick<import('@profer/shared').PendingRequestsSnapshot, 'permissions' | 'askUsers' | 'exitPlans'>
  }

  async readRecoverySnapshot(assertCurrent?: () => void): Promise<CoreRecoverySnapshot> {
    const result = await this.sendCommand({ type: 'core_snapshot' }, { assertCurrent }) as CoreRecoverySnapshot
    assertCurrent?.()
    return result
  }

  async refreshSnapshot(): Promise<void> {
    const snapshot = await this.sendCommand({ type: 'core_snapshot' }) as CoreRecoverySnapshot
    this.applySnapshot(snapshot)
  }

  private applySnapshot(snapshot: CoreRecoverySnapshot): void {
    this.latestSnapshot = snapshot
    if (this.hostRequestHandler && this.socket?.readyState === OPEN) {
      const available = new Set(snapshot.sessions.map(session => session.id))
      for (const sessionId of this.hostSessionIds) if (!available.has(sessionId)) this.hostSessionIds.delete(sessionId)
      this.hostRegistration = this.sendOnSocket(this.socket, { type: 'register_desktop_host', sessionIds: [...this.hostSessionIds] })
      void this.hostRegistration.catch(error => console.error('[Core] 会话宿主恢复绑定失败:', error))
    }
    this.publishChatSnapshot(snapshot.chat)
    this.onSnapshot?.(snapshot)
    for (const listener of this.snapshotListeners) listener(snapshot)
    for (const tombstone of snapshot.tombstones ?? []) {
      this.deliverFrame({ kind: 'agent_event', sessionId: tombstone.sessionId, recovered: true,
        payload: { kind: 'session_projection', operation: 'delete', ...tombstone } })
    }
    for (const status of snapshot.deletionStatuses ?? []) {
      this.deliverFrame({ kind: 'agent_event', sessionId: status.sessionId, recovered: true, payload: status })
    }
    // Core权威metadata随快照投影，包含断线期间新建的子会话及UI状态；来源原值保真，不把缺字段猜成任一引擎。
    for (const session of snapshot.sessions) {
      this.deliverFrame({ kind: 'agent_event', sessionId: session.id, recovered: true,
        payload: { kind: 'session_projection', operation: 'upsert', session: buildAgentSessionUiProjection({
          ...session,
          ...(session.agentRuntime === 'pi' || session.agentRuntime === 'claude' ? { agentRuntime: session.agentRuntime } : {}),
          permissionMode: session.permissionMode ?? 'auto',
        } as import('@profer/shared').AgentSessionMeta) } })
    }
    // 连接中断期间可能已落终态；不能仅恢复列表而让原发送Promise永远等待。
    const latestRuns = new Map<string, import('@profer/agent-runtime').AgentRun>()
    const tombstones = new Set((snapshot.tombstones ?? []).map(item => item.sessionId))
    for (const run of snapshot.runs ?? []) {
      if (!run.sessionRef || tombstones.has(run.sessionRef)) continue
      const current = latestRuns.get(run.sessionRef)
      if (!current || run.createdAt >= current.createdAt) latestRuns.set(run.sessionRef, run)
    }
    for (const [sessionId, run] of latestRuns) {
      const terminal = ['completed', 'failed', 'stopped'].includes(run.status)
      const event = terminal
        ? { type: 'run_completed', sessionId, runId: run.id, triggerId: run.triggerId, taskId: run.taskId, outcomeStatus: run.status, startedAt: run.startedAt, stoppedByUser: run.status === 'stopped', resultSubtype: run.status === 'completed' ? 'success' : 'error_during_execution', resultErrors: run.failureReason ? [run.failureReason] : undefined }
        : { type: 'runtime_started', sessionId, runId: run.id, triggerId: run.triggerId, taskId: run.taskId, startedAt: run.startedAt ?? run.createdAt, runtime: run.runtime }
      this.deliverFrame({ kind: 'agent_event', sessionId, recovered: true, payload: { kind: 'profer_event', event } })
    }
  }

  addPlanningEventListener(listener: (payload: unknown) => void): () => void {
    this.planningEventListeners.add(listener)
    return () => this.planningEventListeners.delete(listener)
  }

  addEventListener(listener: (event: CoreAgentEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  connect(timeoutMs = 5_000): Promise<void> {
    if (this.connecting) return this.connecting
    const connecting = this.connectInternal(timeoutMs)
    this.connecting = connecting
    void connecting.finally(() => { if (this.connecting === connecting) this.connecting = undefined }).catch(() => {})
    return connecting
  }

  private connectInternal(timeoutMs: number): Promise<void> {
    this.closedByUser = false
    const socket = this.socket
    if (socket?.readyState === OPEN) return this.recovery ?? Promise.resolve()
    this.clearReconnectTimer()
    this.emitStatus('connecting')
    return new Promise((resolve, reject) => {
      const socket = this.webSocketFactory(wsUrlFromHttp(this.baseUrl), {
        protocols: ['profer.v1'],
        headers: { authorization: `Bearer ${this.token}` },
      })
      this.socket = socket
      let settled = false
      const settleHandshake = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.cancelHandshake = undefined
        if (error) reject(error)
      }
      this.cancelHandshake = settleHandshake
      const timer = setTimeout(() => {
        settleHandshake(new CoreClientError('Core WebSocket 连接超时'))
        socket.close()
      }, timeoutMs)
      socket.onopen = () => {
        if (this.socket !== socket) return
        settleHandshake()
        this.emitAccountEvent()
        this.closedByUser = false
        if (this.hostRequestHandler) {
          this.hostRegistration = this.sendOnSocket(socket, { type: 'register_desktop_host', sessionIds: [...this.hostSessionIds] })
          void this.hostRegistration.catch(error => console.error('[Core] 桌面宿主重连注册失败:', error))
        }
        if (this.recoverEvents && !this.deferEventRecovery) {
          this.bufferedEvents = []
          this.recovery = this.recover(socket).finally(() => { this.recovery = undefined })
          this.recovery.then(() => { if (this.socket === socket) this.emitStatus('open'); resolve() }, error => { reject(error); if (this.socket === socket) socket.close() })
        } else {
          this.emitStatus('open')
          if (this.eventFlowActive && this.recoverEvents) this.refreshEventFlow(socket)
          resolve()
        }
      }
      socket.onmessage = event => { if (this.socket === socket) this.handleMessage(event.data) }
      socket.onerror = error => {
        if (this.socket !== socket) return
        this.emitStatus('error')
        settleHandshake(new CoreClientError(`Core WebSocket 连接失败: ${String(error)}`))
        socket.close()
      }
      socket.onclose = () => {
        if (this.socket !== socket) return
        this.socket = null
        this.emitAccountEvent()
        this.clearProbe()
        this.hostRegistration = undefined
        this.bufferedEvents = undefined
        for (const pending of this.pendingCommands.values()) {
          clearTimeout(pending.timer)
          pending.reject(new CoreClientError('Core连接中断，操作结果需从目标Core重新查询'))
        }
        this.pendingCommands.clear()
        this.emitStatus('closed')
        settleHandshake(new CoreClientError('Core WebSocket 在建立连接前关闭'))
        this.scheduleReconnect()
      }
    })
  }

  get isConnected(): boolean { return this.socket?.readyState === OPEN }

  /** 连接已提交：复用既有事件恢复，失败不把已连接的设备标为离线。 */
  startEventRecovery(): void {
    this.eventFlowActive = true
    const socket = this.socket
    if (!this.recoverEvents || socket?.readyState !== OPEN) return
    this.refreshEventFlow(socket)
  }

  private refreshEventFlow(socket: CoreWebSocket): void {
    this.bufferedEvents = []
    void this.recover(socket).catch(error => {
      if (this.socket !== socket) return
      const frames = this.bufferedEvents ?? []
      this.bufferedEvents = undefined
      for (const frame of frames) if (frame.replay !== true) this.deliverFrame(frame)
      console.warn('[Core] 已连接，但事件刷新失败:', error)
      this.notifyWorkspaceChanged()
    })
  }

  /** 让旧线路上已有的桌面调用正常返回，不拒绝任何新请求。 */
  async waitForHostIdle(timeoutMs: number): Promise<void> {
    if (!this.hostCalls.size) return
    const deadline = Date.now() + timeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const expire = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CoreClientError('桌面工具仍在执行，已保留原线路')), timeoutMs)
      })
      while (this.hostCalls.size) {
        if (Date.now() >= deadline) throw new CoreClientError('桌面工具仍在执行，已保留原线路')
        await Promise.race([Promise.all(this.hostCalls), expire])
      }
    } finally { clearTimeout(timer) }
  }

  probeLatency(timeoutMs = 2_000): Promise<number> {
    const socket = this.socket
    if (socket?.readyState !== OPEN) return Promise.reject(new CoreClientError('远程 Core WebSocket 未连接'))
    if (this.latencyProbe) return this.latencyProbe.promise
    // 现有 pong 没有请求 ID；等迟到的 pong 或连接重建，避免误计下一次。
    if (this.waitingPong) return Promise.reject(new CoreClientError('仍在等待上一次 Core pong'))
    const started = performance.now()
    let finish!: (error?: Error) => void
    const promise = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => finish(new CoreClientError('Core 延迟探测超时')), timeoutMs)
      finish = error => {
        clearTimeout(timer)
        this.latencyProbe = undefined
        if (error) reject(error)
        else resolve(performance.now() - started)
      }
    })
    this.latencyProbe = { promise, finish }
    this.waitingPong = true
    try { socket.send(JSON.stringify({ type: 'ping' })) }
    catch (error) {
      this.waitingPong = false
      finish(error instanceof Error ? error : new Error(String(error)))
    }
    return promise
  }

  private clearProbe(): void {
    this.waitingPong = false
    this.latencyProbe?.finish(new CoreClientError('远程 Core 连接已关闭'))
  }

  close(): void {
    this.cancelHandshake?.(new CoreClientError('远程 Core 连接已关闭'))
    this.clearProbe()
    this.closedByUser = true
    this.clearReconnectTimer()
    const socket = this.socket
    this.socket = null
    socket?.close()
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer)
      pending.reject(new CoreClientError('远程 Core 连接已关闭'))
    }
    this.pendingCommands.clear()
    this.closeTransport?.()
    this.emitStatus('closed')
  }

  /** 只重试连接建立阶段的瞬时本机错误；请求已发出后的失败交给调用方，避免重复副作用。 */
  private async fetchWithTransportRetry(input: string, init: RequestInit): Promise<Response> {
    const delays = [250, 750, 2000]
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.fetchImpl(input, init) }
      catch (error) {
        const code = transportErrorCode(error)
        if (!code || !RETRYABLE_TRANSPORT_CODES.has(code) || attempt >= delays.length) throw error
        await new Promise(resolve => setTimeout(resolve, delays[attempt]))
      }
    }
  }

  private async request(pathname: string, options: { method?: string; body?: unknown; auth?: boolean; timeoutMs?: number; assertCurrent?: () => void; redirect?: RequestInit['redirect'] } = {}): Promise<unknown> {
    // 对所属 Core 的读取在真正发出 HTTP 前及异步 body 完成后检查同一捕获路由。
    options.assertCurrent?.()
    const startedAt = performance.now()
    const method = options.method ?? 'GET'
    try {
      return await this.performRequest(pathname, options)
    } finally {
      const elapsed = performance.now() - startedAt
      if (elapsed >= SLOW_CORE_REQUEST_MS) console.warn(`[Core] 慢请求 ${method} ${pathname} ${Math.round(elapsed)}ms`)
    }
  }

  private async performRequest(pathname: string, options: { method?: string; body?: unknown; auth?: boolean; timeoutMs?: number; assertCurrent?: () => void; redirect?: RequestInit['redirect'] } = {}): Promise<unknown> {
    const response = await this.fetchWithTransportRetry(`${this.baseUrl}${pathname}`, {
      method: options.method ?? 'GET',
      ...(options.redirect ? { redirect: options.redirect } : {}),
      headers: {
        ...(options.auth === false ? {} : { authorization: `Bearer ${this.token}` }),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.timeoutMs ? { signal: createRemoteStopTimeoutSignal(options.timeoutMs) } : {}),
    })
    const text = await response.text()
    options.assertCurrent?.()
    const body = parseResponseBody(text)
    if (!response.ok) {
      const record = body && typeof body === 'object' ? body as Record<string, unknown> : undefined
      const publicError = pathname === '/chat/operations' && record?.error && typeof record.error === 'object'
        ? record.error as Partial<import('@profer/shared').CoreChatPublicErrorV1> : undefined
      if (publicError?.version === 1 && publicError.disposition === 'rejected' && publicError.code === 'INVALID_CHAT_REQUEST') {
        throw new CoreClientError(typeof publicError.message === 'string' ? publicError.message : 'Core明确拒绝Chat请求', { status: response.status, disposition: 'rejected' })
      }
      throw new CoreClientError(typeof record?.error === 'string' ? record.error : `Core 请求失败 (${response.status})`, {
        status: response.status,
        code: typeof record?.code === 'string' ? record.code : undefined,
      })
    }
    return body
  }

  private async recover(socket: CoreWebSocket): Promise<void> {
    const result = await this.sendOnSocket(socket, { type: 'resume_agent_events', cursor: this.eventCursor }) as CoreRecoveryResult & { chat?: CoreRecoverySnapshot['chat'] }
    if (this.socket !== socket) throw new CoreClientError('恢复过程中Core连接已变化')
    if (result.requiresSnapshot) {
      if (!result.snapshot) throw new CoreClientError('Core恢复缺少权威快照')
      this.applySnapshot(result.snapshot)
      this.eventCursor = result.snapshot.cursor
    } else if (result.chat) {
      if (this.latestSnapshot) this.latestSnapshot = { ...this.latestSnapshot, chat: result.chat }
      this.publishChatSnapshot(result.chat)
    }
    const buffered = this.bufferedEvents ?? []
    this.bufferedEvents = undefined
    // 实时帧可能先于补发帧到达，按同一epoch的序号排序再去重，不能先推进到较新游标。
    buffered.sort((a, b) => {
      const left = typeof a.eventId === 'string' ? Number(a.eventId.slice(a.eventId.lastIndexOf(':') + 1)) : 0
      const right = typeof b.eventId === 'string' ? Number(b.eventId.slice(b.eventId.lastIndexOf(':') + 1)) : 0
      return left - right
    })
    for (const frame of buffered) this.deliverFrame(frame)
    if (!this.eventCursor) this.eventCursor = result.latestEventId
    // 快照或重放均可能覆盖离线期间的工作区修改；统一从所属 Core 重新读取。
    this.notifyWorkspaceChanged()
  }

  private handleMessage(raw: unknown): void {
    let message: unknown
    try { message = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as unknown } catch { return }
    if (!message || typeof message !== 'object') return
    const record = message as Record<string, unknown>
    if (record.kind === 'pong') {
      this.waitingPong = false
      this.latencyProbe?.finish()
      return
    }
    if (this.deferEventRecovery && !this.eventFlowActive && record.kind !== 'command_result') return
    if (record.kind === 'host_request') {
      const request = record.request as CoreHostIncomingRequest | undefined
      const socket = this.socket
      if (!request || !socket || socket.readyState !== OPEN || !this.hostRequestHandler) return
      const call = this.hostRequestHandler(request).then(response => {
        if (this.socket === socket && socket.readyState === OPEN) socket.send(JSON.stringify({ type: 'desktop_host_response', response }))
      }).catch(error => {
        if (this.socket === socket && socket.readyState === OPEN) socket.send(JSON.stringify({ type: 'desktop_host_response', response: {
          coreId: request.coreId, sessionId: request.sessionId, runId: request.runId, requestId: request.requestId,
          ok: false, error: error instanceof Error ? error.message : String(error),
        } }))
      }).catch(error => console.warn('[Core] 桌面工具回执发送失败:', error))
      this.hostCalls.add(call)
      void call.finally(() => this.hostCalls.delete(call))
      return
    }
    if (record.kind !== 'command_result' && this.bufferedEvents) {
      this.bufferedEvents.push(record)
      return
    }
    this.deliverFrame(record)
  }

  private deliverFrame(record: Record<string, unknown>): void {
    if (typeof record.eventId === 'string') {
      const split = record.eventId.lastIndexOf(':'), oldSplit = this.eventCursor?.lastIndexOf(':') ?? -1
      if (this.eventCursor && record.eventId.slice(0, split) === this.eventCursor.slice(0, oldSplit)
        && Number(record.eventId.slice(split + 1)) <= Number(this.eventCursor.slice(oldSplit + 1))) return
      this.eventCursor = record.eventId
    }
    if (record.kind === 'chat_event' && typeof record.conversationId === 'string' && typeof record.channel === 'string') {
      // Core事件只可转发既有Chat流通道，不能借channel字段调用任意桌面IPC事件。
      if (!record.channel.startsWith('chat:stream:') || !(Object.values(CHAT_IPC_CHANNELS) as string[]).includes(record.channel)) return
      const event = record as unknown as CoreChatEvent
      this.onChatEvent?.(event)
      for (const listener of this.chatEventListeners) listener(event)
      return
    }
    if (record.kind === 'workspace_event') {
      this.notifyWorkspaceChanged()
      return
    }
    if (record.kind === 'automation_event') {
      let payload = record.payload
      if ((record.replay === true || record.recovered === true) && payload && typeof payload === 'object') {
        const { desktopTerminal: _historical, ...safe } = payload as Record<string, unknown>
        payload = safe
      }
      this.onAutomationEvent?.(payload)
      for (const listener of this.automationEventListeners) listener(payload)
      return
    }
    if (record.kind === 'planning_event') {
      this.onPlanningEvent?.(record.payload)
      for (const listener of this.planningEventListeners) listener(record.payload)
      return
    }
    if (record.kind === 'command_result') {
      const commandId = typeof record.commandId === 'string' ? record.commandId : typeof record.requestId === 'string' ? record.requestId : ''
      const pending = this.pendingCommands.get(commandId)
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingCommands.delete(commandId)
        if (record.ok === true) pending.resolve(record.data)
        else pending.reject(new CoreClientError(typeof record.error === 'string' ? record.error : '远程 Core 命令失败', { code: typeof record.code === 'string' ? record.code : undefined }))
      }
      return
    }
    if (record.kind === 'agent_event' && typeof record.sessionId === 'string') {
      const event = record as CoreAgentEvent
      this.onEvent?.(event)
      for (const listener of this.eventListeners) listener(event)
    }
  }

  private scheduleReconnect(): void {
    if (!this.reconnect || this.closedByUser || this.reconnectTimer !== undefined) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect().catch(() => this.scheduleReconnect())
    }, this.reconnectDelayMs)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === undefined) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }
}
