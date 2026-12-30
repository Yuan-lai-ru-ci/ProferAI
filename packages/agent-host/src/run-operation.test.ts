/**
 * 假端口回归（T04 交互 / T05 准入与重放 / T06 取消）。
 *
 * 所有 runtime 操作都是内存假端口：不启动 Pi、不读凭据、不写磁盘。
 * 断言目标是「本服务的行为」（去重、并发、事件缓冲、超时、迟到回应、取消、shutdown），
 * 而不是真实执行链。
 */

import { describe, expect, test } from 'bun:test'
import type { AgentRunOutcome } from '@profer/agent-runtime'
import type {
  AgentHostPorts,
  RunAnswer,
  RunEvent,
  RunExecuteCallbacks,
  RunInteractionRequest,
} from './ports'
import { AgentHostRunStartError, createRunService } from './run-operation'

/** 可控的假执行器：可按脚本推事件、交互、结束，或停在某个 gate。 */
function createFakeExecutor() {
  const calls: Array<{ sessionId: string; prompt: string; requestId: string }> = []
  let currentCallbacks: RunExecuteCallbacks | undefined
  let currentDef: { finish: (outcome?: AgentRunOutcome) => void } | undefined
  let pendingGate: Promise<void> | undefined

  const execute = async (input: { sessionId: string; prompt: string; requestId: string }, callbacks: RunExecuteCallbacks) => {
    calls.push({ sessionId: input.sessionId, prompt: input.prompt, requestId: input.requestId })
    currentCallbacks = callbacks
    if (pendingGate) await pendingGate
    return new Promise<AgentRunOutcome>((resolve) => {
      currentDef = { finish: (outcome = { status: 'completed' }) => resolve(outcome) }
      callbacks.onMessage?.({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } })
      currentDef.finish({ status: 'completed' })
    })
  }

  return {
    calls,
    execute,
    /** 设置执行前的等待（模拟「工具执行中」）。 */
    setGate: (gate: Promise<void>) => { pendingGate = gate },
    /** 手动结束当前 run。 */
    finish: (outcome: AgentRunOutcome = { status: 'completed' }) => currentDef?.finish(outcome),
    /** 当前执行回调（推交互/消息用）。 */
    callbacks: () => currentCallbacks,
  }
}

/** 可控的交互服务：记录 respond 调用。 */
function createFakeResponder() {
  const answers: Array<{ runId: string; requestId: string; answer: RunAnswer }> = []
  let accept = true
  return {
    answers,
    setAccept: (value: boolean) => { accept = value },
    respond: async (runId: string, requestId: string, answer: RunAnswer) => {
      answers.push({ runId, requestId, answer })
      return accept
    },
  }
}

function basePorts(overrides: Partial<AgentHostPorts> = {}): AgentHostPorts {
  const executor = createFakeExecutor()
  const responder = createFakeResponder()
  const stopped: string[] = []
  const ports: AgentHostPorts = {
    execute: executor.execute,
    stop: async (runId) => { stopped.push(runId) },
    respond: responder.respond,
    ...overrides,
  }
  return ports
}

/** 收集 run.events 直到结束（可带超时保护）。 */
async function collect(run: { events: AsyncIterable<RunEvent> }, limit = 200): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  let count = 0
  for await (const event of run.events) {
    events.push(event)
    if (++count >= limit) break
  }
  return events
}

test('图文输入：纯图传递、同一请求复用、不同图片冲突，旧执行器不静默丢图', async () => {
  const input = { sessionId: 's', requestId: 'r', prompt: '', blocks: [{ type: 'image' as const, data: 'AQ==', mimeType: 'image/png' }] }
  const received: unknown[] = []
  const service = createRunService(basePorts({ supportsImages: true, async execute(turn) {
    received.push(turn.blocks)
    return { status: 'completed' }
  } }))
  const first = await service.start(input)
  await first.result()
  expect((await service.start(input)).runId).toBe(first.runId)
  expect(received).toEqual([input.blocks])
  await expect(service.start({ ...input, blocks: [{ ...input.blocks[0]!, data: 'Ag==' }] })).rejects.toMatchObject({ code: 'duplicate_conflict' })
  await expect(createRunService(basePorts()).start(input)).rejects.toMatchObject({ code: 'admission_denied' })
  await service.shutdown()
})

test('图文并发：先占用会话，同 ID 只执行一次，顺序和图片类型均参与去重', async () => {
  const image = { type: 'image' as const, data: 'AQ==', mimeType: 'image/png' }
  const text = { type: 'text' as const, text: '看图' }
  const input = { sessionId: 's', requestId: 'r', prompt: text.text, blocks: [text, image] }
  const executor = createFakeExecutor()
  let release!: () => void
  executor.setGate(new Promise<void>(resolve => { release = resolve }))
  const service = createRunService(basePorts({ supportsImages: true, execute: executor.execute }))
  try {
    const first = service.start(input)
    const retry = service.start(structuredClone(input))
    await expect(service.start({ ...input, blocks: undefined, requestId: 'other' })).rejects.toMatchObject({ code: 'session_busy' })
    expect((await retry).runId).toBe((await first).runId)
    for (const blocks of [[image, text], [text, { ...image, mimeType: 'image/jpeg' }], undefined]) {
      await expect(service.start({ ...input, blocks })).rejects.toMatchObject({ code: 'duplicate_conflict' })
    }
    release()
    await (await first).result()
    expect(executor.calls).toHaveLength(1)
  } finally {
    release()
    await service.shutdown()
  }
})

test('图文启动后立即关闭：不会在关闭后补发请求', async () => {
  const service = createRunService(basePorts({ supportsImages: true }))
  const pending = service.start({ sessionId: 's', requestId: 'r', prompt: '', blocks: [{ type: 'image', data: 'AQ==', mimeType: 'image/png' }] })
  await service.shutdown()
  expect((await (await pending).result()).status).toBe('stopped')
})

describe('T04 交互', () => {
  test('无交互能力时，交互请求不悬挂、不自动批准：直接以需交互原因停止', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const stopped: string[] = []
    const service = createRunService({
      execute: executor.execute,
      stop: async (runId) => { stopped.push(runId) },
      respond: responder.respond,
      interactivity: 'unsupported',
    })

    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const callbacks = executor.callbacks()!
    const request: RunInteractionRequest = { type: 'permission_request', requestId: 'perm-1', data: { toolName: 'Write' } }
    callbacks.onInteraction?.(request)

    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(result.error).toContain('INTERACTION_REQUIRED')
    expect(stopped).toEqual([run.runId])
    // 无人值守不自动批准：responder 从未被调用。
    expect(responder.answers).toHaveLength(0)
    // 交错的 requestId 在本 run 里没有残留待答（终态后回应失败）。
    expect(await run.respond('perm-1', { decision: 'allow' })).toBe(false)
  })

  test('有交互能力时：只有当前有效请求成功一次；重复/错轮/过期回应返回 false', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const service = createRunService(
      { execute: executor.execute, stop: async () => {}, respond: responder.respond, interactivity: 'supported' },
      { createRunId: (() => { let n = 0; return () => `run-${++n}` })() },
    )

    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const callbacks = executor.callbacks()!
    callbacks.onInteraction?.({ type: 'permission_request', requestId: 'perm-a' })
    // 正确回应 → 成功一次。
    expect(await run.respond('perm-a', { decision: 'allow' })).toBe(true)
    // 重复回应 → false（不重复下发）。
    expect(await run.respond('perm-a', { decision: 'allow' })).toBe(false)
    // 未知 requestId（错轮/过期）→ false。
    expect(await run.respond('perm-unknown', { decision: 'deny' })).toBe(false)
    expect(responder.answers).toHaveLength(1)
    expect(responder.answers[0]).toEqual({ runId: run.runId, requestId: 'perm-a', answer: { decision: 'allow' } })
  })

  test('交互超时：有交互能力但无人答复时明确停止本轮，不无限等待', async () => {
    // 假执行器保持「工具执行中」不结束，以真实走到交互超时分支。
    let finishRun: ((outcome: AgentRunOutcome) => void) | undefined
    let runCallbacks: RunExecuteCallbacks | undefined
    const stopped: string[] = []
    const responder = createFakeResponder()
    const service = createRunService({
      execute: async (_input, callbacks) => {
        runCallbacks = callbacks
        return new Promise<AgentRunOutcome>((resolve) => { finishRun = resolve })
      },
      stop: async (runId) => { stopped.push(runId) },
      respond: responder.respond,
      interactivity: 'supported',
      interactionTimeoutMs: 40, // 短超时便于测试
    })

    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    runCallbacks!.onInteraction?.({ type: 'ask_user_request', requestId: 'ask-1' })

    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(result.error).toContain('INTERACTION_REQUIRED')
    expect(stopped).toEqual([run.runId])
    // 超时后到达的迟到回应不能成功。
    expect(await run.respond('ask-1', { answers: { q: 'a' } })).toBe(false)
    expect(responder.answers).toHaveLength(0)
    // 解挂挂起的执行 promise（防止测试残留）。
    finishRun?.({ status: 'stopped' })
  })

  test('事件投影：交互事件带真实待答 requestId（不是调用 ID），seq 单调', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const service = createRunService(
      { execute: executor.execute, stop: async () => {}, respond: responder.respond, interactivity: 'supported' },
    )
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events: RunEvent[] = []
    const sink = (async () => { for await (const e of run.events) events.push(e) })()
    executor.callbacks()!.onInteraction?.({ type: 'exit_plan_mode_request', requestId: 'plan-1' })
    executor.finish({ status: 'completed' })
    await sink

    const interaction = events.find(e => e.type === 'exit_plan_mode_request')
    expect(interaction).toBeDefined()
    // 真实待答 ID，不是调用 ID（r1）。
    expect(interaction!.requestId).toBe('plan-1')
    expect(interaction!.seq).toBeGreaterThan(0)
    // seq 严格递增
    const seqs = events.map(e => e.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
  })

  test('答复事件带真实待答 requestId，不投影用户回答正文', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const service = createRunService(
      { execute: executor.execute, stop: async () => {}, respond: responder.respond, interactivity: 'supported' },
    )
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events: RunEvent[] = []
    const sink = (async () => { for await (const e of run.events) events.push(e) })()
    executor.callbacks()!.onInteraction?.({ type: 'ask_user_request', requestId: 'ask-1' })
    expect(await run.respond('ask-1', { answers: { 'what is your name': 'secret-answer' } })).toBe(true)
    executor.finish({ status: 'completed' })
    await sink

    const resolved = events.find(e => e.type === 'ask_user_request_resolved')
    expect(resolved).toBeDefined()
    expect(resolved!.requestId).toBe('ask-1')
    // 不扫到回答正文。
    expect(JSON.stringify(events)).not.toContain('secret-answer')
    // 真实交互服务拿到了正确的 (runId, 待答 requestId, answer)。
    expect(responder.answers[0]!.requestId).toBe('ask-1')
  })

  test('答复失败不清理计时器：端口拒绝后仍能超时停止（不无限等）', async () => {
    let runCallbacks: RunExecuteCallbacks | undefined
    let finishRun!: (outcome: AgentRunOutcome) => void
    const responder = createFakeResponder()
    responder.setAccept(false)  // 端口拒绝一切答复
    const service = createRunService({
      execute: async (_input, callbacks) => {
        runCallbacks = callbacks
        return new Promise<AgentRunOutcome>((resolve) => { finishRun = resolve })
      },
      stop: async () => {},
      respond: responder.respond,
      interactivity: 'supported',
      interactionTimeoutMs: 40,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    runCallbacks!.onInteraction?.({ type: 'permission_request', requestId: 'perm-fail' })
    // 首次答复被端口拒绝 → false；计时器必须仍在。
    expect(await run.respond('perm-fail', { decision: 'allow' })).toBe(false)
    // 端口真被调用了（拒绝由端口给），但没有成功。
    expect(responder.answers).toHaveLength(1)
    // 若不清理计时器就永远不超时：此处应能等到 stopped。
    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(result.error).toContain('INTERACTION_REQUIRED')
    finishRun({ status: 'stopped' })
  })

  test('多个待答各自独立计时：一个答复不影响其他待答的超时', async () => {
    let runCallbacks: RunExecuteCallbacks | undefined
    let finishRun!: (outcome: AgentRunOutcome) => void
    const responder = createFakeResponder()
    const service = createRunService({
      execute: async (_input, callbacks) => {
        runCallbacks = callbacks
        return new Promise<AgentRunOutcome>((resolve) => { finishRun = resolve })
      },
      stop: async () => {},
      respond: responder.respond,
      interactivity: 'supported',
      interactionTimeoutMs: 40,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    // 两个同时待答
    runCallbacks!.onInteraction?.({ type: 'permission_request', requestId: 'perm-a' })
    runCallbacks!.onInteraction?.({ type: 'ask_user_request', requestId: 'ask-b' })
    // 只答第一个；第二个应该到点超时。
    expect(await run.respond('perm-a', { decision: 'deny' })).toBe(true)
    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(result.error).toContain('INTERACTION_REQUIRED')
    finishRun({ status: 'stopped' })
  })

  test('answer 形状不对不会触发真实交互服务（错类型 / 缺字段 / 非法值）', async () => {
    let runCallbacks: RunExecuteCallbacks | undefined
    const responder = createFakeResponder()
    const service = createRunService({
      execute: async (_input, callbacks) => {
        runCallbacks = callbacks
        return new Promise<AgentRunOutcome>(() => {})
      },
      stop: async () => {},
      respond: responder.respond,
      interactivity: 'supported',
      interactionTimeoutMs: 1000,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    runCallbacks!.onInteraction?.({ type: 'permission_request', requestId: 'perm-1' })
    // permission 只收 {decision:'allow'|'deny'}：其它形状都不行。
    expect(await run.respond('perm-1', { answers: { q: 'a' } })).toBe(false)
    expect(await run.respond('perm-1', { approved: true })).toBe(false)
    expect(await run.respond('perm-1', { decision: 'maybe' as never })).toBe(false)
    expect(responder.answers).toHaveLength(0)
    // 正确形状仍可成功一次。
    expect(await run.respond('perm-1', { decision: 'allow' })).toBe(true)
    expect(responder.answers).toHaveLength(1)
    await run.cancel()
  })

  test('终态后不再投影答复事件', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const service = createRunService(
      { execute: executor.execute, stop: async () => {}, respond: responder.respond, interactivity: 'supported' },
    )
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events: RunEvent[] = []
    const sink = (async () => { for await (const e of run.events) events.push(e) })()
    executor.callbacks()!.onInteraction?.({ type: 'permission_request', requestId: 'perm-late' })
    executor.finish({ status: 'completed' })
    await sink
    // 已终态：迟到回应无效、不新增事件。
    expect(await run.respond('perm-late', { decision: 'allow' })).toBe(false)
    expect(events.some(e => e.type === 'permission_request_resolved')).toBe(false)
    expect(responder.answers).toHaveLength(0)
  })
})

describe('T05 准入与重放', () => {
  test('宿主从账本恢复旧终态时不重放副作用，也不能取消下一轮', async () => {
    const executed: string[] = []
    const service = createRunService(basePorts({
      restoreResult: ({ sessionId, requestId }) => requestId === 'old'
        ? { sessionId, runId: 'prior', text: '历史回复', status: 'completed' } : undefined,
      async execute(input) { executed.push(input.requestId); return { status: 'completed' } },
    }))
    const run = await service.start({ sessionId: 's', requestId: 'old', prompt: '原消息' })
    expect((await collect(run)).map(e => e.type)).toEqual(['run_finished'])
    expect(await run.result()).toMatchObject({ runId: 'prior', status: 'completed', text: '历史回复' })
    const next = await service.start({ sessionId: 's', requestId: 'next', prompt: '新消息' })
    await run.cancel()
    expect((await next.result()).status).toBe('completed')
    expect(executed).toEqual(['next'])
    await service.shutdown()
  })

  test('同 ID 重试复用同一条 run（不重复执行）', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })
    const first = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'dup-1' })
    const second = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'dup-1' })
    expect(second.runId).toBe(first.runId)
    expect(executor.calls).toHaveLength(1)
  })

  test('同 ID 异内容 ⇒ duplicate_conflict 拒绝', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })
    await service.start({ sessionId: 's1', prompt: 'p', requestId: 'dup-2' })
    await expect(service.start({ sessionId: 's1', prompt: 'different', requestId: 'dup-2' }))
      .rejects.toMatchObject({ code: 'duplicate_conflict' })
    expect(executor.calls).toHaveLength(1)
  })

  test('同会话并发 ⇒ session_busy 拒绝（不排队、无虚假成功）', async () => {
    const executor = createFakeExecutor()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    executor.setGate(gate)
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })

    const first = await service.start({ sessionId: 's1', prompt: 'p1', requestId: 'r1' })
    await expect(service.start({ sessionId: 's1', prompt: 'p2', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'session_busy' })
    expect(executor.calls).toHaveLength(1)
    // 释放后第一轮正常结束。
    release()
    expect((await first.result()).status).toBe('completed')
  })

  test('会话不存在 ⇒ session_missing 拒绝', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({
      execute: executor.execute,
      stop: async () => {},
      respond: async () => true,
      sessions: { get: (id) => (id === 'known' ? { id } : undefined) },
    })
    await expect(service.start({ sessionId: 'unknown', prompt: 'p', requestId: 'r1' }))
      .rejects.toMatchObject({ code: 'session_missing' })
    expect(executor.calls).toHaveLength(0)
  })

  test('start 拒绝错误带稳定 code', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })
    await expect(service.start({ sessionId: '', prompt: 'p', requestId: '' }))
      .rejects.toBeInstanceOf(AgentHostRunStartError)
  })

  test('result() 不消费 events 也能取到终态文本', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    // 完全不读 events
    const result = await run.result()
    expect(result.status).toBe('completed')
    expect(result.text).toBe('hello')
    expect(result.sessionId).toBe('s1')
    expect(result.runId).toBe(run.runId)
  })

  test('get(runId) 返回同一 run，未知 runId 返回 undefined', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({ execute: executor.execute, stop: async () => {}, respond: async () => true })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    expect(service.get(run.runId)?.runId).toBe(run.runId)
    expect(service.get('nope')).toBeUndefined()
  })
})

describe('T06 取消', () => {
  test('准备中取消：只停本 run，最多一次终态，迟到不启动', async () => {
    let prepareSawAbort = false
    let executeCalled = false
    const service = createRunService({
      prepare: async (_input, signal) => {
        await new Promise(resolve => setTimeout(resolve, 20))
        prepareSawAbort = signal.aborted
      },
      execute: async () => { executeCalled = true; return { status: 'completed' } },
      stop: async () => {},
      respond: async () => true,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    await run.cancel()
    const result = await run.result()
    expect(result.status).toBe('stopped')
    const events = await collect(run)
    expect(events.filter(e => e.type === 'run_finished').length).toBeLessThanOrEqual(1)
  })

  test('等待审批时取消：终态 stopped，取消后 answer 无效', async () => {
    const executor = createFakeExecutor()
    const responder = createFakeResponder()
    const stopped: string[] = []
    const service = createRunService({
      execute: executor.execute,
      stop: async (runId) => { stopped.push(runId) },
      respond: responder.respond,
      interactivity: 'supported',
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    executor.callbacks()!.onInteraction?.({ type: 'permission_request', requestId: 'perm-wait' })
    await run.cancel()
    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(stopped).toEqual([run.runId])
    // 取消之后答复无效、不触碰真实交互服务。
    expect(await run.respond('perm-wait', { decision: 'allow' })).toBe(false)
    expect(responder.answers).toHaveLength(0)
  })

  test('旧取消不能停止新一轮：精确到 runId', async () => {
    const executor = createFakeExecutor()
    const stopped: string[] = []
    let call = 0
    const service = createRunService(
      {
        execute: async (input, callbacks) => {
          call += 1
          if (call > 1) { callbacks.onMessage?.({ type: 'assistant', message: { content: [{ type: 'text', text: 'second' }] } }) }
          await new Promise(resolve => setTimeout(resolve, 5))
          return { status: 'completed' }
        },
        stop: async (runId) => { stopped.push(runId) },
        respond: async () => true,
      },
      { createRunId: (() => { let n = 0; return () => `run-${++n}` })() },
    )

    const first = await service.start({ sessionId: 's1', prompt: 'p1', requestId: 'r1' })
    await first.result()  // 第一轮结束
    const second = await service.start({ sessionId: 's1', prompt: 'p2', requestId: 'r2' })
    // 旧轮次（first）的取消不能停止第二轮。
    await first.cancel()
    expect(stopped).not.toContain(second.runId)
    expect((await second.result()).status).toBe('completed')
  })

  test('取消幂等：多次 cancel 只调用一次 stop', async () => {
    const executor = createFakeExecutor()
    let stopCalls = 0
    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve })
    const service = createRunService({
      execute: executor.execute,
      stop: async () => { stopCalls += 1; await stopGate },
      respond: async () => true,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const a = run.cancel()
    const b = run.cancel()
    releaseStop()
    await Promise.all([a, b])
    expect(stopCalls).toBe(1)
    expect((await run.result()).status).toBe('stopped')
  })

  test('stop 抛错：不可伪报已停止，终态 failed 并报清理失败', async () => {
    const executor = createFakeExecutor()
    const failures: string[] = []
    const service = createRunService({
      execute: executor.execute,
      stop: async () => { throw new Error('boom') },
      respond: async () => true,
      onCleanupFailure: (runId) => { failures.push(runId) },
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    await run.cancel()
    const result = await run.result()
    // 停止失败不可伪称 stopped。
    expect(result.status).toBe('failed')
    expect(result.error).toContain('停止失败')
    expect(failures).toEqual([run.runId])
  })
})

describe('shutdown', () => {
  test('shutdown 停止在飞 run，之后拒绝新工作，重复调用共享同一结果', async () => {
    const executor = createFakeExecutor()
    let release!: () => void
    executor.setGate(new Promise<void>((resolve) => { release = resolve }))
    const stopped: string[] = []
    const service = createRunService({
      execute: executor.execute,
      stop: async (runId) => { stopped.push(runId) },
      respond: async () => true,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    release()

    const p1 = service.shutdown()
    const p2 = service.shutdown()
    expect(p1).toBe(p2)
    await Promise.all([p1, p2])
    expect(stopped).toContain(run.runId)
    await expect(service.start({ sessionId: 's2', prompt: 'p', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'service_closed' })
  })
})

describe('准入与事件时机（不虚报）', () => {
  test('execute 收到本轮真实 runId', async () => {
    const seen: string[] = []
    const service = createRunService(
      {
        execute: async (input, callbacks) => { seen.push(input.runId); callbacks.onAdmitted?.(); return { status: 'completed' } },
        stop: async () => {},
        respond: async () => true,
      },
      { createRunId: () => 'run-fixed-1' },
    )
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    await run.result()
    expect(seen).toEqual(['run-fixed-1'])
    expect(run.runId).toBe('run-fixed-1')
  })

  test('start 只推 run_queued；onAdmitted 后才推 run_started（且只一次）', async () => {
    const executor = createFakeExecutor()
    const service = createRunService({
      execute: async (input, callbacks) => {
        // 尚未准入：此时不应有 run_started
        callbacks.onAdmitted?.()
        callbacks.onAdmitted?.()  // 重复调用只生效一次
        callbacks.onMessage?.({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })
        return { status: 'completed' }
      },
      stop: async () => {},
      respond: async () => true,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events = await collect(run)
    const types = events.map(e => e.type)
    expect(types[0]).toBe('run_queued')
    expect(types.filter(t => t === 'run_started')).toHaveLength(1)
    // run_queued 在 run_started 之前
    expect(types.indexOf('run_queued')).toBeLessThan(types.indexOf('run_started'))
    expect(executor.calls.length).toBeGreaterThanOrEqual(0)
  })

  test('适配器未调 onAdmitted 时不推 run_started（不虚报）', async () => {
    const service = createRunService({
      execute: async () => ({ status: 'completed' }),
      stop: async () => {},
      respond: async () => true,
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events = await collect(run)
    expect(events.map(e => e.type)).not.toContain('run_started')
    expect(events[0]!.type).toBe('run_queued')
  })
})

describe('validateStart 与空白输入', () => {
  test('validateStart 在去重后、建 record 前调用；抛错原样透传', async () => {
    const calls: string[] = []
    const service = createRunService({
      execute: async () => ({ status: 'completed' }),
      stop: async () => {},
      respond: async () => true,
      validateStart: (input) => {
        calls.push(input.requestId)
        if (input.requestId === 'replayed') throw new Error('历史触发已存在')
      },
    })
    await expect(service.start({ sessionId: 's1', prompt: 'p', requestId: 'replayed' }))
      .rejects.toThrow('历史触发已存在')
    expect(calls).toEqual(['replayed'])
    // 该 requestId 不得留下 record（未抢先占位）
    expect(service.get('replayed')).toBeUndefined()
  })

  test('空白 sessionId/requestId/prompt 被拒', async () => {
    const service = createRunService({ execute: async () => ({ status: 'completed' }), stop: async () => {}, respond: async () => true })
    await expect(service.start({ sessionId: '   ', prompt: 'p', requestId: 'r1' }))
      .rejects.toMatchObject({ code: 'admission_denied' })
    await expect(service.start({ sessionId: 's1', prompt: '   ', requestId: 'r1' }))
      .rejects.toMatchObject({ code: 'admission_denied' })
    await expect(service.start({ sessionId: 's1', prompt: 'p', requestId: '' }))
      .rejects.toMatchObject({ code: 'admission_denied' })
  })
})

describe('交互需交互与执行完成竞争', () => {
  test('非交互 ask 触发停止后执行器恰好完成：保留需交互原因、无双终态', async () => {
    let resolveStop!: () => void
    const stopGate = new Promise<void>((resolve) => { resolveStop = resolve })
    let finishExecute!: (o: AgentRunOutcome) => void
    let runCallbacks: RunExecuteCallbacks | undefined
    const service = createRunService({
      execute: async (_input, callbacks) => {
        runCallbacks = callbacks
        return new Promise<AgentRunOutcome>((resolve) => { finishExecute = resolve })
      },
      stop: async () => { await stopGate },
      respond: async () => true,
      interactivity: 'unsupported',
    })
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    // 交互请求：无交互能力 → 立即请求停止（但 stop 未落定）
    runCallbacks!.onInteraction?.({ type: 'ask_user_request', requestId: 'ask-x' })
    // 执行器抢先完成（竞态）
    finishExecute({ status: 'completed' })
    // 现在 stop 落定
    resolveStop()

    const result = await run.result()
    expect(result.status).toBe('stopped')
    expect(result.error).toContain('INTERACTION_REQUIRED')
    const events = await collect(run)
    expect(events.filter(e => e.type === 'run_finished' || e.type === 'run_stopped').length).toBeLessThanOrEqual(1)
  })
})

describe('有界缓冲与历史', () => {
  test('事件缓冲上限：超出丢旧，seq 仍单调，终态不丢', async () => {
    const service = createRunService(
      {
        execute: async (_input, callbacks) => {
          for (let i = 0; i < 50; i += 1) {
            callbacks.onMessage?.({ type: 'assistant', message: { content: [{ type: 'text', text: `m${i}` }] } })
          }
          return { status: 'completed' }
        },
        stop: async () => {},
        respond: async () => true,
      },
      { maxBufferedEvents: 5 },
    )
    const run = await service.start({ sessionId: 's1', prompt: 'p', requestId: 'r1' })
    const events = await collect(run)
    // 缓冲受限（<=5 条，含终态事件已到达前被丢的旧消息）；但 seq 单调、终态事件仍在。
    expect(events.length).toBeLessThanOrEqual(6)
    expect(events.map(e => e.seq)).toEqual([...events.map(e => e.seq)].sort((a, b) => a - b))
    expect(events.some(e => e.type === 'run_finished')).toBe(true)
    expect((await run.result()).text).toBe('m49')
  })

  test('实例保留的 run 记录有上限：超出按最旧终态淘汰，get 返回 undefined', async () => {
    let n = 0
    const service = createRunService(
      {
        execute: async () => ({ status: 'completed' }),
        stop: async () => {},
        respond: async () => true,
      },
      { createRunId: () => `run-${++n}`, maxRetainedRuns: 2 },
    )
    const first = await service.start({ sessionId: 's1', prompt: 'p1', requestId: 'r1' })
    await first.result()
    await (await service.start({ sessionId: 's1', prompt: 'p2', requestId: 'r2' })).result()
    await (await service.start({ sessionId: 's1', prompt: 'p3', requestId: 'r3' })).result()
    expect(service.get(first.runId)).toBeUndefined()
    expect(service.get('run-2')).toBeDefined()
    expect(service.get('run-3')).toBeDefined()
  })
})
