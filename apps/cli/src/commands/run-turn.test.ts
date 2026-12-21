import { expect, spyOn, test } from 'bun:test'
import { runTurn } from './run'

const sessionId = 'test-session'
const runId = 'test-run'
const base = `/sessions/${sessionId}`

function assistant(text: string, uuid = 'reply', partial = false) {
  return { type: 'assistant', uuid, _partial: partial, message: { content: [{ type: 'text', text }] } }
}

// 直接驱动真实 SSE 解码器，读取、快照与提交都在内存内完成。
function fixture() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(stream) { controller = stream } })
  const send = (frame: object) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
  const calls: string[] = []
  const scenario = {
    snapshot: {} as object,
    history: [] as object[],
    afterSubmit(_triggerId: string) {},
  }
  const core: Parameters<typeof runTurn>[0] = {
    request: async path => {
      expect(path).toBe(`${base}/events`)
      calls.push('GET events')
      send({ type: 'ready', sessionId })
      return new Response(body)
    },
    json: async <T>(path: string, input?: object) => {
      if (path === `${base}/detail`) {
        expect(input).toBeUndefined()
        calls.push('GET detail')
        return { session: { id: sessionId, agentRuntime: 'pi' } } as T
      }
      expect(path).toBe(`${base}/messages`)
      if (input === undefined) {
        calls.push('GET messages')
        return { messages: scenario.history } as T
      }
      calls.push('POST messages')
      const { uuid, context } = input as { uuid: string; context: { trigger: { id: string } } }
      expect(context.trigger.id).toBe(`message:${sessionId}:${uuid}`)
      scenario.afterSubmit(context.trigger.id)
      return { accepted: true } as T
    },
    command: async input => {
      expect(input).toEqual({ type: 'core_snapshot' })
      calls.push('snapshot')
      return scenario.snapshot
    },
  }
  return {
    scenario, core, calls,
    frame: (payload: object, owner = sessionId) => send({ type: 'runtime', sessionId: owner, payload }),
    close: () => controller.close(),
    interrupt: () => controller.error(new Error('fixture read error')),
  }
}

async function output(turn: () => Promise<number>) {
  const stdout = spyOn(process.stdout, 'write').mockReturnValue(true)
  const stderr = spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    const code = await turn()
    return { code, stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(''), stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join('') }
  } finally {
    stdout.mockRestore()
    stderr.mockRestore()
  }
}

for (const format of ['text', 'json', 'stream-json'] as const) {
  test(`kind-only 帧隔离会话与运行，跳过后台中间态并合并重复 final (${format})`, async () => {
    const f = fixture()
    f.scenario.afterSubmit = triggerId => {
      const start = (owner: string) => ({ kind: 'profer_event', event: { type: 'runtime_started', runId: owner, triggerId } })
      const message = (text: string, owner: string, partial = false) => ({ kind: 'sdk_message', runId: owner, message: assistant(text, 'reply', partial) })
      const finish = (owner: string, pending = false) => ({ kind: 'profer_event', event: { type: 'run_completed', runId: owner, outcomeStatus: 'completed', backgroundTasksPending: pending } })
      f.frame(start('other-run'), 'other-session')
      f.frame(start(runId))
      f.frame(message('foreign session', runId), 'other-session')
      f.frame(message('foreign run', 'other-run'))
      f.frame(finish('other-run'))
      f.frame(message('preview', runId, true))
      f.frame(finish(runId, true))
      f.frame(message('final reply', runId))
      f.frame(message('final reply', runId))
      f.frame(finish(runId))
      f.frame(finish(runId))
      f.close()
    }
    const result = await output(() => runTurn(f.core, sessionId, 'hello', format))
    expect(f.calls).toEqual(['GET detail', 'GET events', 'POST messages'])
    expect(result.code).toBe(0)
    const final = { sessionId, runId, status: 'completed', text: 'final reply' }
    if (format === 'text') expect(result.stdout).toBe('final reply\n')
    else if (format === 'json') expect(JSON.parse(result.stdout)).toEqual(final)
    else expect(result.stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { type: 'start', sessionId, runId },
      { type: 'assistant', sessionId, runId, messageId: 'reply', partial: true, text: 'preview' },
      { type: 'assistant', sessionId, runId, messageId: 'reply', partial: false, text: 'final reply' },
      { type: 'result', ...final },
    ])
  })
}

for (const wire of ['kind', 'legacy'] as const) {
  for (const status of ['completed', 'failed', 'stopped', 'unknown'] as const) {
    test(`${wire} 终态 ${status} 对应正确的结果、退出码或诊断`, async () => {
      const f = fixture()
      const reason = status === 'failed' ? 'fixture failure' : status === 'stopped' ? 'user_stop' : undefined
      f.scenario.afterSubmit = triggerId => {
        const start = { type: 'runtime_started', triggerId, runId }
        const message = assistant('reply text')
        if (wire === 'legacy') {
          f.frame(start)
          f.frame({ type: 'message', runId, message })
          f.frame({ type: 'runtime_finished', runId, outcome: { status, error: status === 'failed' ? reason : undefined, stopReason: status === 'stopped' ? reason : undefined } })
        } else {
          f.frame({ kind: 'profer_event', event: start })
          f.frame({ kind: 'sdk_message', message, runId })
          f.frame({ kind: 'profer_event', event: { type: 'run_completed', runId, outcomeStatus: status, resultErrors: status === 'failed' ? [reason] : undefined, stopReason: status === 'stopped' ? reason : undefined } })
        }
        f.close()
      }
      const turn = output(() => runTurn(f.core, sessionId, 'hello', 'json'))
      if (status === 'unknown') await expect(turn).rejects.toThrow('未知运行终态')
      else {
        const result = await turn
        expect(result.code).toBe(status === 'completed' ? 0 : 1)
        expect(JSON.parse(result.stdout)).toEqual({ sessionId, runId, status, text: 'reply text', ...(reason ? { error: reason } : {}) })
        if (reason) expect(result.stderr).toContain(reason)
      }
      expect(f.calls).toEqual(['GET detail', 'GET events', 'POST messages'])
    })
  }
}

test('resume 可以挂到 queued 的本会话轮次，并按 runId 合并持久化与在途正文', async () => {
  const f = fixture()
  f.scenario.snapshot = { runs: [
    { id: runId, sessionRef: sessionId, status: 'queued' },
    { id: 'foreign', sessionRef: 'other-session', status: 'running' },
  ] }
  f.scenario.history = [
    { ...assistant('other history', 'other'), _provenance: { runId: 'foreign' } },
    { ...assistant('saved', 'first'), _provenance: { runId } },
    { ...assistant('final reply'), _provenance: { runId } },
  ]
  // 先排入 ready，后续事件与 snapshot 可相互交错。
  const turn = output(() => runTurn(f.core, sessionId, undefined, 'text'))
  f.frame({ kind: 'sdk_message', runId, message: assistant('final reply') })
  f.frame({ type: 'runtime_finished', runId, outcome: { status: 'completed' } })
  f.close()
  const result = await turn
  expect(result).toMatchObject({ code: 0, stdout: 'saved\nfinal reply\n' })
  expect(f.calls).toEqual(['GET events', 'snapshot', 'GET messages'])
})

for (const mode of ['eof', 'error'] as const) {
  test(`提交成功后 SSE ${mode} 报告续接方式，消息仅提交一次`, async () => {
    const f = fixture()
    f.scenario.afterSubmit = () => mode === 'error' ? f.interrupt() : f.close()
    await expect(output(() => runTurn(f.core, sessionId, 'hello', 'json'))).rejects.toThrow(`--resume ${sessionId} 接续，不会自动重发`)
    expect(f.calls).toEqual(['GET detail', 'GET events', 'POST messages'])
  })
}
