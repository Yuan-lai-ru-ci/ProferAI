import type { RunAnswer, SessionObserver } from '@profer/agent-host'
import type { CoreAgentEvent, CoreClient, CoreSession } from './core-client'
import type { AgentSessionMeta } from '@profer/shared'
import { respondCoreInteraction, sdkMessage, type WirePayload } from './session-run'

/** 只投影终端所需的元数据。HTTP detail 使用 null 表示未配置，不能把 null 当成显式参数再提交。 */
export function sessionSummary(row: CoreSession): AgentSessionMeta {
  const { id, title, workspaceId, channelId, modelId, presetId, presetReference, permissionMode, agentRuntime } = row
  return { id, title, workspaceId: workspaceId ?? undefined, channelId: channelId ?? undefined,
    modelId: modelId ?? undefined, presetId: presetId ?? undefined, presetReference: presetReference ?? undefined,
    permissionMode, agentRuntime: agentRuntime === 'pi' || agentRuntime === 'claude' ? agentRuntime : undefined,
    createdAt: row.createdAt ?? 0, updatedAt: row.updatedAt ?? 0,
    revision: typeof row.revision === 'number' ? row.revision : undefined,
    archived: row.archived === true, draft: row.draft === true,
    openAIThinkingLevel: row.openAIThinkingLevel as AgentSessionMeta['openAIThinkingLevel'] }
}

/** 只跟随指定会话。消费既有 Core 游标，首屏和跨 epoch 时以同一水位的会话详情为准。 */
export async function followSession(client: CoreClient, sessionId: string, observer: SessionObserver, signal: AbortSignal) {
  signal.throwIfAborted()
  let runId: string | undefined
  let seq = 0
  const pending = new Map<string, string>()
  let restoring = true
  let generation = 0
  let cursor = ''
  const buffered: CoreAgentEvent[] = []
  function request(type: string, data: { sessionId: string; runId?: string; requestId: string }) {
    if (data.sessionId !== sessionId || !runId || data.runId !== runId || !data.requestId || pending.has(data.requestId)) return
    pending.set(data.requestId, type)
    observer.interaction({ type, data, sessionId, runId, requestId: data.requestId, seq: ++seq })
  }
  function receive(frame: CoreAgentEvent) {
    if (signal.aborted || frame.sessionId !== sessionId || frame.recovered || typeof frame.eventId !== 'string') return
    if (restoring) { buffered.push(frame); return }
    const [epoch, last] = cursor.split(':')
    const [next, number] = frame.eventId.split(':')
    if (next !== epoch || Number(number) <= Number(last)) return
    cursor = frame.eventId
    const payload = frame.payload as WirePayload | undefined
    if (!payload) return
    if (payload.kind === 'session_projection') {
      const { session, operation } = payload as { session?: CoreSession; operation?: string }
      if (operation === 'delete') { observer.failed(new Error('会话已删除，请使用 /sessions 切换。')); return }
      if (session?.id === sessionId) observer.metadata(sessionSummary(session))
      return
    }
    const event = payload.event
    if (event?.sessionId && event.sessionId !== sessionId) return
    const id = payload.runId ?? event?.runId ?? event?.request?.runId
    if (id && (event?.type === 'runtime_claimed' || event?.type === 'runtime_started')) {
      if (runId !== id) {
        pending.clear(); runId = id; seq = 0
        observer.started()
      }
      return
    }
    if (id && id !== runId) return
    if (event?.requestId && event.type && ['permission_resolved', 'ask_user_resolved', 'exit_plan_mode_resolved'].includes(event.type)) {
      if (pending.delete(event.requestId)) observer.resolved(event.requestId)
      return
    }
    if (!id || !runId) return
    const message = sdkMessage(payload)
    if (message) observer.message(message, payload.contextUsage)
    else if (event?.type === 'run_completed' && event.outcomeStatus) {
      pending.clear(); runId = undefined
      observer.finished(event.outcomeStatus, event.resultErrors?.[0])
    } else if (event?.request && event.type && ['permission_request', 'ask_user_request', 'exit_plan_mode_request'].includes(event.type)) {
      request(event.type, event.request)
    }
  }
  async function restore() {
    const current = ++generation
    restoring = true
    buffered.length = 0
    const state = await client.readSessionActivity(sessionId)
    if (signal.aborted || current !== generation) return
    if (state.meta.id !== sessionId || !state.cursor) throw new Error('Core 未提供同一会话的同步水位')
    cursor = state.cursor
    const run = state.run
    const previous = runId
    runId = run?.sessionRef === sessionId && ['queued', 'running', 'waiting'].includes(run.status) ? run.id : undefined
    pending.clear()
    observer.reset(sessionSummary(state.meta), state.messages, !!runId, state.usage)
    if (signal.aborted) return
    // 断开期间错过的终态不能仅表现为“空闲”；重复快照不再触发完成通知。
    if (previous && run?.id === previous && run.sessionRef === sessionId
      && (run.status === 'completed' || run.status === 'stopped' || run.status === 'failed')) {
      observer.finished(run.status, run.failureReason)
    }
    if (runId && state.partial) observer.message(state.partial)
    for (const item of state.permissions) request('permission_request', item)
    for (const item of state.askUsers) request('ask_user_request', item)
    for (const item of state.exitPlans) request('exit_plan_mode_request', item)
    restoring = false
    for (const item of buffered.splice(0)) receive(item)
  }
  const off = client.addEventListener(receive)
  // addSnapshotListener 首次同步回调可能是旧缓存，不能把它当成刚刚读取的会话状态。
  let registered = false
  const offSnapshot = client.addSnapshotListener(() => {
    if (registered) void restore().catch(error => { if (!signal.aborted) observer.failed(error) })
  })
  registered = true
  const close = () => { off(); offSnapshot(); pending.clear(); buffered.length = 0 }
  signal.addEventListener('abort', close, { once: true })
  try { await restore() } catch (error) { close(); throw error }
  return {
    get running() { return !!runId },
    async respond(id: string, value: RunAnswer) {
      if (signal.aborted || restoring || !runId || !pending.has(id) || client.connectionStatus !== 'open') return false
      const type = pending.get(id)
      if (type !== ('decision' in value ? 'permission_request' : 'answers' in value ? 'ask_user_request' : 'exit_plan_mode_request')) return false
      const target = runId
      const accepted = await respondCoreInteraction(client, sessionId, target, id, value)
      if (accepted && runId === target) pending.delete(id)
      return accepted
    },
  }
}
