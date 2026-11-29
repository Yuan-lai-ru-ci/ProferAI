import type { AgentSessionHandoffResult, AgentSessionMeta, ConversationMeta } from '@profer/shared'
import { createCoreSessionDiscovery } from './session-discovery'
import type { createCorePayloadReader } from './payload-read-service'
import type { CoreResourceOperationContext } from './resource-paths'
import { CORE_WORKSPACE_MEMORY_OPERATIONS, executeCoreWorkspaceMemoryOperation } from './workspace-memory-operations'
import { CORE_GLOBAL_MEMORY_OPERATIONS, executeCoreGlobalMemoryOperation } from './global-memory-operations'
import { CORE_USER_PROFILE_OPERATIONS, executeCoreUserProfileOperation } from './user-profile-operations'
import { CORE_VISUALIZATION_OPERATIONS, executeCoreVisualizationOperation } from './visualization-operations'
import { CORE_WORKSPACE_VCS_OPERATIONS, executeCoreWorkspaceVcsOperation } from './workspace-vcs-operations'
import { CORE_WORKSPACE_VCS_READ_OPERATIONS, executeCoreWorkspaceVcsReadOperation } from './workspace-vcs-read-operations'
import { readCoreStorageOverview } from './storage-overview'
import type { createCoreSessionCompaction } from './session-storage-compaction'
import type { createCoreProductionRetention } from './core-production-retention'
import type { createCoreManagedSessionMove } from './managed-session-move'
import type { createCoreTranscriptTransfer } from './core-transcript-transfer'
import type { createCoreChatArchive } from './core-chat-archive'
import { RetentionError } from '../../../packages/session-store/src/retention-coordinator'

export const CORE_DOMAIN_READ_OPERATIONS = ['archivedCounts', 'sessionNavigation', 'sessionMessageSearch', 'sessionReferenceSearch'] as const
export const CORE_DOMAIN_OPERATIONS = [...CORE_DOMAIN_READ_OPERATIONS, ...CORE_WORKSPACE_MEMORY_OPERATIONS, ...CORE_GLOBAL_MEMORY_OPERATIONS, ...CORE_USER_PROFILE_OPERATIONS, ...CORE_VISUALIZATION_OPERATIONS, ...CORE_WORKSPACE_VCS_OPERATIONS, ...CORE_WORKSPACE_VCS_READ_OPERATIONS, 'storageOverview', 'storageCompactionPreview', 'storageCompactionApply'] as const
export const coreDomainCapability = (operation: string): string => `domain.${operation}.v1`
const pairedOps = new Set<string>(CORE_DOMAIN_READ_OPERATIONS)
/** 配对连接在 Core 设置过档案访问密码后，可凭密码读写用户档案（每次请求校验）。 */
const pairedProfileOps = new Set<string>(CORE_USER_PROFILE_OPERATIONS)
export function coreDomainOperationAllowed(principal: 'owner' | 'paired', operation: unknown): boolean {
  return principal === 'owner' || (typeof operation === 'string' && pairedOps.has(operation))
}
export const CORE_RETENTION_OPERATIONS = ['storageGcPreview', 'storageGcQuarantine', 'storageGcPurge', 'storageGcPrepareDeletedChats'] as const
export const CORE_LAYOUT_OPERATIONS = ['moveManagedSession', 'exportCoreTranscript', 'importCoreTranscript', 'bindChatWorkspace', 'exportCoreChatArchive', 'importCoreChatArchive', 'migrateChatToSession', 'createHandoffSession'] as const
const retirementOps = new Set<string>(CORE_RETENTION_OPERATIONS)
export function coreDomainCapabilities(principal: 'owner' | 'paired', installed?: { retention?: boolean; managedMove?: boolean; transcriptTransfer?: boolean; chatWorkspaceBinding?: boolean; chatArchive?: boolean; chatMigration?: boolean; handoff?: boolean; profileAccess?: boolean }): string[] {
  return [...CORE_DOMAIN_OPERATIONS, ...CORE_RETENTION_OPERATIONS, ...CORE_LAYOUT_OPERATIONS].filter(operation => ((coreDomainOperationAllowed(principal, operation))
    || (principal === 'paired' && installed?.profileAccess === true && pairedProfileOps.has(operation)))
    && (!retirementOps.has(operation) || installed?.retention)
    && (operation !== 'moveManagedSession' || installed?.managedMove)
    && (operation !== 'bindChatWorkspace' || installed?.chatWorkspaceBinding)
    && (operation !== 'migrateChatToSession' || installed?.chatMigration)
    && (operation !== 'createHandoffSession' || installed?.handoff)
    && (!(operation === 'exportCoreChatArchive' || operation === 'importCoreChatArchive') || installed?.chatArchive)
    && (!(operation === 'exportCoreTranscript' || operation === 'importCoreTranscript') || installed?.transcriptTransfer)).map(coreDomainCapability)
}
/** Keep private file paths and underlying IO errors out of principal-visible responses. */
export function projectCoreDomainError(error: unknown): { status: number; code: string; error: string } {
  if (error instanceof RetentionError) return { status: 409, code: `RETENTION_${error.code}`, error: '当前不能安全回收，请重新预览 Core 引用、删除意图和运行状态' }
  const value = error instanceof Error ? error.message : ''
  switch (value) {
    case 'INVALID_DOMAIN_REQUEST': return { status: 400, code: value, error: 'Core 领域操作参数无效' }
    case 'UNSUPPORTED_DOMAIN_OPERATION': return { status: 404, code: value, error: 'Core 不支持此领域操作' }
    case 'SESSION_NOT_FOUND': case 'WORKSPACE_MEMORY_NOT_FOUND': case 'CHAT_NOT_FOUND': return { status: 404, code: value, error: 'Core 资源不存在' }
    case 'WORKSPACE_OWNERSHIP_CONFLICT': case 'WORKSPACE_MOVE_CONFLICT': case 'LAYOUT_IMPORT_CONFLICT': case 'CHAT_ARCHIVE_CONFLICT': return { status: 409, code: value, error: 'Core 数据已变化，请重新检查原操作' }
    case 'WORKSPACE_MOVE_BUSY': case 'LAYOUT_TRANSFER_BUSY': case 'CHAT_ARCHIVE_BUSY': case 'SESSION_MIGRATION_BUSY': return { status: 409, code: value, error: '会话或工作区仍有运行占用，不能迁移或导出' }
    case 'WORKSPACE_MOVE_UNSUPPORTED_LAYOUT': case 'WORKSPACE_MOVE_REQUIRES_PARENT': case 'WORKSPACE_MOVE_JOURNAL_INVALID': case 'LAYOUT_IMPORT_WORKSPACE_UNAVAILABLE': case 'LAYOUT_IMPORT_FILE_UNSAFE': return { status: 409, code: value, error: '该会话或工作区的存储布局不支持此迁移操作' }
    case 'LAYOUT_TRANSFER_UNSUPPORTED_RECORD': case 'LAYOUT_TRANSFER_UNSUPPORTED_REFERENCE': case 'LAYOUT_TRANSFER_UNVERIFIED_PAYLOAD': return { status: 409, code: value, error: '会话包含不能迁移的本地引用、附件或原生记录' }
    case 'LAYOUT_TRANSFER_SIZE_LIMIT': case 'LAYOUT_TRANSFER_BAD_CHECKSUM_OR_SIZE': case 'LAYOUT_TRANSFER_DUPLICATE_MESSAGE': case 'CHAT_ARCHIVE_SIZE_LIMIT': case 'CHAT_ARCHIVE_INVALID_CHECKSUM': return { status: 400, code: value, error: '迁移文件无效或超过大小限制' }
    case 'CHAT_ARCHIVE_INVALID': case 'CHAT_ARCHIVE_INVALID_UTF8': case 'CHAT_ARCHIVE_TREE_INVALID': case 'CHAT_ARCHIVE_ATTACHMENT_INVALID': case 'CHAT_ARCHIVE_ATTACHMENT_MISSING': case 'CHAT_ARCHIVE_UNREFERENCED_ASSET': case 'CHAT_ARCHIVE_MISSING_PAYLOAD': case 'CHAT_ARCHIVE_FILE_UNSAFE': return { status: 400, code: value, error: 'Chat 归档文件校验失败' }
    case 'PAYLOAD_REVISION_CONFLICT': return { status: 409, code: value, error: '读取期间 Core 数据已经变化，请重试' }
    case 'SESSION_HISTORY_INCOMPLETE': return { status: 409, code: value, error: 'Core 会话正文不完整，无法返回可靠结果' }
    default: {
      // 宿主内部约定的参数错误前缀（全局记忆等模块复用同一格式），透出可纠正的原因。
      const prefix = value.startsWith('INVALID_DOMAIN_REQUEST:') ? 'INVALID_DOMAIN_REQUEST:' : value.startsWith('GLOBAL_MEMORY_INVALID:') ? 'GLOBAL_MEMORY_INVALID:' : value.startsWith('VISUALIZATION_INVALID:') ? 'VISUALIZATION_INVALID:' : undefined
      if (prefix) return { status: 400, code: 'INVALID_DOMAIN_REQUEST', error: value.slice(prefix.length) || 'Core 领域操作参数无效' }
      return { status: 500, code: 'DOMAIN_OPERATION_FAILED', error: 'Core 领域操作失败' }
    }
  }
}
const arity: Record<(typeof CORE_DOMAIN_OPERATIONS | typeof CORE_RETENTION_OPERATIONS | typeof CORE_LAYOUT_OPERATIONS)[number], [number, number]> = {
  exportCoreChatArchive: [1, 1], importCoreChatArchive: [3, 3],
  moveManagedSession: [3, 3], exportCoreTranscript: [1, 1], importCoreTranscript: [3, 3], bindChatWorkspace: [3, 3],
  migrateChatToSession: [2, 2], createHandoffSession: [1, 1],
  storageGcPreview: [0, 0], storageGcQuarantine: [1, 1], storageGcPurge: [2, 2], storageGcPrepareDeletedChats: [0, 0],
  archivedCounts: [0, 0], sessionNavigation: [1, 1], sessionMessageSearch: [1, 1], sessionReferenceSearch: [1, 1],
  getGlobalMemorySummary: [0, 0], listGlobalMemoryFiles: [0, 0], readGlobalMemoryFile: [1, 1],
  writeGlobalMemoryFile: [2, 2], deleteGlobalMemoryFile: [1, 1], searchGlobalMemory: [1, 2],
  getUserProfile: [0, 0], updateUserProfile: [1, 1],
  listVisualizations: [1, 1], readVisualization: [2, 3],
  readVisualizationViewState: [3, 3], saveVisualizationViewState: [4, 4],
  storageOverview: [0, 0], storageCompactionPreview: [0, 0], storageCompactionApply: [0, 0],
  getWorktreeRepos: [1, 1], addWorktreeRepo: [2, 2], removeWorktreeRepo: [2, 2],
  getWorkspaceVcsStatus: [2, 2], getWorkspaceVcsDiff: [2, 3],
  getWorkspaceMemorySummary: [1, 1], getWorkspaceProfileContent: [1, 1], saveWorkspaceProfileContent: [2, 2],
  listWorkspaceAutoMemoryFiles: [1, 1], readWorkspaceAutoMemoryFile: [2, 2], writeWorkspaceAutoMemoryFile: [3, 3],
  listWorkspaceMemoryArchiveFiles: [1, 1], readWorkspaceMemoryArchiveFile: [2, 2], writeWorkspaceMemoryArchiveFile: [3, 3], searchWorkspaceMemoryArchive: [2, 3],
}
export function createCoreDomainOperations(ports: {
  context: CoreResourceOperationContext
  payloads: ReturnType<typeof createCorePayloadReader>
  listSessions(): readonly AgentSessionMeta[]
  listConversations(): readonly ConversationMeta[]
  compaction: ReturnType<typeof createCoreSessionCompaction>
  retention?: ReturnType<typeof createCoreProductionRetention>
  managedMove?: ReturnType<typeof createCoreManagedSessionMove>
  transcriptTransfer?: ReturnType<typeof createCoreTranscriptTransfer>
  chatArchive?: ReturnType<typeof createCoreChatArchive>
  bindChatWorkspace?(id: string, workspaceId: string, expectedWorkspaceId: string | null): ConversationMeta
  migrateChatToSession?(conversationId: string, sessionId: string): number | Promise<number>
  createHandoffSession?(sessionId: string): Promise<AgentSessionHandoffResult>
  /** 档案访问密码状态；动态读取，owner 设置/清除后身份能力立即变化。 */
  profileAccess?: { configured(): boolean }
}) {
  const read = createCoreSessionDiscovery({ listSessions: ports.listSessions, listConversations: ports.listConversations, history: ports.payloads.history })
  const installed = {
    retention: Boolean(ports.retention),
    chatArchive: Boolean(ports.chatArchive), managedMove: Boolean(ports.managedMove), transcriptTransfer: Boolean(ports.transcriptTransfer), chatWorkspaceBinding: Boolean(ports.bindChatWorkspace),
    chatMigration: Boolean(ports.migrateChatToSession), handoff: Boolean(ports.createHandoffSession),
  }
  const dispatch = async (operation: unknown, args: unknown): Promise<unknown> => {
    if (typeof operation !== 'string' || !Object.hasOwn(arity, operation)) throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
    const [min, max] = arity[operation as keyof typeof arity]
    if (!Array.isArray(args) || args.length < min || args.length > max) throw new Error('INVALID_DOMAIN_REQUEST')
    if (retirementOps.has(operation) && !ports.retention) throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
    switch (operation) {
      case 'bindChatWorkspace': {
        if (!ports.bindChatWorkspace) throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
        if (typeof args[0] !== 'string' || typeof args[1] !== 'string' || (args[2] !== null && typeof args[2] !== 'string')) throw new Error('INVALID_DOMAIN_REQUEST')
        return ports.bindChatWorkspace(args[0], args[1], args[2])
      }
      case 'migrateChatToSession': {
        if (!ports.migrateChatToSession) throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
        if (typeof args[0] !== 'string' || !args[0] || typeof args[1] !== 'string' || !args[1]) throw new Error('INVALID_DOMAIN_REQUEST')
        return ports.migrateChatToSession(args[0], args[1])
      }
      case 'createHandoffSession': {
        if (!ports.createHandoffSession) throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
        if (typeof args[0] !== 'string' || !args[0]) throw new Error('INVALID_DOMAIN_REQUEST')
        return ports.createHandoffSession(args[0])
      }
      case 'moveManagedSession': if (!ports.managedMove) throw new Error('UNSUPPORTED_DOMAIN_OPERATION'); return ports.managedMove.move(args[0], args[1], args[2])
      case 'exportCoreChatArchive': if (!ports.chatArchive) throw new Error('UNSUPPORTED_DOMAIN_OPERATION'); return ports.chatArchive.exportArchive(args[0])
      case 'importCoreChatArchive': if (!ports.chatArchive) throw new Error('UNSUPPORTED_DOMAIN_OPERATION'); return ports.chatArchive.importArchive(args[0], args[1], args[2])
      case 'exportCoreTranscript': if (!ports.transcriptTransfer) throw new Error('UNSUPPORTED_DOMAIN_OPERATION'); return ports.transcriptTransfer.exportTranscript(args[0])
      case 'importCoreTranscript': if (!ports.transcriptTransfer) throw new Error('UNSUPPORTED_DOMAIN_OPERATION'); return ports.transcriptTransfer.importTranscript(args[0], args[1], args[2])
      case 'storageGcPreview': return ports.retention!.preview()
      case 'storageGcQuarantine': return ports.retention!.apply(args[0])
      case 'storageGcPurge': return ports.retention!.purge(args[0], args[1])
      case 'storageGcPrepareDeletedChats': return { admissions: ports.retention!.retireDeletedChatAdmissions(), draftPins: ports.retention!.retireDeletedChatDraftPins() }
      case 'archivedCounts': return read.archivedCounts()
      case 'sessionNavigation': {
        if (typeof args[0] !== 'string' || !args[0]) throw new Error('INVALID_DOMAIN_REQUEST')
        return read.navigation(args[0])
      }
      case 'sessionMessageSearch': return read.searchMessages(args[0])
      case 'sessionReferenceSearch': return read.searchReferences(args[0])
      case 'storageOverview': return readCoreStorageOverview(ports.context.config.configDir, ports.context.config.workspaceRoot, ports.context.workspaces.list())
      case 'storageCompactionPreview': return ports.compaction.preview()
      case 'storageCompactionApply': return ports.compaction.apply()
      case 'getWorktreeRepos': case 'addWorktreeRepo': case 'removeWorktreeRepo': return executeCoreWorkspaceVcsOperation(ports.context, operation, args)
      case 'getWorkspaceVcsStatus': case 'getWorkspaceVcsDiff': return executeCoreWorkspaceVcsReadOperation(ports.context, operation, args)
      case 'getGlobalMemorySummary': case 'listGlobalMemoryFiles': case 'readGlobalMemoryFile':
      case 'writeGlobalMemoryFile': case 'deleteGlobalMemoryFile': case 'searchGlobalMemory':
        return executeCoreGlobalMemoryOperation(ports.context, operation, args)
      case 'getUserProfile': case 'updateUserProfile':
        return executeCoreUserProfileOperation(ports.context, operation, args)
      case 'listVisualizations': case 'readVisualization': case 'readVisualizationViewState': case 'saveVisualizationViewState':
        return executeCoreVisualizationOperation({ context: ports.context, listSessions: ports.listSessions }, operation, args)
      default: return executeCoreWorkspaceMemoryOperation(ports.context, operation, args)
    }
  }
  return Object.assign(dispatch, { capabilities: (principal: 'owner' | 'paired') => coreDomainCapabilities(principal, { ...installed, profileAccess: ports.profileAccess?.configured() === true }) })
}
