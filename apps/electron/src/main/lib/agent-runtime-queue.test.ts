import { describe, expect, test } from 'bun:test'
import { AgentRunLedger, AgentRuntimeCoordinator, createAgentRunOwnershipRegistry, createInMemoryRunLedgerPort, type AgentRunOutcome } from '@profer/agent-runtime'
import { AgentExecutionRejectedError, type AgentRuntime, type SDKMessage, type SDKUserMessageInput } from '@profer/shared'
import { queueRuntimeUserMessage } from './agent-runtime-queue'

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }

function piCoordinator(messages: SDKMessage[], onStop: () => void) {
  const port = createInMemoryRunLedgerPort()
  const ledger = new AgentRunLedger(port)
  const ready = deferred<void>()
  const done = deferred<AgentRunOutcome>()
  const coordinator = new AgentRuntimeCoordinator({
    runLedger: ledger,
    adapters: { pi: { runtime: 'pi', query: async () => { ready.resolve(); return done.promise }, stop: () => { onStop(); done.resolve({ status: 'stopped' }) } } },
    ports: { sessions: { getMeta: () => undefined, updateMeta() {}, appendMessages: (_id, values) => { messages.push(...values) } } },
  })
  return { port, ledger, ready, done, coordinator }
}

describe('新运行链追加消息组合（单引擎 Pi）', () => {
  test('Given Pi 已运行 When 接收重复追加并停止 Then 只落一次且保留原Run与用户作者', async () => {
    const messages: SDKMessage[] = []
    const received: SDKUserMessageInput[] = []
    const calls: string[] = []
    const { port, ledger, ready, coordinator } = piCoordinator(messages, () => calls.push('stop'))
    const handle = coordinator.run({ sessionId: 's', runtime: 'pi', prompt: '任务' }, { onEvent() {} })
    await ready.promise
    const queued = { sessionId: 's', userMessage: '模型提示', rawUserMessage: '用户原文', uuid: 'queue', interrupt: true }
    const deps = { runtime: 'pi' as const, queue: coordinator.queueMessage.bind(coordinator), enrich: () => '引用\n模型提示', send: async (_id: string, message: SDKUserMessageInput) => { calls.push('send'); received.push(message) } }
    expect(await queueRuntimeUserMessage(queued, deps)).toBe('queue')
    expect(await queueRuntimeUserMessage(queued, deps)).toBe('queue')
    expect(received).toHaveLength(1)
    // Pi 的 interrupt 由 adapter 自己先 reservation 再 abort；队列层不得靠 stop/interrupt 打断当前 turn 来完成“立即发送”。
    expect(calls).toEqual(['send'])
    expect(received[0]?.priority).toBe('next')
    expect(received[0]?.message.content).toBe('引用\n模型提示')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ uuid: 'queue', _provenance: { author: { type: 'user' }, runId: ledger.list()[0]!.id }, message: { content: [{ text: '用户原文' }] } })
    expect(port.load().events.filter(event => event.type === 'input_attached')).toHaveLength(1)
    expect(ledger.list()).toHaveLength(1)
    await handle.stop()
    expect(await handle.promise).toEqual({ status: 'stopped' })
    expect(calls).toEqual(['send', 'stop'])
    await expect(queueRuntimeUserMessage({ ...queued, uuid: 'late' }, deps)).rejects.toThrow('未运行')
    expect(received).toHaveLength(1)
  })

  test('Given 接收前会话已经settled When 构造追加 Then 不调用Provider', async () => {
    let sent = false
    await expect(queueRuntimeUserMessage({ sessionId: 's', userMessage: 'x' }, { runtime: 'pi', queue: async input => { await input.receive({ message: input.message, isCurrent: () => false }); return { messageId: 'x' } }, send: async () => { sent = true } })).rejects.toThrow('未运行')
    expect(sent).toBe(false)
  })

  test.each(['claude', 'legacy'] as const)('Given 请求携带 %s When 追加消息 Then 按执行准入拒绝且不排队不投递', async (runtime) => {
    let queued = 0
    let sent = 0
    const deps = { runtime: runtime as AgentRuntime, queue: async () => { queued += 1; return { messageId: 'x' } }, send: async () => { sent += 1 } }
    await expect(queueRuntimeUserMessage({ sessionId: 's', userMessage: 'x', uuid: 'q' }, deps)).rejects.toBeInstanceOf(AgentExecutionRejectedError)
    expect({ queued, sent }).toEqual({ queued: 0, sent: 0 })
  })

  test('Given 旧引擎 owner 仍持有共享执行权 When 追加消息 Then 拒绝为旧引擎且不停止、不发送、不落盘', async () => {
    // 升级瞬间旧链跑着的 turn 仍持有共享登记表里的 owner；新链若按登记的 owner.runtime 追加，
    // 就会把消息交给旧引擎 adapter。这里按真实接线使用共享登记表。
    const ownership = createAgentRunOwnershipRegistry()
    const legacy = ownership.claim({ sessionId: 's', runtime: 'claude' })
    expect(legacy.ok).toBe(true)
    const messages: SDKMessage[] = []
    const stopped: string[] = []
    const { coordinator } = piCoordinator(messages, () => stopped.push('stop'))
    const sent: SDKUserMessageInput[] = []
    const deps = { runtime: 'claude' as const, queue: coordinator.queueMessage.bind(coordinator), send: async (_id: string, message: SDKUserMessageInput) => { sent.push(message) } }
    await expect(queueRuntimeUserMessage({ sessionId: 's', userMessage: 'x', uuid: 'q' }, deps)).rejects.toBeInstanceOf(AgentExecutionRejectedError)
    expect({ messages: messages.length, stopped, sent: sent.length }).toEqual({ messages: 0, stopped: [], sent: 0 })
    expect(ownership.getOwner('s')?.runtime).toBe('claude')
  })
})
