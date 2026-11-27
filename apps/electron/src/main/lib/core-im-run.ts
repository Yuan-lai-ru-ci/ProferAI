import { randomUUID } from 'node:crypto'
import { createAgentRunContext } from '../../../../../packages/agent-runtime/src/run-context'
import type { AgentExternalRunSource, AgentStreamPayload, SDKMessage } from '@profer/shared'
import type { CoreClient } from './core-client'

export interface BridgeMessageInput {
  sessionId: string; prompt: string; rawUserMessage: string; source: AgentExternalRunSource; expectedCoreId?: string
  onPayload(payload: AgentStreamPayload): void
}
export type CoreIMRunClient = Pick<CoreClient, 'identity' | 'connect' | 'sendMessage' | 'addEventListener'>

/** Project only this IM turn. Provider result frames are not authoritative. */
export async function runBoundCoreIMMessage(client: CoreIMRunClient, input: BridgeMessageInput, isCurrent: () => boolean, onRunId: (runId: string | undefined) => void): Promise<void> {
  const assertCurrent = () => { if (!isCurrent()) throw new Error('IM 桥接所属的 Core 已切换') }
  assertCurrent()
  const { coreId } = await client.identity()
  assertCurrent()
  if (input.expectedCoreId && coreId !== input.expectedCoreId) throw new Error('IM 桥接所属的 Core 已切换，请重新绑定会话')
  const uuid = randomUUID()
  const context = createAgentRunContext({ sessionId: input.sessionId, uuid, initiator: 'external' }, randomUUID)
  context.trigger.actor.id = input.source
  context.trigger.authorization = { kind: 'external' }
  let runId: string | undefined
  let finished = false
  let resolve!: () => void
  let reject!: (reason: Error) => void
  const terminal = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  // Admission can settle after fast terminal frames.
  void terminal.catch(() => {})
  const unsubscribe = client.addEventListener(frame => {
    if (finished || !isCurrent() || frame.sessionId !== input.sessionId || !frame.payload || typeof frame.payload !== 'object') return
    const payload = frame.payload as { kind?: string; runId?: string; message?: SDKMessage; event?: { type?: string; runId?: string; triggerId?: string; outcomeStatus?: string; resultErrors?: string[] } }
    const event = payload.event
    if (payload.kind === 'profer_event' && event && event.triggerId === context.trigger.id && event.runId
      && (event.type === 'runtime_started' || event.type === 'run_completed')) {
      if (runId && event.runId !== runId) return
      if (!runId) { runId = event.runId; onRunId(runId) }
    }
    if (!runId) return
    if (payload.kind === 'sdk_message' && payload.runId === runId && payload.message && payload.message.type !== 'result') {
      try { input.onPayload({ kind: 'sdk_message', message: payload.message }) }
      catch { finished = true; reject(new Error('IM 消息投影失败')) }
    }
    if (payload.kind !== 'profer_event' || event?.type !== 'run_completed' || event.runId !== runId || event.triggerId !== context.trigger.id) return
    finished = true
    if (event.outcomeStatus !== 'completed') reject(new Error(event.resultErrors?.[0] ?? (event.outcomeStatus === 'stopped' ? 'Agent 已停止' : 'Agent 执行失败')))
    else {
      try { input.onPayload({ kind: 'sdk_message', message: { type: 'result', subtype: 'success', is_error: false } as SDKMessage }); resolve() }
      catch (error) { reject(error instanceof Error ? error : new Error('IM 终态投影失败')) }
    }
  })
  const timer = setTimeout(() => reject(new Error('未收到 Core 终态，不能确认 IM 消息结果')), 60 * 60_000)
  try {
    await client.connect()
    assertCurrent()
    const admission = await client.sendMessage(input.sessionId, input.prompt, { rawUserMessage: input.rawUserMessage, uuid, context }, assertCurrent)
    if (!admission.accepted || admission.sessionId !== input.sessionId) throw new Error('Core 未受理此 IM 消息')
    await terminal
  } finally {
    if (runId) onRunId(undefined)
    clearTimeout(timer); unsubscribe()
  }
}
