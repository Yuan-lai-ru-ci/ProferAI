/// <reference path="./pdfjs-worker.d.ts" />
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { AgentHostRunStartError, AgentHostStartRejectedError, createRunService, type AgentHostPorts, type StartRunInput } from '@profer/agent-host'
import { createAgentRunContext } from '@profer/agent-runtime'
import { acquireCoreExecutionLock } from '@profer/session-store/execution-lock'
import { assertPiExecution, classifyAgentHistory, type AgentSessionMeta, type ProferEvent, type ChannelCreateInput } from '@profer/shared'
import { programmaticCapabilities } from './programmatic-capabilities'
import { stopCoreAgent } from './agent-stop-operation'
import { parseCoreConfig, type CoreChannelConfig, type CoreConfig } from './config'
import { seedCoreBuiltinGlobalSkills } from './default-skills'
import { admitCoreRun } from './run-admission'
import { createCoreAgentRuntime, type CoreAgentRuntime } from './runtime'

export { discoverCoreModels } from './channel-probe'
export type { CoreChannelConfig } from './config'
export type { AgentHostRun, RunAnswer, RunResult, RunEvent, StartRunInput } from '@profer/agent-host'

export interface ProgrammaticHostOptions {
  configDir: string
  channels?: CoreChannelConfig[]
  interactive?: boolean
  interactionTimeoutMs?: number
}

export type ProgrammaticHost = Awaited<ReturnType<typeof openProgrammaticHost>>
export interface ProgrammaticSessionInput {
  workspaceId: string
  title?: string
  channelId?: string
  modelId?: string
  presetReference?: AgentSessionMeta['presetReference']
}

/** 仅 CLI 显式调用。进程内 SDK 不继承宿主进程的 argv、监听设置或渠道。 */
export function readProgrammaticChannels(): CoreChannelConfig[] | undefined {
  const raw = process.env.PROFER_CORE_CHANNELS_JSON
  if (!raw) return undefined
  try { return parseCoreConfig({ argv: [], env: { PROFER_CORE_CHANNELS_JSON: raw } }).channels }
  catch { throw new Error('PROFER_CORE_CHANNELS_JSON 配置无效') }
}

const triggerFor = (requestId: string) => `programmatic:${requestId}`

function runtimePorts(runtime: CoreAgentRuntime, options: ProgrammaticHostOptions): AgentHostPorts {
  const active = new Map<string, string>()
  return {
    interactivity: options.interactive ? 'supported' : 'unsupported',
    interactionTimeoutMs: options.interactionTimeoutMs,
    validateStart({ sessionId, requestId }) {
      runtime.assertAcceptingRuns()
      const meta = runtime.sessions.getMeta(sessionId)
      if (!meta || runtime.deletions.isWriteBlocked(sessionId)) throw new AgentHostRunStartError('session_missing', '会话不存在或正在删除')
      if (runtime.coordinator.ownership.getOwner(sessionId)) throw new AgentHostRunStartError('session_busy', '会话仍被上一轮占用')
      assertPiExecution(undefined, classifyAgentHistory(meta.agentRuntime))
      // 跨实例重试不重新执行；当前实例的幂等复用由运行服务处理。
      const previous = runtime.listRuns().find(run => run.triggerId === triggerFor(requestId))
      if (previous) throw new AgentHostStartRejectedError('request_replayed', `请求已关联运行 ${previous.id}，请核对原会话，未重新执行`)
    },
    async execute({ sessionId, runId, requestId, prompt }, callbacks) {
      const meta = runtime.sessions.getMeta(sessionId)
      if (!meta) throw new Error('SESSION_NOT_FOUND')
      const source = { type: 'request' as const, id: requestId }
      const context = createAgentRunContext({ sessionId, initiator: 'external', triggerId: triggerFor(requestId),
        taskOrigin: { actor: { type: 'external', id: 'programmatic' }, source },
        taskAuthorization: { kind: 'external', sourceRef: source } }, randomUUID)
      const query = runtime.createQuery(meta, prompt, { context })
      // 交互事件独立于 Provider 消息，需在准入前订阅，并同时校验会话与执行身份。
      const unsubscribe = runtime.subscribe(frame => {
        if (frame.sessionId !== sessionId || frame.type !== 'runtime') return
        const payload = frame.payload as { kind?: string; event?: ProferEvent }
        const event = payload?.kind === 'profer_event' ? payload.event : undefined
        if (event?.type !== 'permission_request' && event?.type !== 'ask_user_request' && event?.type !== 'exit_plan_mode_request') return
        const request = event.request
        if (request.runId === runId && request.sessionId === sessionId) {
          callbacks.onInteraction?.({ type: event.type, requestId: request.requestId, data: request })
        }
      })
      active.set(runId, sessionId)
      try {
        const { admitted, handle } = admitCoreRun(runtime, { ...query, runId }, {
          onEvent(event) {
            if (event.type === 'message') callbacks.onMessage?.(event.message)
            if (event.type === 'stream_payload' && event.payload.kind === 'sdk_message') callbacks.onMessage?.(event.payload.message)
          },
          onMessage: message => callbacks.onMessage?.(message),
        })
        try { await admitted } catch (error) {
          await handle.promise.catch(() => undefined)
          throw error
        }
        callbacks.onAdmitted?.()
        return await handle.promise
      } finally {
        unsubscribe()
        active.delete(runId)
      }
    },
    async stop(runId) {
      const sessionId = active.get(runId)
      if (sessionId) await stopCoreAgent(runtime, sessionId, runId)
    },
    async respond(runId, requestId, answer) {
      const sessionId = active.get(runId)
      if (!sessionId) return false
      if ('decision' in answer) return runtime.respondToPermission(sessionId, requestId, answer.decision, false, runId)
      if ('answers' in answer) return (await runtime.askUser.respondToAskUser(requestId, answer.answers, { sessionId, runId })) === sessionId
      return runtime.respondExitPlan({ sessionId, runId, requestId, action: answer.approved ? 'approve_edit' : 'deny' })
    },
  }
}

/** 与桌面、独立 Core 共用写锁；不创建 Server、不发布 owner、不注册进程级退出钩子。 */
export async function openProgrammaticHost(options: ProgrammaticHostOptions) {
  if (typeof options?.configDir !== 'string' || !options.configDir.trim()) throw new Error('必须明确指定 configDir')
  if (options.interactionTimeoutMs !== undefined && (!Number.isSafeInteger(options.interactionTimeoutMs) || options.interactionTimeoutMs <= 0 || options.interactionTimeoutMs > 2_147_483_647)) throw new Error('交互超时必须为正整数毫秒且不超过系统计时上限')
  if (process.platform === 'win32') throw new Error('本地运行暂不支持 Windows 原生写锁')
  const configDir = resolve(options.configDir)
  const config: CoreConfig = {
    configDir, host: '127.0.0.1', port: 0, profile: 'embedded', automationScheduling: false,
    workspaceRoot: join(configDir, 'agent-workspaces'), channels: options.channels,
    desktopWorkspaceIndexPath: join(configDir, 'agent-workspaces.json'), desktopWorkspaceIndexWritable: true,
  }
  const release = acquireCoreExecutionLock(configDir)
  let runtime: CoreAgentRuntime
  try {
    seedCoreBuiltinGlobalSkills(config)
    runtime = createCoreAgentRuntime(config, { programmatic: true })
  } catch (error) {
    release()
    throw error
  }
  return bindProgrammaticHost(runtime, config, options, release)
}

/** 借用独立 Core 时只关闭本连接的运行服务；只有本地实例持有 release。 */
export function bindProgrammaticHost(runtime: CoreAgentRuntime, config: CoreConfig, options: ProgrammaticHostOptions, release?: () => void) {
  const service = createRunService(runtimePorts(runtime, options))
  let closing: Promise<void> | undefined
  const ensureOpen = () => { if (closing) throw new Error('运行实例已关闭') }
  async function shutdown() {
    if (release) runtime.beginShutdown()
    await service.shutdown()
    if (!release) return
    await runtime.shutdown()
    if (runtime.coordinator.ownership.ownerCount()) throw new Error('仍有运行资源未退出，保留写锁')
    runtime.sessions.flushSync()
    release()
  }
  return {
    channels: {
      async list() { ensureOpen(); return structuredClone(runtime.channels) },
      async add(input: ChannelCreateInput) { ensureOpen(); return runtime.createChannel(input).id },
      async rotate(id: string, apiKey: string) { ensureOpen(); runtime.updateChannel(id, { apiKey }) },
    },
    workspaces: {
      async list() { ensureOpen(); return structuredClone(runtime.workspaces.list()) },
      async createManaged(name: string) { ensureOpen(); return structuredClone(runtime.workspaces.createManaged(name)) },
    },
    sessions: {
      ...programmaticCapabilities(runtime, config, ensureOpen),
      async create({ workspaceId, title, channelId, modelId, presetReference }: ProgrammaticSessionInput) {
        ensureOpen()
        return structuredClone(runtime.createConfiguredSession({ workspaceId, title, channelId, modelId, presetReference }))
      },
      async get(id: string) { ensureOpen(); return structuredClone(runtime.sessions.getMeta(id)) },
      async messages(id: string) {
        ensureOpen()
        if (!runtime.sessions.getMeta(id)) throw new Error('SESSION_NOT_FOUND')
        return structuredClone([...runtime.sessions.readMessages(id)])
      },
    },
    runs: {
      async start(input: StartRunInput) { ensureOpen(); return service.start(input) },
      async get(runId: string) { ensureOpen(); return service.get(runId) },
    },
    close() { return closing ??= shutdown() },
  }
}
