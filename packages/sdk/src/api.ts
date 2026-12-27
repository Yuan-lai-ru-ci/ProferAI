import type { AgentHostRun, StartRunInput, TerminalSessionInput } from '@profer/agent-host'
import type { AgentSessionMeta, AgentWorkspace, ChannelCreateInput, SDKMessage } from '@profer/shared'

export type { AgentHostRun, RunAnswer, RunEvent, RunResult, StartRunInput } from '@profer/agent-host'
export type { AgentSessionMeta, AgentWorkspace, PresetReference, SDKMessage } from '@profer/shared'
export type ProgrammaticSessionInput = TerminalSessionInput & { storageLayout?: 'managed' }

/** SDK 自有渠道输入，与客户端共用模型和协议类型，不依赖服务端配置。 */
export type ProferChannelConfig = Pick<ChannelCreateInput, 'name' | 'provider' | 'apiKey'> & Partial<ChannelCreateInput> & {
  id: string
  forceBearerAuth?: boolean
  serverManaged?: boolean
  directDataPlane?: boolean
  codexOAuthCredentials?: Record<string, unknown>
  xaiOAuthCredentials?: Record<string, unknown>
}

export class ProferSdkError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProferSdkError'
    this.code = code
  }
}

/**
 * 调用请求标识必须由**可信宿主**生成（`runs.start` 的去重键）。
 * SDK 只提供一个生成器；用户的输入不得被当成用户身份或授权主体。
 */
export function createRequestId(): string {
  return globalThis.crypto.randomUUID()
}

// ---------------------------------------------------------------------------
// 公共类型（只描述 SDK 自己的形状，不重复宿主契约）
// ---------------------------------------------------------------------------

export interface ProferOpenOptions {
  /** 首版只支持进程内本地模式。 */
  mode: 'local'
  /** 本次实例的配置根（必填）；根下是 `agent-workspaces/` 与 `agent-workspaces.json`。 */
  configDir: string
  /** 可选的本机渠道目录；工作区和历史始终只使用 configDir。 */
  channelDir?: string
  /** 由调用方选择渠道；未传时读取指定配置根已保存的渠道。 */
  channels?: ProferChannelConfig[]
  /** 仅在新会话未指定渠道和模型时读取；偏好不在可用目录中则沿用默认选择。 */
  preferredModel?: () => { channelId: string; modelId: string } | undefined
  /** 是否声明支持交互（默认 false）。 */
  interactive?: boolean
  /** 宿主只有权限选择器、不支持结构化问答时传 false。 */
  askUser?: boolean
  /** 交互等待上限（毫秒）。 */
  interactionTimeoutMs?: number
}

export type ProferRun = AgentHostRun

export interface ProferWorkspaces {
  list(): Promise<AgentWorkspace[]>
  createManaged(name: string): Promise<AgentWorkspace>
  /** 按真实项目目录复用或登记；省略路径只解析默认托管工作区。 */
  resolveDirectory(cwd?: string): Promise<AgentWorkspace>
}

export interface ProferSessions {
  create(input: ProgrammaticSessionInput): Promise<AgentSessionMeta>
  /** 以项目绝对路径执行，记录仅保存在配置根，不在项目初始化配置。 */
  createInDirectory(cwd: string, input?: Omit<ProgrammaticSessionInput, 'workspaceId'>): Promise<AgentSessionMeta>
  get(sessionId: string): Promise<AgentSessionMeta | undefined>
  messages(sessionId: string): Promise<SDKMessage[]>
}

export interface ProferRuns {
  start(input: StartRunInput): Promise<ProferRun>
  get(runId: string): Promise<ProferRun | undefined>
}

export interface ProferApp {
  readonly workspaces: ProferWorkspaces
  readonly sessions: ProferSessions
  readonly runs: ProferRuns
  /** 关闭实例（幂等，共享同一等待结果）。关闭后不再接受新工作。 */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// Profer
// ---------------------------------------------------------------------------

export function createProfer(openHost: (options: ProferOpenOptions) => Promise<ProferApp>) {
  return { open }

  /** 打开一个本地实例（进程内，不拉起 Core，不监听端口）。 */
  async function open(options: ProferOpenOptions): Promise<ProferApp> {
    if (options.mode !== 'local') {
      throw new ProferSdkError('unsupported_mode', `不支持的 mode：${String((options as { mode?: unknown }).mode)}`)
    }
    if (typeof options.configDir !== 'string' || options.configDir.trim() === '') {
      throw new ProferSdkError('config_dir_required', 'open 必须提供明确的 configDir（不会隐式占用桌面默认目录）')
    }

    // 宿主自己校验 configDir / interactionTimeoutMs / 平台写锁。
    const host = await openHost({
      mode: options.mode,
      configDir: options.configDir,
      channels: options.channels,
      ...(options.channelDir ? { channelDir: options.channelDir } : {}),
      preferredModel: options.preferredModel,
      interactive: options.interactive ?? false,
      askUser: options.askUser,
      interactionTimeoutMs: options.interactionTimeoutMs,
    })

    let closed = false
    let closePromise: Promise<void> | undefined

    function assertOpen(): void {
      if (closed) throw new ProferSdkError('instance_closed', '实例已关闭，不接受新工作')
    }

    const workspaces: ProferWorkspaces = {
      async list() {
        assertOpen()
        return await host.workspaces.list()
      },
      async resolveDirectory(cwd) {
        assertOpen()
        return host.workspaces.resolveDirectory(cwd)
      },
      async createManaged(name) {
        assertOpen()
        if (typeof name !== 'string' || name.trim() === '') {
          throw new ProferSdkError('invalid_workspace_name', 'createManaged 需要非空名称')
        }
        return await host.workspaces.createManaged(name)
      },
    }

    const sessions: ProferSessions = {
      async create(input) {
        assertOpen()
        if (!input?.workspaceId) throw new ProferSdkError('workspace_required', 'sessions.create 需要 workspaceId')
        return await host.sessions.create(input)
      },
      async createInDirectory(cwd, input) {
        assertOpen()
        return host.sessions.createInDirectory(cwd, input)
      },
      async get(sessionId) {
        assertOpen()
        return await host.sessions.get(sessionId)
      },
      async messages(sessionId) {
        assertOpen()
        return await host.sessions.messages(sessionId)
      },
    }

    const runs: ProferRuns = {
      async start(input) {
        assertOpen()
        if (!input?.sessionId) throw new ProferSdkError('session_required', 'runs.start 需要 sessionId')
        if (!input?.requestId) {
          throw new ProferSdkError('request_id_required', 'runs.start 需要调用方生成的 requestId（用 createRequestId()）')
        }
        return host.runs.start(input)
      },
      async get(runId) {
        assertOpen()
        return host.runs.get(runId)
      },
    }

    return {
      workspaces,
      sessions,
      runs,
      // 由宿主负责收尾，重复关闭共享同一结果。
      close: () => {
        if (closePromise) return closePromise
        closed = true
        closePromise = host.close()
        return closePromise
      },
    }
  }
}
