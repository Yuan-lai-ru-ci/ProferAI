import type { SessionPayloadCodec, PayloadIssue, PayloadWriteContext } from './payload-codec'
import type { SessionBlobRef } from '../../shared/src/constants/session-storage'
import type { AgentMessage, AgentRuntime, AgentSessionMeta, SDKMessage, SessionIndexBackupCandidate, SessionIndexRepairInput, SessionIndexRepairResult, SessionIndexStatus, SessionIndexStatusKind } from '@profer/shared'

export type { SessionIndexBackupCandidate, SessionIndexRepairInput, SessionIndexRepairResult, SessionIndexStatus, SessionIndexStatusKind } from '@profer/shared'

export interface AgentSessionsIndex {
  version: number
  sessions: AgentSessionMeta[]
}

export interface SessionStorePaths {
  configDir: string
  sessionsIndex: string
  sessionsDir: string
  blobsDir: string
  graphDir: string
  harnessDir: string
  checkpointsDir: string
  rewindDir: string
  sdkConfigDir?: string
  workspaceRoot?: string
}

export interface SessionMessagePage {
  messages: SDKMessage[]
  total: number
  startIndex: number
  endIndex: number
  hasMore: boolean
  issues?: Array<PayloadIssue & { index: number }>
}

export interface SyncSessionIndexStore {
  read(): AgentSessionsIndex
  write(index: AgentSessionsIndex): void
  /** 立即写完合并窗口内的待落盘更新；immediate 模式为空操作。 */
  flushSync(): void
  /** 当前索引健康状态与可恢复备份；损坏时不抛错。 */
  getStatus(): SessionIndexStatus
  /** 是否处于损坏保护态（读降级、写拒绝）。 */
  isCorrupted(): boolean
  /** 从备份恢复或从 jsonl 重建；成功后可继续正常读写。 */
  repair(input: SessionIndexRepairInput): SessionIndexRepairResult
  list(includeArchived?: boolean): AgentSessionMeta[]
  countArchived(): number
  get(sessionId: string): AgentSessionMeta | undefined
}

export interface SessionIndexStore {
  read(): Promise<AgentSessionsIndex>
  write(index: AgentSessionsIndex): Promise<void>
  list(includeArchived?: boolean): Promise<AgentSessionMeta[]>
  countArchived(): Promise<number>
  get(sessionId: string): Promise<AgentSessionMeta | undefined>
}

export interface SyncSessionMessageStoreOptions {
  /** 宿主提供消息文件路由；授权与根身份由宿主校验，blob 根仍由独立 codec 决定。 */
  messagePath?: (sessionId: string) => string
  payloadCodec?: SessionPayloadCodec<SDKMessage>
  onIssue?(sessionId: string, issue: PayloadIssue & { index: number }): void
  /** Host verifies/copies source refs and durably records ownership before target publication. */
  prepareCopy?(source: string, destination: string, refs: readonly SessionBlobRef[], context?: PayloadWriteContext): Promise<void>
  serializeMessage?: (sessionId: string, message: SDKMessage, context?: PayloadWriteContext) => string
  parseMessage?: (sessionId: string, line: string) => SDKMessage | undefined
}

export interface SyncSessionMessageStore {
  append(sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): void
  read(sessionId: string): SDKMessage[]
  readPage(sessionId: string, options: { tail?: number; before?: number }): SessionMessagePage
  replace(sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): void
  clear(sessionId: string, context?: PayloadWriteContext): void
}

export interface SessionMessageStore {
  append(sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): Promise<void>
  read(sessionId: string): Promise<SDKMessage[]>
  readPage(sessionId: string, options: { tail?: number; before?: number }): Promise<SessionMessagePage>
  replace(sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): Promise<void>
  clear(sessionId: string, context?: PayloadWriteContext): Promise<void>
}

export interface SessionMetadataStore {
  create(input: {
    title: string
    channelId?: string
    workspaceId?: string
    modelId?: string
    agentRuntime?: AgentRuntime
    draft?: boolean
  }): Promise<AgentSessionMeta>
  update(sessionId: string, patch: Partial<AgentSessionMeta>): Promise<AgentSessionMeta>
  restore(meta: AgentSessionMeta): Promise<AgentSessionMeta>
  remove(sessionId: string): Promise<AgentSessionMeta | undefined>
}

export interface SessionFileStore {
  remove(sessionId: string): Promise<void>
  copy(sourceSessionId: string, destinationSessionId: string, options?: {
    writeContext?: PayloadWriteContext
    upToMessageUuid?: string
    transformMessage?: (message: SDKMessage) => SDKMessage
    serializeMessage?: (message: SDKMessage, context?: PayloadWriteContext) => string
    onProgress?: (completed: number) => void
  }): Promise<number>
}

export type SessionOperationPhase =
  | 'stopping'
  | 'reading'
  | 'copying'
  | 'rewriting'
  | 'persisting'
  | 'cleaning'
  | 'completed'
  | 'failed'

export interface SessionOperationProgress {
  operationId: string
  operation: 'delete' | 'fork' | 'rewind'
  sessionId: string
  phase: SessionOperationPhase
  completed?: number
  total?: number
  detail?: string
}

export interface SessionOperationContext {
  writeContext?: PayloadWriteContext
  operationId: string
  onProgress?: (progress: SessionOperationProgress) => void
}

export interface SessionOperationHost {
  getDeletionOrder(sessionId: string): Promise<string[]>
  stopAndWait(sessionId: string): Promise<void>
  clearRuntimeState?(sessionId: string): Promise<void> | void
  getArtifactAdapter?(meta: AgentSessionMeta): NativeSessionArtifactAdapter | undefined
}

export interface DeleteSessionInput extends SessionOperationContext {
  sessionId: string
  cascade?: boolean
}

export interface ForkSessionInput extends SessionOperationContext {
  sessionId: string
  upToMessageUuid?: string
  titleSuffix?: string
  transformMessage?: (message: SDKMessage) => SDKMessage
}

export interface RewindSessionInput extends SessionOperationContext {
  sessionId: string
  assistantMessageUuid?: string
}

export interface SessionOperationService {
  delete(input: DeleteSessionInput): Promise<{ deletedSessionIds: string[] }>
  fork(input: ForkSessionInput): Promise<AgentSessionMeta>
  rewind(input: RewindSessionInput): Promise<{ remainingMessages: number }>
}

export interface NativeSessionArtifactAdapter {
  readonly runtime: AgentRuntime
  fork(input: {
    sessionId: string
    upToMessageUuid?: string
    destinationSessionId: string
    sourceMeta: AgentSessionMeta
    destinationMeta: AgentSessionMeta
  }): Promise<{ nativeSessionId?: string; nativeSessionFile?: string }>
  rewind?(input: {
    sessionId: string
    assistantMessageUuid?: string
    meta: AgentSessionMeta
  }): Promise<{ remainingNativeEntries?: number }>
  removeOwnedArtifact?(meta: AgentSessionMeta): Promise<void>
}

export interface SessionStore {
  paths: SessionStorePaths
  index: SessionIndexStore
  metadata: SessionMetadataStore
  messages: SessionMessageStore
  files: SessionFileStore
  getAgentMessages?(sessionId: string): Promise<AgentMessage[]>
}

export interface SessionOperationErrorOptions {
  cause?: unknown
  operation?: string
  sessionId?: string
}

export class SessionOperationError extends Error {
  readonly code: string
  readonly operation?: string
  readonly sessionId?: string

  constructor(code: string, message: string, options: SessionOperationErrorOptions = {}) {
    super(message, { cause: options.cause })
    this.name = 'SessionOperationError'
    this.code = code
    this.operation = options.operation
    this.sessionId = options.sessionId
  }
}
