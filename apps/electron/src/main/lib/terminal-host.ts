import { extractSkillMentions } from './skill-routing'
import { createRunService, isValidAnswer, turnMessageText, type RunAnswer, type RunInteractionRequest, type TerminalHost } from '@profer/agent-host'
import { assertPiExecution, classifyAgentHistory, type ProferEvent } from '@profer/shared'
import { messageTurnId, type AgentRunOutcome } from '@profer/agent-runtime'
import { getAgentRuntimeRunFacts } from './agent-runtime-host'
import { getSettings } from './settings-service'
import { getAgentWorkspace, listAgentWorkspaces } from './agent-workspace-manager'
import { listAgentSessions, getAgentSessionMeta, createAgentSession, getAgentSessionSDKMessages } from './agent-session-manager'
import { publishAgentSessionProjection } from './agent-session-ui-projection-publisher'
import { listSwitchableChannels } from './bridge-model-utils'
import { resolvePresetReference, presetReferenceForId, getDefaultPresetId } from './agent-preset-manager'
import { agentEventBus, getDesktopActiveRunId, findAgentRunForTrigger, getActiveAssistantFrame, getAgentContextUsageSnapshot, runAgentRuntimeHeadless, emitSessionStreamEvent, getAgentSessionActivity } from './agent-service'
import { permissionService } from './agent-permission-service'
import { askUserService } from './agent-ask-user-service'
import { exitPlanService } from './agent-exit-plan-service'
import { desktopTerminalCapabilities, terminalContext } from './terminal-capabilities'

async function respondDesktop(sessionId: string, runId: string, requestId: string, answer: RunAnswer) {
  if (getDesktopActiveRunId(sessionId) !== runId) return false
  const matches = (r: { sessionId: string; requestId: string; runId?: string }) => r.requestId === requestId && r.sessionId === sessionId && (!r.runId || r.runId === runId)
  const emit = (event: ProferEvent) => emitSessionStreamEvent(sessionId, { kind: 'profer_event', event })
  if ('decision' in answer) {
    if (!permissionService.getPendingRequests().some(matches) || permissionService.respondToPermission(requestId, answer.decision, false) !== sessionId) return false
    emit({ type: 'permission_resolved', requestId, behavior: answer.decision })
  } else if ('answers' in answer) {
    const request = askUserService.getPendingRequests().find(matches)
    if (!request || await askUserService.respondToAskUser(requestId, answer.answers, { sessionId, runId: request.runId }) !== sessionId) return false
    emit({ type: 'ask_user_resolved', requestId })
  } else {
    const request = exitPlanService.getPendingRequests().find(matches)
    if (!request) return false
    const result = exitPlanService.respondToExitPlanMode({ requestId, sessionId, runId: request.runId, action: answer.approved ? 'approve_edit' : 'deny' })
    if (result?.sessionId !== sessionId) return false
    emit({ type: 'exit_plan_mode_resolved', requestId })
    if (result.targetMode) emit({ type: 'permission_mode_changed', mode: result.targetMode })
  }
  return true
}

/** 只向已批准的本机连接开放。模型和工具始终在桌面原来的 runtime 中解析和执行。 */
export function createDesktopTerminalHost(): TerminalHost {
  const active = new Map<string, { sessionId: string; abort: AbortController; done: Promise<void>; requests: Set<string> }>()
  const runs = createRunService({
    sessions: { get: getAgentSessionMeta }, interactivity: 'supported',
    restoreResult({ sessionId, requestId, prompt }) {
      const previous = findAgentRunForTrigger(messageTurnId(sessionId, requestId))
      if (!previous) return
      if (previous.sessionRef !== sessionId) throw new Error('原请求会话不匹配')
      const { status, id: runId } = previous
      if (status !== 'completed' && status !== 'stopped' && status !== 'failed') throw new Error('此请求仍在运行，请续接原会话')
      const messages = getAgentSessionSDKMessages(sessionId).filter(m => m._provenance?.runId === runId)
      const original = messages.find(m => m.type === 'user' && m.uuid === requestId)
      if (turnMessageText(original, 'user') !== prompt) throw new Error('无法确认相同的请求正文，未重新执行')
      const last = messages.findLast(m => m.type === 'assistant')
      return { runId, sessionId, status, text: turnMessageText(last, 'assistant') ?? '', error: previous.failureReason }
    },
    validateStart({ sessionId }) {
      const { session } = terminalContext(sessionId)
      assertPiExecution('pi', classifyAgentHistory(session.agentRuntime))
      const state = getAgentSessionActivity(sessionId)
      if (state.active || state.parked) throw new Error('此会话正在执行，请等待完成')
    },
    async execute({ sessionId, runId, requestId, prompt }, callbacks) {
      const { session } = terminalContext(sessionId)
      if (!session.channelId) throw new Error('请用 /model 选择渠道与模型')
      const abort = new AbortController()
      // 桌面原有待答服务以 sessionId + requestId 为键。只认当前执行期间事件总线发出的请求，
      // 不改变桌面端原来的答复契约，也不会领走此前尚未结束的其他请求。
      const requests = new Set<string>()
      const off = agentEventBus.on((id, payload) => {
        if (id !== sessionId) return
        if (payload.kind === 'sdk_message') callbacks.onMessage?.(payload.message)
        if (payload.kind !== 'profer_event') return
        const event = payload.event
        if (event.type === 'permission_resolved' || event.type === 'ask_user_resolved' || event.type === 'exit_plan_mode_resolved') {
          callbacks.onInteractionResolved?.(event.requestId)
          return
        }
        if (event.type !== 'permission_request' && event.type !== 'ask_user_request' && event.type !== 'exit_plan_mode_request') return
        const req = event.request
        if (req.sessionId !== sessionId || (req.runId ?? getAgentRuntimeRunFacts(id)?.sourceRunId) !== runId) return
        requests.add(req.requestId)
        callbacks.onInteraction?.({ type: event.type, requestId: req.requestId, data: req })
      })
      let outcome: AgentRunOutcome = { status: 'failed', error: '桌面未返回运行结果' }
      const done = runAgentRuntimeHeadless({ sessionId, channelId: session.channelId, workspaceId: session.workspaceId, modelId: session.modelId,
        userMessage: prompt, mentionedSkills: extractSkillMentions(prompt), mentionedMcpServers: [...prompt.matchAll(/(?:^|\s)#mcp:([\w.-]+)/gu)].map(match => match[1]!), agentRuntime: 'pi', initiator: 'user', uuid: requestId, startedAt: Date.now() }, {
        onTitleUpdated() {}, onError: error => callbacks.onError?.(error),
        onComplete(_, fields) {
          if (fields?.stoppedByUser || fields?.outcomeStatus === 'stopped') outcome = { status: 'stopped' }
          else if (fields?.outcomeStatus === 'failed' || fields?.endReason === 'error') outcome = { status: 'failed', error: fields.resultErrors?.join('\n') || '运行失败' }
          else outcome = { status: 'completed' }
        },
      }, { runId, signal: abort.signal, onAdmitted: () => callbacks.onAdmitted?.() })
      active.set(runId, { sessionId, abort, done, requests })
      try { await done; return outcome }
      finally { off(); active.delete(runId) }
    },
    async stop(runId) {
      const run = active.get(runId)
      if (!run) return
      run.abort.abort('stopped_by_user')
      await run.done
    },
    async respond(runId, requestId, answer) {
      const sessionId = active.get(runId)?.sessionId
      if (!sessionId || !active.get(runId)?.requests.has(requestId)) return false
      return respondDesktop(sessionId, runId, requestId, answer)
    },
  })
  return {
    follow: followDesktop,
    workspaces: { async list() { return listAgentWorkspaces().filter(w => !w.isDeleted) } },
    sessions: {
      ...desktopTerminalCapabilities(),
      async list() { return listAgentSessions().filter(s => !s.draft && s.workspaceId && getAgentWorkspace(s.workspaceId)) },
      async get(id) { return getAgentSessionMeta(id) },
      async messages(id) { terminalContext(id); return getAgentSessionSDKMessages(id) },
      async create(input) {
        const space = getAgentWorkspace(input.workspaceId)
        if (!space || space.isDeleted) throw new Error('找不到工作区')
        const settings = getSettings()
        const channels = listSwitchableChannels('pi')
        const channel = input.channelId ? channels.find(c => c.id === input.channelId) : channels.find(c => c.id === settings.agentChannelId) ?? channels[0]
        if (input.channelId && !channel) throw new Error('渠道不可用')
        const models = channel?.models.filter(m => m.enabled) ?? []
        const model = input.modelId ? models.find(m => m.id === input.modelId) : models.find(m => m.id === settings.agentModelId) ?? models[0]
        if (input.modelId && !model) throw new Error('该渠道没有启用此模型')
        const presetId = input.presetReference?.presetId ?? getDefaultPresetId(space.slug)
        if (input.presetReference) {
          resolvePresetReference(input.presetReference, space.slug)
          if (presetReferenceForId(space.slug, presetId).presetScope !== input.presetReference.presetScope) throw new Error('预设作用域与工作区不匹配')
        }
        const meta = createAgentSession(undefined, channel?.id, space.id, model?.id, 'pi', false, presetId)
        publishAgentSessionProjection(meta)
        return meta
      },
    },
    runs, close: () => runs.shutdown(),
  }
}

/** 从主进程事件总线旁观，不注册 WebContents，不另启 runtime。 */
const followDesktop: NonNullable<TerminalHost['follow']> = async (sessionId, observer, signal) => {
  const usage = await getAgentContextUsageSnapshot(sessionId)
  signal.throwIfAborted()
  const { session } = terminalContext(sessionId)
  let runId = getDesktopActiveRunId(sessionId)
  let seq = 0
  const pending = new Map<string, RunInteractionRequest['type']>()
  function question(type: RunInteractionRequest['type'], request: { sessionId: string; requestId: string; runId?: string }) {
    if (!runId || request.sessionId !== sessionId || (request.runId && request.runId !== runId) || pending.has(request.requestId)) return
    pending.set(request.requestId, type)
    observer.interaction({ type, sessionId, runId, seq: ++seq, requestId: request.requestId, data: request })
  }
  // 历史、待答和安装监听均同步完成，中间没有 await。
  observer.reset(session, getAgentSessionSDKMessages(sessionId), !!runId, usage)
  if (runId) {
    const partial = getActiveAssistantFrame(sessionId)
    if (partial) observer.message(partial.message, partial.contextUsage)
    for (const req of permissionService.getPendingRequests()) question('permission_request', req)
    for (const req of askUserService.getPendingRequests()) question('ask_user_request', req)
    for (const req of exitPlanService.getPendingRequests()) question('exit_plan_mode_request', req)
  }
  const off = agentEventBus.on((id, payload) => {
    if (id !== sessionId || signal.aborted) return
    if (payload.kind === 'session_projection' && payload.operation === 'upsert') {
      const meta = getAgentSessionMeta(id)
      if (meta) observer.metadata(meta)
      return
    }
    const event = payload.kind === 'profer_event' ? payload.event : undefined
    const terminal = payload.kind === 'run_complete' ? payload.completion : event?.type === 'run_completed' ? event : undefined
    if (terminal) {
      if (!runId || terminal.runId !== runId) return
      pending.clear()
      runId = undefined
      observer.finished(terminal.outcomeStatus ?? (terminal.stoppedByUser ? 'stopped' : terminal.resultErrors?.length ? 'failed' : 'completed'), terminal.resultErrors?.[0])
      return
    }
    const current = getDesktopActiveRunId(id)
    if (!current) return
    if (current !== runId) {
      runId = current
      seq = 0
      pending.clear()
      observer.started()
    }
    if (payload.kind === 'sdk_message') observer.message(payload.message, payload.contextUsage)
    if (event?.type === 'permission_request' || event?.type === 'ask_user_request' || event?.type === 'exit_plan_mode_request') {
      question(event.type, event.request)
    } else if (event?.type === 'permission_resolved' || event?.type === 'ask_user_resolved' || event?.type === 'exit_plan_mode_resolved') {
      if (pending.delete(event.requestId)) observer.resolved(event.requestId)
    }
  })
  signal.addEventListener('abort', off, { once: true })
  return {
    get running() { return !!runId },
    async respond(requestId, answer) {
      const type = pending.get(requestId)
      if (signal.aborted || !runId || !type || !isValidAnswer(type, answer)) return false
      return respondDesktop(sessionId, runId, requestId, answer)
    },
  }
}
