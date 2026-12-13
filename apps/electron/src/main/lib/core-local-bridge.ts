import { showCoreAutomationTerminal } from './core-automation-desktop-notification'
import { isLocalCoreEnabled } from './core-local-mode'
import type { AgentSendInput, AgentSessionMeta, Channel } from '@profer/shared'
import { createAgentRunContext, type CredentialPort } from '@profer/agent-runtime'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import { validateAgentSendBinding } from './agent-send-binding'
import { resolveCredentialPreflightTypedError } from './agent-preflight-typed-errors'
import type { CoreAgentEvent, CoreMessageOptions } from './core-client'
import { CoreClient } from './core-client'
import { AGENT_IPC_CHANNELS, AUTOMATION_IPC_CHANNELS, turnResourceOptions } from '@profer/shared'
import { invalidatesAgentActivity, isAgentCatalogPayload } from './agent-window-delivery'
import { projectRemoteRunEvent } from './core-run-projection'
import { invalidateWorkspaceLocation } from './workspace-locator'
import { configureCoreHostConnection } from './core-host-connection'
import { observeCoreSessionMirrorPayload } from './core-session-mirror'

let publishLocal: (channel: string, payload?: unknown) => void = () => {}
/** 本机 Core 启动失败的原始原因；仅用于把“未就绪”变成可诊断的信息。 */
let localCoreStartFailure: string | null = null
export function setLocalCoreStartFailure(message: string | null): void { localCoreStartFailure = message }
export function getLocalCoreStartFailure(): string | null { return localCoreStartFailure }
export function setLocalCorePublisher(publish: typeof publishLocal): void { publishLocal = publish }

export type LocalCoreSessionEventHandler = (event: CoreAgentEvent) => void

let client: CoreClient | null = null
let unsubscribe: (() => void) | undefined
let unsubscribeSnapshot: (() => void) | undefined
let unsubscribeAutomation: (() => void) | undefined
let unsubscribeWorkspace: (() => void) | undefined
const handlers = new Map<string, LocalCoreSessionEventHandler>()
const activeSessions = new Set<string>()

export function attachLocalCoreClient(next: CoreClient, publishSession: (channel: string, sessionId: string, payload: unknown) => void = (channel, _sessionId, payload) => publishLocal(channel, payload)): void {
  unsubscribe?.()
  unsubscribeSnapshot?.()
  unsubscribeAutomation?.()
  unsubscribeWorkspace?.()
  client = next
  configureCoreHostConnection(next, {
    contentRoot: join(app.getPath('temp'), 'profer-core-host'),
    sessionId: value => value,
    isCurrent: () => client === next,
    emitPreview: (sessionId, payload) => publishSession(AGENT_IPC_CHANNELS.STREAM_EVENT, sessionId, { sessionId, payload }),
  })
  const publish = (channel: string, payload?: unknown) => { if (client === next) publishLocal(channel, payload) }
  unsubscribe = next.addEventListener(event => {
    if (client !== next) return
    const payload = event.payload as { kind?: string; event?: { type?: string; state?: import('@profer/shared').AgentGoalState } }
    // 飞书镜像只关心已绑定会话；未接线时是 no-op，不影响事件分发。
    observeCoreSessionMirrorPayload(event.sessionId, payload)
    if (payload?.event?.type === 'runtime_started') activeSessions.add(event.sessionId)
    if (payload?.event?.type === 'run_completed' || payload?.event?.type === 'runtime_idle' || payload?.kind === 'run_error') activeSessions.delete(event.sessionId)
    if (invalidatesAgentActivity(payload)) publishSession(AGENT_IPC_CHANNELS.SESSION_ACTIVITY_INVALIDATED, event.sessionId, { sessionId: event.sessionId })
    // Goal 是独立的会话状态投影；活跃 run handler 仍收原帧，但不能旁路全局 Goal channel。
    // cleared 快照必须保留 owner/revision，renderer 才能归档并拒绝迟到旧状态。
    if (payload?.event?.type === 'goal_state') {
      publish(AGENT_IPC_CHANNELS.GOAL_EVENT, { sessionId: event.sessionId, state: payload.event.state })
      handlers.get(event.sessionId)?.(event)
      return
    }
    // 进程登记变化只驱动桌面进程面板刷新，不进入消息事件投影。
    if (payload?.event?.type === 'runtime_processes_changed') {
      publish(AGENT_IPC_CHANNELS.RUNTIME_PROCESSES_CHANGED, { sessionId: event.sessionId })
      return
    }
    const handler = handlers.get(event.sessionId)
    if (handler) { handler(event); return }
    const projected = projectRemoteRunEvent(event, event.sessionId)
    if (projected?.eventPayload) {
      const frame = { sessionId: event.sessionId, payload: projected.eventPayload }
      if (isAgentCatalogPayload(payload)) publish(AGENT_IPC_CHANNELS.STREAM_EVENT, frame)
      else publishSession(AGENT_IPC_CHANNELS.STREAM_EVENT, event.sessionId, frame)
    }
    if (projected?.completion) publishSession(AGENT_IPC_CHANNELS.STREAM_COMPLETE, event.sessionId, projected.completion)
    if (projected?.error) publishSession(AGENT_IPC_CHANNELS.STREAM_ERROR, event.sessionId, { sessionId: event.sessionId, error: projected.error })
  })
  unsubscribeSnapshot = next.addSnapshotListener(snapshot => {
    if (client !== next) return
    activeSessions.clear()
    for (const run of snapshot.runs ?? []) if (['running', 'waiting', 'queued'].includes(run.status) && run.sessionRef && !(snapshot.tombstones ?? []).some(item => item.sessionId === run.sessionRef)) activeSessions.add(run.sessionRef)
    for (const goal of snapshot.goals) publish(AGENT_IPC_CHANNELS.GOAL_EVENT, { sessionId: goal.sessionId, state: goal })
    for (const pending of snapshot.pending) {
      const requests = [...pending.permissions.map(request => ({ type: 'permission_request', request })), ...pending.askUsers.map(request => ({ type: 'ask_user_request', request })), ...pending.exitPlans.map(request => ({ type: 'exit_plan_mode_request', request }))]
      for (const event of requests) publishSession(AGENT_IPC_CHANNELS.STREAM_EVENT, pending.sessionId, { sessionId: pending.sessionId, payload: { kind: 'profer_event', event } })
    }
    publish(AUTOMATION_IPC_CHANNELS.CHANGED)
    invalidateWorkspaceLocation()
    publish(AGENT_IPC_CHANNELS.WORKSPACES_CHANGED)
  })
  unsubscribeAutomation = next.addAutomationEventListener(payload => {
    if (client !== next) return
    const identity = payload && typeof payload === 'object' && 'coreId' in payload && typeof payload.coreId === 'string' ? payload.coreId : 'local'
    showCoreAutomationTerminal(identity, payload)
    publish(AUTOMATION_IPC_CHANNELS.CHANGED)
  })
  unsubscribeWorkspace = next.addWorkspaceEventListener(() => {
    if (client !== next) return
    invalidateWorkspaceLocation()
    publish(AGENT_IPC_CHANNELS.WORKSPACES_CHANGED)
  })
}

export function detachLocalCoreClient(closeClient = true): void {
  unsubscribe?.()
  unsubscribeSnapshot?.()
  unsubscribeAutomation?.()
  unsubscribeWorkspace?.()
  unsubscribeWorkspace = undefined
  unsubscribeSnapshot = undefined
  unsubscribeAutomation = undefined
  unsubscribe = undefined
  if (closeClient) client?.close()
  client = null
  handlers.clear()
  activeSessions.clear()
}

export function getLocalCoreClient(): CoreClient | null {
  return client
}

/** 本机 Core 客户端未就绪时明确报错；桌面直跑不进入该分支。 */
export function shouldUseLocalCorePi(runtime: string | undefined, enabled = isLocalCoreEnabled()): boolean {
  if ((runtime !== 'pi' && runtime !== 'claude') || (!enabled && !client)) return false
  if (!client) throw new Error('本地 Core 尚未就绪或启动失败，请检查启动日志后重试')
  return true
}

export function isLocalCoreSessionActive(sessionId: string): boolean {
  return activeSessions.has(sessionId)
}

export function registerLocalCoreSession(sessionId: string, handler: LocalCoreSessionEventHandler): () => void {
  handlers.set(sessionId, handler)
  activeSessions.add(sessionId)
  return () => {
    if (handlers.get(sessionId) === handler) handlers.delete(sessionId)
    activeSessions.delete(sessionId)
  }
}

/** 复用桌面入口的绑定校验与请求级凭据解析，旧会话的过期渠道不能覆盖本次选择。 */
export async function prepareLocalCoreMessage(input: AgentSendInput, deps: {
  getSession(sessionId: string): AgentSessionMeta | undefined
  getChannel(channelId: string): Channel | undefined
  credentials: CredentialPort
}): Promise<CoreMessageOptions> {
  const session = deps.getSession(input.sessionId)
  const binding = validateAgentSendBinding(input, session, true, deps.getChannel(input.channelId))
  if (!binding.ok) throw new Error(`${binding.code}: ${binding.message}`)
  const result = await deps.credentials.resolve({ sessionId: input.sessionId, runtime: input.agentRuntime ?? session?.agentRuntime ?? 'pi', channelId: input.channelId, modelId: input.modelId })
  if (!result.ok) {
    const detail = resolveCredentialPreflightTypedError(result.code)
    throw new Error(`${result.code}: ${detail?.message ?? '无法解析当前渠道凭据'}`)
  }
  const uuid = input.uuid ?? randomUUID()
  return {
    channelId: input.channelId,
    modelId: input.modelId,
    uuid,
    rawUserMessage: input.rawUserMessage ?? input.userMessage,
    ...turnResourceOptions(input),
    ...((input.agentRuntime ?? session?.agentRuntime) === 'pi' && input.userMessage.trim() === '/compact' ? { compactRequest: true } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
    context: createAgentRunContext({ ...input, uuid }, randomUUID),
    credentials: result.credentials,
  }
}

/** 独立 Core 持有渠道凭据，桌面只校验绑定并发送标识。 */
export async function prepareIndependentCoreMessage(input: AgentSendInput, core: Pick<CoreClient, 'getSessionDetail' | 'listChannels'>, assertCurrent: () => void): Promise<CoreMessageOptions> {
  const [{ session }, channels] = await Promise.all([core.getSessionDetail(input.sessionId), core.listChannels()])
  assertCurrent()
  if (session.agentRuntime !== 'pi' && session.agentRuntime !== 'claude') throw new Error('独立 Core 不支持此 Agent runtime')
  const selected = channels.find(channel => channel.id === input.channelId)
  const channel = selected && { ...selected, models: selected.models ?? [], enabled: selected.enabled !== false }
  const binding = validateAgentSendBinding(input, session as AgentSessionMeta, true, channel as Channel | undefined)
  if (!binding.ok) throw new Error(`${binding.code}: ${binding.message}`)
  const uuid = input.uuid ?? randomUUID()
  return { channelId: input.channelId, modelId: input.modelId, uuid, rawUserMessage: input.rawUserMessage ?? input.userMessage,
    ...turnResourceOptions(input),
    ...(session.agentRuntime === 'pi' && input.userMessage.trim() === '/compact' ? { compactRequest: true } : {}),
    startedAt: input.startedAt, context: createAgentRunContext({ ...input, uuid }, randomUUID) }
}

export async function sendLocalCoreMessage(sessionId: string, prompt: string, options?: CoreMessageOptions, beforeSend?: () => Promise<void>): Promise<void> {
  if (!client) throw new Error('本地 Core 尚未启动')
  try {
    await client.sendMessage(sessionId, prompt, options, undefined, beforeSend)
  } catch (error) {
    activeSessions.delete(sessionId)
    throw error
  }
}

export async function stopLocalCoreSession(sessionId: string): Promise<void> {
  if (!client) return
  await client.stop(sessionId)
}
