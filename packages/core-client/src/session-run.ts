import { turnMessageText } from '@profer/agent-host'
import { createAgentRunContext, type AgentRun } from '@profer/agent-runtime'
import type { AgentHostRun, RunAnswer, RunEvent, RunResult, StartRunInput } from '@profer/agent-host'
import type { AskUserRequest, ExitPlanModeRequest, PermissionRequest } from '@profer/shared'
import type { CoreAgentEvent, CoreClient, CoreRecoverySnapshot } from './core-client'

interface Message {
  type?: string
  _partial?: boolean
  _provenance?: { runId?: string }
  message?: { content?: string | { type: string; text?: string }[] }
}
interface WireEvent {
  type?: string
  sessionId?: string
  runId?: string
  triggerId?: string
  requestId?: string
  request?: PermissionRequest | AskUserRequest | ExitPlanModeRequest
  outcomeStatus?: RunResult['status']
  resultErrors?: string[]
  payload?: { kind?: string; message?: Message }
}
export interface WirePayload { contextUsage?: import('@profer/shared').AgentContextUsageSnapshot; kind?: string; runId?: string; message?: Message; event?: WireEvent }

export function respondCoreInteraction(client: CoreClient, sessionId: string, runId: string, requestId: string, value: RunAnswer) {
  const identity = { sessionId, runId, requestId }
  if ('decision' in value) return client.respondPermission({ ...identity, behavior: value.decision })
  if ('answers' in value) return client.respondAskUser({ ...identity, answers: value.answers })
  return client.respondExitPlan({ ...identity, action: value.approved ? 'approve_edit' : 'deny' })
}

export function sdkMessage(payload: WirePayload) {
  const event = payload.event
  return payload.kind === 'sdk_message' ? payload.message
    : event?.type === 'stream_payload' && event.payload?.kind === 'sdk_message' ? event.payload.message : undefined
}

function assistantText(message: Message) {
  return message._partial ? '' : turnMessageText(message, 'assistant') ?? ''
}

/** 先订阅再发送：即使运行在 HTTP 受理回包前结束，也能按同一个 Core runId 对齐。
 * 这里只投影既有事件，不执行 provider，不因断线重发请求或取消 Core 上的运行。 */
export async function startClientRun(client: CoreClient, input: StartRunInput, lifetime: AbortSignal): Promise<AgentHostRun> {
  const { sessionId, requestId, prompt } = input
  if (!requestId.trim() || !prompt.trim()) throw new Error('请求标识与消息不能为空')
  await client.connect()
  lifetime.throwIfAborted()
  const context = createAgentRunContext({ sessionId, uuid: requestId, initiator: 'user' }, () => requestId)
  let runId = ''
  let text = ''
  let settled = false
  let seq = 0
  const result = Promise.withResolvers<RunResult>()
  let sink: ReadableStreamDefaultController<RunEvent> | undefined
  const stream = new ReadableStream<RunEvent>({
    start(controller) { sink = controller },
    cancel() { sink = undefined },
  }, { highWaterMark: 1000 })
  let started = false
  const pending = new Set<string>()
  let queued = false
  const early: CoreAgentEvent[] = []
  const unsubscribe: Array<() => void> = []
  function detach() {
    for (const remove of unsubscribe.splice(0)) remove()
    lifetime.removeEventListener('abort', onClose)
  }
  function emit(type: string, data?: unknown, id = requestId) {
    if (settled) return
    if (!sink) return
    // 只合并慢消费者的增量帧，最终消息和审批不可丢。
    if (type === 'message' && (data as Message)?._partial && (sink.desiredSize ?? 0) <= 0) return
    if (!queued) {
      queued = true
      sink.enqueue({ sessionId, runId, seq: ++seq, requestId, type: 'run_queued' })
    }
    sink.enqueue({ sessionId, runId, seq: ++seq, requestId: id, type, data })
  }
  function finish(status: RunResult['status'], error?: string, restore = false) {
    if (settled) return
    emit('run_finished', { status })
    settled = true
    detach()
    const complete = () => {
      result.resolve({ runId, sessionId, status, text, ...(error && { error }) })
      sink?.close()
    }
    if (!restore) { complete(); return }
    // 事件窗口已失效或命中已有请求，按来源只恢复当前轮，不能取下一轮的回复。
    void client.getMessages(sessionId).then(rows => {
      for (const row of rows as Message[]) {
        if (row._provenance?.runId !== runId) continue
        text = assistantText(row) || text
      }
    }).catch(() => {}).finally(complete)
  }
  function onClose() { finish('failed', '客户端已断开，请从原会话核对结果，未重发') }
  function receive(frame: CoreAgentEvent) {
    if (frame.sessionId !== sessionId || settled) return
    const payload = frame.payload as WirePayload | undefined
    if (!payload) return
    const event = payload.event
    if (event?.sessionId && event.sessionId !== sessionId) return
    if (!runId) {
      if (event?.triggerId === context.trigger.id && event.runId) {
        runId = event.runId
        for (const item of early.splice(0)) receive(item)
      } else {
        if (early.length < 1000) early.push(frame)
        return
      }
    }
    const request = event?.request
    const identity = payload.runId ?? event?.runId ?? request?.runId
    if (identity && identity !== runId) return
    if (event?.requestId && event.type && ['permission_resolved', 'ask_user_resolved', 'exit_plan_mode_resolved'].includes(event.type)) {
      if (pending.delete(event.requestId)) emit('interaction_resolved_elsewhere', undefined, event.requestId)
      return
    }
    if (identity !== runId) return
    const message = sdkMessage(payload)
    if (message) {
      text = assistantText(message) || text
      emit('message', message)
    } else if (event?.type === 'runtime_started' && !started) { started = true; emit('run_started') }
    else if (event?.type === 'run_completed' && event.outcomeStatus) {
      finish(event.outcomeStatus, event.resultErrors?.[0], frame.recovered === true)
    } else if (request && request.runId === runId && request.sessionId === sessionId && event?.type
      && ['permission_request', 'exit_plan_mode_request', 'ask_user_request'].includes(event.type) && !pending.has(request.requestId)) {
      pending.add(request.requestId)
      emit(event.type, request, request.requestId)
    }
  }
  function recover(snapshot: CoreRecoverySnapshot) {
    if (!runId || settled) return
    const run: AgentRun | undefined = snapshot.runs?.find(r => r.id === runId && r.sessionRef === sessionId)
    if (!run) { finish('failed', 'Core 快照中没有原运行，未重发'); return }
    if (run.status === 'completed' || run.status === 'stopped' || run.status === 'failed') {
      finish(run.status, run.failureReason, true); return
    }
    const requests = snapshot.pending.find(p => p.sessionId === sessionId)
    const remaining = new Set(pending)
    for (const [type, items] of [['permission_request', requests?.permissions], ['ask_user_request', requests?.askUsers], ['exit_plan_mode_request', requests?.exitPlans]] as const) {
      for (const request of items ?? []) {
        remaining.delete(request.requestId)
        receive({ kind: 'agent_event', sessionId, payload: { kind: 'profer_event', event: { type, request } } })
      }
    }
    for (const id of remaining) if (pending.delete(id)) emit('interaction_resolved_elsewhere', undefined, id)
  }
  unsubscribe.push(client.addEventListener(receive), client.addSnapshotListener(recover))
  lifetime.addEventListener('abort', onClose, { once: true })
  try {
    const receipt = await client.sendMessage(sessionId, prompt, { requestId, context }, () => lifetime.throwIfAborted())
    if (!receipt.accepted || receipt.sessionId !== sessionId || !receipt.runId || (runId && runId !== receipt.runId)) throw new Error('Core 未确认本轮身份，未重发')
    runId = receipt.runId
    for (const item of early.splice(0)) receive(item)
    if (receipt.deduplicated && !settled) recover(await client.readRecoverySnapshot())
  } catch (error) {
    detach()
    if (!settled) sink?.close()
    throw error
  }
  return {
    sessionId, runId,
    events: { async *[Symbol.asyncIterator]() {
      const reader = stream.getReader()
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) return
          yield next.value
        }
      } finally { reader.releaseLock() }
    } },
    async respond(id, value) {
      if (settled || !pending.has(id)) return false
      const accepted = await respondCoreInteraction(client, sessionId, runId, id, value)
      if (accepted) pending.delete(id)
      return accepted
    },
    async cancel() { if (!settled) await client.stop(sessionId, runId) },
    result: () => result.promise,
  }
}
