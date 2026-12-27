import type { AgentContextUsageSnapshot, AgentSessionMeta } from '@profer/shared'
import type { AgentHostRun, RunAnswer, RunEvent, RunResult, StartRunInput } from './ports'

/** 终端只拿会话摘要和可选项，不能携带渠道密钥、MCP 配置或内部提示词。 */
export type TerminalWorkspace = { id: string; slug: string; name: string; rootPath?: string }
export type TerminalSessionInput = Partial<Pick<AgentSessionMeta, 'title' | 'channelId' | 'modelId' | 'presetReference'>> & { workspaceId: string }
export type TerminalChange =
  | { presetReference: NonNullable<AgentSessionMeta['presetReference']> }
  | { channelId: string; modelId: string }
  | { openAIThinkingLevel: AgentSessionMeta['openAIThinkingLevel'] }
  | { title: string }
  | { permissionMode: NonNullable<AgentSessionMeta['permissionMode']> }
export interface TerminalCatalog {
  presets: { name: string; description?: string; reference: NonNullable<AgentSessionMeta['presetReference']>; active?: boolean }[]
  skills: { slug: string; description?: string; name?: string }[]
  mcp: { name: string; enabled: boolean; status?: string; tools?: string[] }[]
  models: { channelId: string; channelName: string; modelId: string; name?: string }[]
  thinking: { level: AgentSessionMeta['openAIThinkingLevel']; options: NonNullable<AgentSessionMeta['openAIThinkingLevel']>[] }
  permission: { mode: AgentSessionMeta['permissionMode']; options: NonNullable<AgentSessionMeta['permissionMode']>[] }
}
export interface SessionObserver {
  reset(meta: AgentSessionMeta, messages: unknown[], running: boolean, usage?: AgentContextUsageSnapshot | null): void
  metadata(meta: AgentSessionMeta): void
  message(value: unknown, usage?: AgentContextUsageSnapshot): void
  started(): void
  finished(status: RunResult['status'], error?: string): void
  interaction(event: RunEvent): void
  resolved(id: string): void
  failed(error: unknown): void
}

export interface SessionFollower {
  readonly running: boolean
  respond(requestId: string, answer: RunAnswer): Promise<boolean>
}

export interface TerminalHost {
  /** 只观察，不拥有运行；撤销 signal 不得取消执行。 */
  follow?(sessionId: string, observer: SessionObserver, signal: AbortSignal): Promise<SessionFollower>
  workspaces: { list(): Promise<TerminalWorkspace[]> }
  sessions: {
    list(): Promise<AgentSessionMeta[]>
    get(id: string): Promise<AgentSessionMeta | undefined>
    create(input: TerminalSessionInput): Promise<AgentSessionMeta>
    messages(id: string): Promise<unknown[]>
    configure(id: string, change: TerminalChange, expectedRevision?: number): Promise<AgentSessionMeta>
    catalog(id: string): Promise<TerminalCatalog>
    restartMcp(id: string, name: string): Promise<void>
    /** 从指定消息（inclusive）分叉出新会话；省略锚点时复制全部历史。 */
    fork(id: string, upToMessageUuid?: string): Promise<AgentSessionMeta>
    /** 对话回退：保留到指定消息（inclusive）；省略锚点时清空整个对话。 */
    rewind(id: string, assistantMessageUuid?: string): Promise<{ remainingMessages: number }>
  }
  runs: { start(input: StartRunInput): Promise<AgentHostRun> }
  close(): Promise<void>
}
