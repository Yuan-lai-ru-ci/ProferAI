import { describe, expect, test } from 'bun:test'
import type { AgentProviderAdapter, AgentQueryInput, SDKMessage } from '@profer/shared'
import { AgentExecutionRejectedError } from '@profer/shared'
import { RuntimeRoutingAgentAdapter } from './runtime-routing-adapter'

function createAdapter(calls: string[], errorPrefix = '', capabilities?: Partial<ReturnType<NonNullable<AgentProviderAdapter['getCapabilities']>>>): AgentProviderAdapter {
  return {
    async *query(input: AgentQueryInput): AsyncIterable<SDKMessage> {
      calls.push(`query:${input.sessionId}`)
      yield { type: 'system' } as SDKMessage
      await new Promise<void>(() => {})
    },
    abort(sessionId) { calls.push(`abort:${sessionId}`) },
    async sendQueuedMessage(sessionId, _message, options) {
      calls.push(`queue:${sessionId}:${options?.interrupt ?? false}`)
    },
    async getTaskOutput(sessionId, taskId) {
      calls.push(`output:${sessionId}:${taskId}`)
      return { output: 'done', isComplete: true, status: 'completed' }
    },
    async stopTask(sessionId, taskId, expectedType) {
      if (expectedType === 'shell') throw new Error('类型不匹配')
      calls.push(`task-stop:${sessionId}:${taskId}`)
    },
    dispose() { calls.push('dispose') },
    ...(capabilities ? { getCapabilities: () => ({
      supportsTaskOutput: false,
      supportsTaskStop: false,
      supportsRewind: false,
      supportsInterrupt: false,
      supportsQueuedMessage: false,
      supportsBackgroundWakeup: false,
      supportsNativeMcp: false,
      runtimeSupportsSubagents: false,
      ...capabilities,
    }) } : {}),
    errorHelpers: {
      friendlyErrorMessage: value => `${errorPrefix}${value}`,
      isPromptTooLongError: () => false,
      isThinkingSignatureError: () => false,
      mapSDKErrorToTypedError: () => ({ code: 'unknown_error', title: 'error', message: 'error', recoverable: false, canRetry: false, actions: [] }),
      extractErrorDetails: () => ({ detailedMessage: '', originalError: '' }),
      shouldKeepChannelOpen: () => false,
    },
  }
}

describe('RuntimeRoutingAgentAdapter', () => {
  for (const runtime of ['pi'] as const) {
    test(`Skill 快照先就绪、${runtime} query 后启动时，注册回调释放队列且只路由本轮`, async () => {
      const calls: string[] = []
      const router = new RuntimeRoutingAgentAdapter({ [runtime]: createAdapter(calls) })
      let ready!: () => void
      const registered = new Promise<void>(resolve => { ready = resolve })
      const iterator = router.query({ sessionId: 'setup', prompt: 'hi', agentRuntime: runtime, onRuntimeRegistered: ready })[Symbol.asyncIterator]()
      const queued = registered.then(() => router.sendQueuedMessage('setup', {
        type: 'user', uuid: 'q', session_id: 'setup', parent_tool_use_id: null,
        message: { role: 'user', content: 'next /skill:pdf' },
      }, { skillMentions: [] }))
      expect(calls).toEqual([])
      await iterator.next()
      await queued
      expect(calls).toEqual(['query:setup', 'queue:setup:false'])
      await iterator.return?.()
      router.dispose()
    })
  }
  test('Given only a Claude adapter When a Claude session runs Then 拒绝在路由前发生且不向 Claude 适配器发包', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ claude: createAdapter(calls) })
    await expect(async () => {
      for await (const _ of router.query({ sessionId: 'claude-session', prompt: 'hi', agentRuntime: 'claude' })) {}
    }).toThrow(AgentExecutionRejectedError)
    expect(calls).toEqual([])
    router.dispose()
  })

  test('Given no Pi adapter When a Pi session runs Then returns an explicit unavailable error without invoking Claude', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ claude: createAdapter(calls) })
    await expect(async () => {
      for await (const _ of router.query({ sessionId: 'pi-session', prompt: 'hi', agentRuntime: 'pi' })) {}
    }).toThrow('Pi Agent runtime 当前不可用')
    expect(calls).toEqual([])
  })

  test('Given an active Pi query When adding an interrupt message Then routes options only to Pi', async () => {
    const claudeCalls: string[] = []
    const piCalls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({
      claude: createAdapter(claudeCalls, 'claude:'),
      pi: createAdapter(piCalls, 'pi:'),
    })
    const iterator = router.query({ sessionId: 'pi-session', prompt: 'hi', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    await iterator.next()
    await router.sendQueuedMessage('pi-session', {
      type: 'user',
      uuid: 'queued',
      session_id: 'pi-session',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'next' },
    }, { interrupt: true })
    await iterator.return?.()

    expect(piCalls).toEqual(['query:pi-session', 'queue:pi-session:true'])
    expect(claudeCalls).toEqual([])
  })

  test('Given an inactive session When adding a queue message Then never falls back to Claude', async () => {
    const claudeCalls: string[] = []
    const piCalls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ claude: createAdapter(claudeCalls), pi: createAdapter(piCalls) })
    await expect(router.sendQueuedMessage('unknown', {
      type: 'user',
      uuid: 'queued',
      session_id: 'unknown',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'next' },
    })).rejects.toThrow('当前活跃 Agent runtime 不支持追加消息')
    expect(claudeCalls).toEqual([])
    expect(piCalls).toEqual([])
  })

  test('Given a completed query When reading or stopping a task Then routes through the session runtime', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls) })
    const iterator = router.query({ sessionId: 'completed-session', prompt: 'hi', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.return?.()

    await expect(router.getTaskOutput('completed-session', 'task-1')).resolves.toMatchObject({ output: 'done' })
    await router.stopTask('completed-session', 'task-1')
    expect(calls).toContain('output:completed-session:task-1')
    expect(calls).toContain('task-stop:completed-session:task-1')
  })

  test('Given a completed query When stopping with the wrong task type Then rejects before adapter execution', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls) })
    const iterator = router.query({ sessionId: 'typed-session', prompt: 'hi', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    await iterator.next()
    await iterator.return?.()

    // Router forwards the type contract; the real provider adapter enforces the
    // same ownership/type check before invoking SDK stopTask.
    await expect(router.stopTask('typed-session', 'task-1', 'shell')).rejects.toThrow('类型不匹配')
    expect(calls).not.toContain('task-stop:typed-session:task-1')
  })

  test('Given a runtime When reading its capabilities Then reports explicit support differences', () => {
    const router = new RuntimeRoutingAgentAdapter({
      claude: createAdapter([]),
      pi: createAdapter([], '', {
        supportsTaskOutput: false,
        supportsTaskStop: false,
        supportsQueuedMessage: true,
      }),
    })
    expect(router.getRuntimeCapabilities('pi')).toMatchObject({
      available: true,
      supportsTaskOutput: false,
      supportsTaskStop: false,
      supportsQueuedMessage: true,
    })
  })

  test('Given Claude 只是一个已退役标记 When 读取其能力 Then 永不宣告可用，即使注册了 Claude 适配器', () => {
    const router = new RuntimeRoutingAgentAdapter({
      claude: createAdapter([]),
      pi: createAdapter([]),
    })
    for (const runtime of ['claude'] as const) {
      const capabilities = router.getRuntimeCapabilities(runtime)
      expect(capabilities.available).toBe(false)
      expect(capabilities.supportsTaskOutput).toBe(false)
      expect(capabilities.supportsTaskStop).toBe(false)
      expect(capabilities.supportsBackgroundWakeup).toBe(false)
      expect(capabilities.supportsNativeMcp).toBe(false)
    }
    const onlyClaude = new RuntimeRoutingAgentAdapter({ claude: createAdapter([]) })
    expect(onlyClaude.getRuntimeCapabilities('claude').available).toBe(false)
    expect(onlyClaude.getRuntimeCapabilities('pi').available).toBe(false)
  })

  test('Given an unavailable runtime When reading capabilities Then reports unavailable without falling back', () => {
    const router = new RuntimeRoutingAgentAdapter({ claude: createAdapter([]) })
    expect(router.getRuntimeCapabilities('pi')).toMatchObject({
      runtime: 'pi',
      available: false,
      supportsTaskOutput: false,
      supportsTaskStop: false,
    })
  })

  test('Given overlapping runs of the same session When an old query closes Then stop still targets the newer runtime binding', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls) })
    const old = router.query({ sessionId: 'overlap', prompt: 'old', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    const current = router.query({ sessionId: 'overlap', prompt: 'new', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    await old.next()
    await current.next()
    await old.return?.()
    router.abort('overlap')
    expect(calls).toEqual(['query:overlap', 'query:overlap', 'abort:overlap'])
    await current.return?.()
    router.dispose()
  })

  test('Given Pi runtime When resolving error helpers Then returns Pi helpers instead of Claude helpers', () => {
    const router = new RuntimeRoutingAgentAdapter({
      claude: createAdapter([], 'claude:'),
      pi: createAdapter([], 'pi:'),
    })
    expect(router.getErrorHelpers('pi').friendlyErrorMessage('failure')).toBe('pi:failure')
  })
})

describe('Pi 单引擎路由准入', () => {
  test('Given 只注册 Pi When 显式 Claude 或未知、省略值请求运行 Then 在任何请求发出前拒绝', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls, 'pi:') })
    for (const agentRuntime of ['claude', '', 'legacy', null] as const) {
      const error = await (async () => {
        try {
          for await (const _ of router.query({ sessionId: 'pi-only', prompt: 'hi', ...(agentRuntime !== undefined ? { agentRuntime } : {}) } as AgentQueryInput)) {}
          return undefined
        } catch (reason) { return reason }
      })()
      expect(error).toBeInstanceOf(AgentExecutionRejectedError)
      expect((error as AgentExecutionRejectedError).code).toBe('AGENT_EXECUTION_REJECTED')
    }
    expect(calls).toEqual([])
    router.dispose()
  })

  test('Given 只注册 Pi When 请求省略 runtime Then 新建/无会话按 Pi 执行', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls, 'pi:') })
    const iterator = router.query({ sessionId: 'omitted', prompt: 'hi' })[Symbol.asyncIterator]()
    await iterator.next()
    router.abort('omitted')
    expect(calls).toEqual(['query:omitted', 'abort:omitted'])
    await iterator.return?.()
    router.dispose()
  })

  test('Given 只注册 Pi When 读取错误帮助、能力、停止与队列 Then 不因未注册 Claude 而降级', async () => {
    const calls: string[] = []
    const router = new RuntimeRoutingAgentAdapter({ pi: createAdapter(calls, 'pi:') })
    expect(router.errorHelpers.friendlyErrorMessage('failure')).toBe('pi:failure')
    expect(router.getErrorHelpers('pi').friendlyErrorMessage('failure')).toBe('pi:failure')
    expect(router.getRuntimeCapabilities('pi')).toMatchObject({ runtime: 'pi', available: true })
    const iterator = router.query({ sessionId: 'pi-session', prompt: 'hi', agentRuntime: 'pi' })[Symbol.asyncIterator]()
    await iterator.next()
    await router.sendQueuedMessage('pi-session', {
      type: 'user', uuid: 'queued', session_id: 'pi-session', parent_tool_use_id: null,
      message: { role: 'user', content: 'next' },
    }, { interrupt: true })
    router.abort('pi-session')
    expect(calls).toEqual(['query:pi-session', 'queue:pi-session:true', 'abort:pi-session'])
    await iterator.return?.()
    router.dispose()
  })

  test('Given 未注册 Pi When 请求 Pi Then 仍返回明确不可用错误而不产生消息', async () => {
    const router = new RuntimeRoutingAgentAdapter({})
    await expect(async () => {
      for await (const _ of router.query({ sessionId: 'pi-session', prompt: 'hi', agentRuntime: 'pi' })) {}
    }).toThrow('Pi Agent runtime 当前不可用')
    expect(router.getRuntimeCapabilities('pi')).toMatchObject({ runtime: 'pi', available: false })
  })
})
