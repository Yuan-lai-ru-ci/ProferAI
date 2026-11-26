import { expect, test } from 'bun:test'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { CHAT_IPC_CHANNELS as C, CORE_CHAT_REQUEST_OPERATIONS as R } from '@profer/shared'
import { createCoreChat } from './chat'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

const privateValues = [
  'SYNTHETIC_CREDENTIAL_PRIVATE',
  '/synthetic/private/session.json',
  'SYNTHETIC_PROVIDER_BODY_PRIVATE',
  'SYNTHETIC_CAUSE_PRIVATE',
  'SYNTHETIC_STACK_PRIVATE',
]

function privateError(): Error {
  const error = Object.assign(new Error(privateValues.slice(0, 3).join(' ')), {
    request: { headers: { authorization: `Bearer ${privateValues[0]}` }, body: privateValues[2] },
    cause: new Error(privateValues[3]),
  })
  error.stack = privateValues[4]
  return error
}

function expectSafeDiagnostics(logs: unknown[][]): void {
  // 不能通过删掉诊断来满足隐私断言；也不能只清洗message却留下cause/custom properties。
  expect(logs.length).toBeGreaterThan(0)
  const printed = inspect(logs, { depth: 8 })
  for (const value of privateValues) expect(printed).not.toContain(value)
  for (const args of logs) {
    expect(args.length).toBeGreaterThan(0)
    for (const arg of args) expect(typeof arg).toBe('string')
    expect(String(args[0])).toContain('[Core] Chat请求')
  }
}

const unknownResponse = {
  error: {
    version: 1,
    code: 'CHAT_REQUEST_UNAVAILABLE',
    message: 'Core Chat请求状态未知，请查询原请求',
    disposition: 'unknown',
  },
}

for (const loggerThrows of [false, true]) {
  test(`typed HTTP diagnostics: loggerThrows=${loggerThrows}, private error stays hidden and unknown envelope survives`, async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'chat-safe-http-'))
    const runtime = createCoreAgentRuntime({
      configDir, workspaceRoot: join(configDir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true,
    })
    const originalChat = runtime.chat
    let calls = 0
    // 仅隔离operation结果；鉴权、typed route、catch与HTTP序列化均为实际实现。
    runtime.chat = { ...originalChat, operation: async () => { calls++; throw privateError() } }
    const server = createCoreServer({ runtime, version: 'test', apiKey: 'fixture-owner' })
    const originalConsole = console.error
    const logs: unknown[][] = []
    const responses: Array<{ status: number; value: unknown }> = []
    try {
      await listenCoreServer(server, '127.0.0.1', 0)
      console.error = (...args: unknown[]) => {
        logs.push(args)
        if (loggerThrows) throw new Error('SYNTHETIC_LOG_SINK_FAILURE')
      }
      for (const operation of [R.SUBMIT, R.STATUS]) {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat/operations`, {
          method: 'POST',
          headers: { authorization: 'Bearer fixture-owner', 'content-type': 'application/json' },
          body: JSON.stringify({ operation, args: [{}] }),
        })
        responses.push({ status: response.status, value: await response.json() })
      }
    } finally {
      console.error = originalConsole
      runtime.chat = originalChat
      try { await closeCoreServer(server); await runtime.shutdown() }
      finally { rmSync(configDir, { recursive: true, force: true }) }
    }
    expect(calls).toBe(2)
    for (const response of responses) expect(response).toEqual({ status: 400, value: unknownResponse })
    expectSafeDiagnostics(logs)
  })

  test(`CoreChat terminal-storage diagnostics: loggerThrows=${loggerThrows}, fixed fallback and drain survive without raw errors`, async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'chat-safe-drain-'))
    const events: Array<{ channel: string; payload: Record<string, unknown> }> = []
    const logs: unknown[][] = []
    let finish: (() => void) | undefined
    let entered!: () => void
    let fetches = 0
    const fetching = new Promise<void>(resolve => { entered = resolve })
    const chat = createCoreChat({
      configDir,
      listChannels: () => [{ id: 'fake', name: 'Fake', provider: 'openai', baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', models: [{ id: 'model', name: 'Model', enabled: true }] }],
      emit: (_id, channel, payload) => events.push({ channel, payload: payload as Record<string, unknown> }),
      requestWrite: (file, bytes) => {
        if (JSON.parse(bytes).phase === 'terminal') throw privateError()
        writeFileSync(`${file}.tmp`, bytes)
        renameSync(`${file}.tmp`, file)
      },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        fetches++
        return new Response(new ReadableStream({
          start(controller) {
            entered()
            finish = () => {
              controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"reply"}}]}\n\ndata: [DONE]\n\n'))
              controller.close()
            }
            init?.signal?.addEventListener('abort', () => controller.error(new Error('fixture abort')), { once: true })
          },
        }))
      }) as typeof fetch,
    })
    const originalConsole = console.error
    let rejection: unknown
    let phase: string | undefined
    let activeRuns: unknown
    try {
      const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture', 'model', 'fake']) as { id: string }
      await chat.operation(R.SUBMIT, [{ conversationId: meta.id, runId: 'run', userMessage: 'question', messageHistory: [], channelId: 'fake', modelId: 'model' }])
      await fetching
      console.error = (...args: unknown[]) => {
        logs.push(args)
        if (loggerThrows) throw new Error('SYNTHETIC_LOG_SINK_FAILURE')
      }
      // 先关闭fake流，再shutdown；立即观察drain rejection，不能留下无人处理的run promise。
      expect(finish).toBeDefined()
      finish!()
      await chat.shutdown().catch(error => { rejection = error })
      phase = chat.requestStatus(meta.id, 'run')?.phase
      activeRuns = chat.snapshot().activeRuns
    } finally {
      console.error = originalConsole
      try { await chat.shutdown().catch(() => {}) }
      finally { rmSync(configDir, { recursive: true, force: true }) }
    }
    expect(phase).toBe('running')
    expect(activeRuns).toEqual([])
    expect(fetches).toBe(1)
    expect(events.filter(event => event.channel === C.STREAM_COMPLETE)).toHaveLength(0)
    expect({
      rejection: rejection instanceof Error ? rejection.message : rejection,
      fallback: events.some(event => event.channel === C.STREAM_ERROR && event.payload.code === 'chat_request_storage_failed'),
    }).toEqual({ rejection: undefined, fallback: true })
    expectSafeDiagnostics(logs)
  })
}
