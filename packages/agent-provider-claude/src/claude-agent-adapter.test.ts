import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BackgroundTaskManager } from './background-task-manager'
import type { ClaudeAgentQueryOptions } from './claude-agent-adapter'
import type { ClaudeRewindEvidenceCaptureInput, ClaudeRewindToolEvidence } from './rewind-evidence'
import {
  applyClaudePreparedQuery,
  ClaudeAgentAdapter,
  friendlyErrorMessage,
  getWindowsPowerShellPath,
  mapSDKErrorToTypedError,
  SDK_SETTING_SOURCES,
} from './claude-agent-adapter'
import { createClaudeSdkDouble, FakeChildProcess, type ClaudeSdkDouble } from '../test-hosts/claude-sdk-double'
import { createFakeClaudeLifecyclePort } from '../test-hosts/fake-claude-lifecycle-port'

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

interface Harness {
  adapter: ClaudeAgentAdapter
  double: ClaudeSdkDouble
  dispose: () => void
}

/** 每次构造 adapter 都注入独立的 SDK 替身，不依赖全局模块 mock。 */
function createHarness(options: ConstructorParameters<typeof ClaudeAgentAdapter>[0] = {}): Harness {
  const double = createClaudeSdkDouble()
  const adapter = new ClaudeAgentAdapter({
    sdkLoader: async () => double.module,
    spawnProcess: double.spawnProcess,
    ...options,
  })
  return {
    adapter,
    double,
    dispose() {
      adapter.dispose()
      double.dispose()
    },
  }
}

function baseInput(sessionId: string, overrides: Partial<ClaudeAgentQueryOptions> = {}): ClaudeAgentQueryOptions {
  return {
    sessionId,
    prompt: 'fixture',
    sdkCliPath: '/unused/mock-claude',
    env: {},
    sdkPermissionMode: 'auto',
    allowDangerouslySkipPermissions: false,
    systemPrompt: 'test',
    ...overrides,
  }
}

describe('Claude provider：SDK 查询选项透传', () => {
  test('prepared deny 不覆盖宿主冻结 deny，最终 SDK options 保留并集', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('deny-union', {
        disallowedTools: ['Bash', 'Read'],
        prepared: { disallowedTools: ['Read', 'Write'], allowedTools: ['Read'] },
      }))
      const consuming = (async () => { for await (const _message of stream) { /* 消费 fixture */ } })()
      await waitUntil(() => harness.double.state.options !== undefined)
      expect(harness.double.state.options!.disallowedTools).toEqual(['Bash', 'Read', 'Write'])
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'deny-union', terminal_reason: 'completed' })
      await consuming
    } finally { harness.dispose() }
  })
  test('Given 一次 query When SDK 收到 options Then 关键 SDK 行为保持不变', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('passthrough', {
        model: 'claude-fixture-model',
        maxTurns: 3,
        cwd: '/fixture/cwd',
        mcpServers: { fixture: { type: 'http', url: 'https://mcp.invalid' } },
        plugins: [{ type: 'local', path: '/fixture/plugin' }],
        skills: ['code-honor'],
        allowedTools: ['Read'],
        disallowedTools: ['Bash'],
        enableFileCheckpointing: true,
        forkSession: false,
        sdkSessionId: 'sdk-session-fixture',
        additionalDirectories: ['/fixture/extra'],
        resumeSessionId: 'resume-fixture',
        resumeSessionAt: 'msg-fixture',
      }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const sdkOptions = harness.double.state.options!
      expect(sdkOptions.pathToClaudeCodeExecutable).toBe('/unused/mock-claude')
      expect(sdkOptions.model).toBe('claude-fixture-model')
      expect(sdkOptions.maxTurns).toBe(3)
      expect(sdkOptions.permissionMode).toBe('auto')
      expect(sdkOptions.allowDangerouslySkipPermissions).toBe(false)
      expect(sdkOptions.includePartialMessages).toBe(false)
      expect(sdkOptions.promptSuggestions).toBe(false)
      // SDK 不认识这个选项，传了会被静默忽略；断言不存在，防止再把无效开关当成串行控制。
      expect('toolUseConcurrency' in sdkOptions).toBe(false)
      // 未传内联 settings（managed 路径）：不得凭空造出 `settings` 键，保持只读 cwd 文件的旧行为。
      expect('settings' in sdkOptions).toBe(false)
      expect(sdkOptions.settingSources).toEqual(['project'])
      expect(sdkOptions.cwd).toBe('/fixture/cwd')
      expect(sdkOptions.resume).toBe('resume-fixture')
      expect(sdkOptions.resumeSessionAt).toBe('msg-fixture')
      expect(sdkOptions.skills).toEqual(['code-honor'])
      expect(sdkOptions.allowedTools).toEqual(['Read'])
      expect(sdkOptions.disallowedTools).toEqual(['Bash'])
      expect(sdkOptions.enableFileCheckpointing).toBe(true)
      expect(sdkOptions.forkSession).toBe(false)
      expect(sdkOptions.additionalDirectories).toEqual(['/fixture/extra'])
      expect(sdkOptions.plugins).toEqual([{ type: 'local', path: '/fixture/plugin' }])
      expect(sdkOptions.mcpServers).toEqual({ fixture: { type: 'http', url: 'https://mcp.invalid' } })
      expect(typeof sdkOptions.spawnClaudeCodeProcess).toBe('function')
      expect(sdkOptions.abortController).toBeInstanceOf(AbortController)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'sdk-1', terminal_reason: 'completed' })
      const message = await pending
      expect(message.done).toBe(false)
      expect((message.value as { session_id?: string }).session_id).toBe('sdk-1')
      // result 已 yield 后，adapter 在消费者再次取值时主动结束 SDK iterator。
      const done = await stream.next()
      expect(done.done).toBe(true)
      expect(harness.double.state.returnCalls).toBe(1)
    } finally {
      harness.dispose()
    }
  })

  test('Given chip observer When 成功 Write/Edit hook Then 按 tool ID 上报且不产生回退证据', async () => {
    const harness = createHarness()
    const observed: Array<{ id: string; path: string; source: string }> = []
    try {
      const stream = harness.adapter.query(baseInput('chip-hooks', {
        cwd: '/fixture/cwd',
        onFileChangeObserved: (id, fact) => { observed.push({ id, ...fact }) },
      }))
      const pending = stream[Symbol.asyncIterator]().next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hooks = harness.double.state.options!.hooks as {
        PostToolUse?: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>
        PostToolUseFailure?: unknown
      }
      expect(hooks.PostToolUse).toHaveLength(1)
      const hook = hooks.PostToolUse![0]!.hooks[0]!
      const context = { hook_event_name: 'PostToolUse', cwd: '/fixture/cwd' }
      await Promise.all([
        hook({ ...context, tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: 'a.ts' } }),
        hook({ ...context, tool_name: 'Edit', tool_use_id: 'e1', tool_input: { file_path: '/other/b.ts' } }),
      ])
      for (const tool_name of ['Bash', 'Read', 'mcp__write']) {
        await hook({ ...context, tool_name, tool_use_id: tool_name, tool_input: { file_path: 'ignored.ts' } })
      }
      await hook({ ...context, tool_name: 'Write', tool_input: { file_path: 'no-id.ts' } })
      await hook({ ...context, tool_name: 'Write', tool_use_id: 'empty', tool_input: { file_path: '' } })
      expect(observed).toEqual([
        { id: 'w1', path: resolve('/fixture/cwd/a.ts'), source: 'write' },
        { id: 'e1', path: resolve('/other/b.ts'), source: 'edit' },
      ])
      expect(hooks.PostToolUseFailure).toBeUndefined()
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })

  test('Given chip observer 抛错 When PostToolUse Then 不阻断 SDK', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('chip-failure', {
        cwd: '/fixture/cwd',
        onFileChangeObserved: () => { throw new Error('chip failed') },
      }))
      const pending = stream[Symbol.asyncIterator]().next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hooks = harness.double.state.options!.hooks as {
        PostToolUse: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>
      }
      await expect(hooks.PostToolUse[0]!.hooks[0]!({
        hook_event_name: 'PostToolUse', cwd: '/fixture/cwd', tool_name: 'Write',
        tool_use_id: 'w1', tool_input: { file_path: 'a.ts' },
      })).resolves.toEqual({ continue: true })
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })

  test('Given rewind evidence port When SDK 注册 hooks Then Write 以同一 tool_use_id 捕获前后版本', async () => {
    const harness = createHarness()
    const captures: ClaudeRewindEvidenceCaptureInput[] = []
    const records: ClaudeRewindToolEvidence[] = []
    const chipPaths: string[] = []
    try {
      const stream = harness.adapter.query(baseInput('rewind-hooks', {
        cwd: '/fixture/cwd',
        onFileChangeObserved: (_id, fact) => { chipPaths.push(fact.path) },
        rewindEvidence: {
          async capture(input) {
            captures.push(input)
            return {
              path: input.path,
              revision: `${input.phase}:${input.toolUseId}`,
              exists: true,
              backupRef: `backup:${input.phase}:${input.toolUseId}`,
              contentRef: `content:${input.phase}:${input.toolUseId}`,
            }
          },
          record(evidence) {
            records.push(evidence)
          },
        },
      }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hooks = harness.double.state.options!.hooks as {
        PreToolUse: Array<{ hooks: Array<(input: unknown, toolUseID?: string, options?: { signal: AbortSignal }) => Promise<unknown>> }>
        PostToolUse: Array<{ hooks: Array<(input: unknown, toolUseID?: string, options?: { signal: AbortSignal }) => Promise<unknown>> }>
      }
      expect(hooks.PreToolUse).toHaveLength(2)
      const context = { session_id: 'native', transcript_path: '/tmp/native', cwd: '/fixture/cwd', prompt_id: 'turn-1' }
      await hooks.PreToolUse[1]!.hooks[0]!({
        ...context, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_use_id: 'write-1',
        tool_input: { file_path: 'tracked.txt' },
      }, 'write-1', { signal: new AbortController().signal })
      expect(hooks.PostToolUse).toHaveLength(2)
      for (const matcher of hooks.PostToolUse) {
        await matcher.hooks[0]!({
          ...context, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_use_id: 'write-1',
          tool_input: { file_path: 'tracked.txt' }, tool_response: 'ok',
        }, 'write-1', { signal: new AbortController().signal })
      }
      expect(chipPaths).toEqual([resolve('/fixture/cwd/tracked.txt')])
      expect(captures.map(item => item.phase)).toEqual(['before', 'after'])
      expect(records).toMatchObject([{ toolUseId: 'write-1', status: 'complete' }])
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'native', terminal_reason: 'completed' })
      await pending
      await stream.next()
    } finally {
      harness.dispose()
    }
  })

  test('Given 内联 settings When 发起 query Then 以 SDK settings 选项透传且保留 settingSources', async () => {
    const harness = createHarness()
    // project 路径：SDK 只读 cwd 下的 `.claude/settings.json`，storageDir 那份必须内联下发才生效。
    const inlineSettings = {
      plansDirectory: '../../../../sessions/session-fixture/.context',
      skipWebFetchPreflight: true,
      autoMemoryDirectory: '/fixture/project/.profer/memory',
    }
    try {
      const stream = harness.adapter.query(baseInput('inline-settings', { settings: inlineSettings }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const sdkOptions = harness.double.state.options!
      expect(sdkOptions.settings).toEqual(inlineSettings)
      // settingSources 不动：cwd 的项目设置照旧读取，同名键由 flag 层（内联）覆盖。
      expect(sdkOptions.settingSources).toEqual(['project'])
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'sdk-inline', terminal_reason: 'completed' })
      const message = await pending
      expect(message.done).toBe(false)
      await stream.next()
    } finally {
      harness.dispose()
    }
  })

  test('Given SDK init 与 result When 流经 adapter Then session id、模型与上下文窗口回调都被触发', async () => {
    const harness = createHarness()
    const sessionIds: string[] = []
    const models: string[] = []
    const contextWindows: number[] = []
    try {
      const stream = harness.adapter.query(baseInput('callbacks', {
        model: 'claude-fixture-model',
        onSessionId: (id) => sessionIds.push(id),
        onModelResolved: (model) => models.push(model),
        onContextWindow: (size) => contextWindows.push(size),
      }))[Symbol.asyncIterator]()
      const first = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'system', subtype: 'init', session_id: 'native-session-fixture', model: 'resolved-model' })
      await expect(first).resolves.toMatchObject({ done: false })
      const second = stream.next()
      harness.double.push({
        type: 'result',
        subtype: 'success',
        session_id: 'native-session-fixture',
        terminal_reason: 'completed',
        modelUsage: { 'resolved-model': { contextWindow: 200_000 } },
      })
      await expect(second).resolves.toMatchObject({ done: false })
      const done = await stream.next()
      expect(done.done).toBe(true)
      expect(harness.double.state.returnCalls).toBe(1)
      expect(sessionIds).toEqual(['native-session-fixture', 'native-session-fixture'])
      expect(models).toEqual(['resolved-model'])
      expect(contextWindows).toEqual([200_000])
    } finally {
      harness.dispose()
    }
  })
})

describe('Claude provider：Skill 白名单与工具装载', () => {
  for (const { label, skills } of [
    { label: '未指定白名单', skills: undefined },
    { label: '空白名单', skills: [] as string[] },
    { label: '非空白名单', skills: ['code-honor', 'plugin:review'] },
  ]) {
    test(`Given ${label} When 发起查询 Then sdk.query 收到原始白名单状态`, async () => {
      const harness = createHarness()
      try {
        const stream = harness.adapter.query(baseInput(`skills-${label}`, { skills }))[Symbol.asyncIterator]()
        const pending = stream.next()
        await waitUntil(() => harness.double.state.options !== undefined)
        const sdkOptions = harness.double.state.options!
        if (skills === undefined) {
          expect(sdkOptions).not.toHaveProperty('skills')
        } else {
          expect(sdkOptions).toHaveProperty('skills', skills)
          expect(sdkOptions.skills).not.toBe(skills)
        }
        harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
        await pending
      } finally {
        harness.dispose()
      }
    })
  }

  test('Given 纯对话空工具数组 When 后续标准请求 Then 只在本轮显式透传 tools', async () => {
    const harness = createHarness()
    try {
      const first = harness.adapter.query(baseInput('light-tools', { tools: [] }))[Symbol.asyncIterator]()
      const pendingFirst = first.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      expect(harness.double.state.options!.tools).toEqual([])
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pendingFirst

      const second = harness.adapter.query(baseInput('standard-tools', { tools: undefined }))[Symbol.asyncIterator]()
      const pendingSecond = second.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      expect(harness.double.state.options).not.toHaveProperty('tools')
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pendingSecond
    } finally {
      harness.dispose()
    }
  })
})

describe('Claude provider：prepared 上下文与权限回调', () => {
  test('Given prepared runtime context When Claude queries Then prompt、权限回调和 MCP 进入 SDK options', async () => {
    const harness = createHarness()
    const calls: Array<{ toolName: string; toolUseID?: string }> = []
    const canUseTool = async (toolName: string, input: Record<string, unknown>, options: { toolUseID?: string }) => {
      calls.push({ toolName, ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}) })
      return { behavior: 'allow' as const, updatedInput: input, toolUseID: options.toolUseID }
    }
    try {
      const stream = harness.adapter.query(baseInput('prepared', {
        env: { LEGACY: 'keep' },
        systemPrompt: 'legacy',
        prepared: {
          credentials: { apiKey: 'prepared-key', baseUrl: 'https://prepared.invalid', provider: 'anthropic', forceBearerAuth: false },
          resources: { systemPrompt: 'prepared prompt' },
          mcpServers: { fixture: { type: 'http', url: 'https://mcp.invalid' } },
          plugins: [{ type: 'local', path: '/fixture/plugin' }],
          skills: ['prepared-skill'],
          allowedTools: ['Read'],
          disallowedTools: ['Bash'],
          canUseTool,
        },
      }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const sdkOptions = harness.double.state.options!
      expect(sdkOptions).toMatchObject({
        systemPrompt: 'prepared prompt',
        env: { LEGACY: 'keep', ANTHROPIC_API_KEY: 'prepared-key', ANTHROPIC_BASE_URL: 'https://prepared.invalid' },
        mcpServers: { fixture: { url: 'https://mcp.invalid' } },
        plugins: [{ type: 'local', path: '/fixture/plugin' }],
        skills: ['prepared-skill'],
        allowedTools: ['Read'],
        disallowedTools: ['Bash'],
      })
      const sdkCanUseTool = sdkOptions.canUseTool as (
        toolName: string,
        input: Record<string, unknown>,
        options: { signal: AbortSignal; toolUseID?: string },
      ) => Promise<unknown>
      expect(sdkCanUseTool).toEqual(expect.any(Function))
      const result = await sdkCanUseTool('Write', { file_path: 'fixture' }, { signal: new AbortController().signal, toolUseID: 'call-1' })
      expect(result).toMatchObject({ behavior: 'allow', toolUseID: 'call-1' })
      expect(calls).toEqual([{ toolName: 'Write', toolUseID: 'call-1' }])
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })

  for (const fixture of [
    { provider: 'anthropic' as const, forceBearerAuth: true, baseUrl: 'https://relay.invalid/v1/proxy', bearer: true },
    { provider: 'kimi-coding' as const, forceBearerAuth: false, baseUrl: 'https://plan.invalid/anthropic', bearer: true },
    { provider: 'anthropic' as const, forceBearerAuth: false, baseUrl: undefined, bearer: false },
    { provider: 'anthropic' as const, forceBearerAuth: false, baseUrl: 'https://api.anthropic.com', bearer: false },
  ]) test(`Given ${fixture.provider} bearer=${fixture.bearer} url=${fixture.baseUrl} When prepared auth applies Then 旧认证被清空且宿主 options 保留`, () => {
    const before = { ...process.env }
    const canUseTool = async (_name: string, input: Record<string, unknown>, options: { toolUseID?: string }) => ({ behavior: 'allow' as const, updatedInput: input, toolUseID: options.toolUseID, decisionClassification: 'user_temporary' as const })
    const prompt = { type: 'preset' as const, preset: 'claude_code' as const, append: 'frozen policy' }
    const query: ClaudeAgentQueryOptions = baseInput('auth', {
      env: { HOST: 'keep', ANTHROPIC_API_KEY: 'old', ANTHROPIC_AUTH_TOKEN: 'old', ANTHROPIC_BASE_URL: 'https://old.invalid', ANTHROPIC_CUSTOM_HEADERS: 'old', ANTHROPIC_MODEL: 'old' },
      systemPrompt: 'legacy',
      prepared: { credentials: { ...fixture, apiKey: 'fresh' }, systemPrompt: prompt, canUseTool, skills: [], plugins: [], mcpServers: {} },
    })
    const output = applyClaudePreparedQuery(query, { appVersion: '9.9.9' })
    expect(output.env!.HOST).toBe('keep')
    expect(output.env![fixture.bearer ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY']).toBe('fresh')
    expect(output.env![fixture.bearer ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN']).toBe('')
    expect(output.env!.ANTHROPIC_MODEL).toBe('old')
    expect(output.env!.ANTHROPIC_BASE_URL).toBe(fixture.baseUrl && fixture.baseUrl !== 'https://api.anthropic.com' ? fixture.baseUrl : '')
    if (fixture.provider === 'kimi-coding') expect(output.env!.ANTHROPIC_CUSTOM_HEADERS).toContain('User-Agent: Proma/9.9.9')
    else expect(output.env!.ANTHROPIC_CUSTOM_HEADERS).toBe('')
    expect(output.systemPrompt).toBe(prompt)
    expect(output.skills).toEqual([])
    expect(query.env!.ANTHROPIC_API_KEY).toBe('old')
    expect(process.env).toEqual(before)
  })
})

describe('Claude provider：后台任务 output/stop', () => {
  for (const injection of ['constructor', 'query', 'query-override', 'legacy'] as const) {
    test(`Given ${injection} task authority When SDK events stream Then output、校验与真实 stop 共用同一权威`, async () => {
      const sessionId = `tasks-${injection}`
      const { port, manager } = createFakeClaudeLifecyclePort()
      const { port: constructorPort, manager: constructorManager } = createFakeClaudeLifecyclePort()
      const harness = createHarness(injection === 'constructor' ? { processLifecycle: port }
        : injection === 'query-override' ? { processLifecycle: constructorPort } : {})
      const { adapter, double } = harness
      const dir = mkdtempSync(join(tmpdir(), 'claude-task-fixture-'))
      const outputFile = join(dir, 'output.txt')
      writeFileSync(outputFile, 'real file output')
      try {
        const stream = adapter.query(baseInput(sessionId, injection === 'query' || injection === 'query-override' ? { processLifecycle: port } : {}))[Symbol.asyncIterator]()
        const pendingFirst = stream.next()
        await waitUntil(() => double.state.options !== undefined)
        double.push({ type: 'system', subtype: 'task_started', task_id: 'task', task_type: 'local_bash' })
        await pendingFirst
        const pendingSecond = stream.next()
        double.push({ type: 'system', subtype: 'task_progress', task_id: 'task', summary: 'working' })
        await pendingSecond
        expect(await adapter.getTaskOutput(sessionId, 'task', { block: false })).toMatchObject({ status: 'running', summary: 'working' })
        await expect(adapter.stopTask('foreign', 'task', 'shell')).rejects.toThrow('不属于当前会话')
        await expect(adapter.stopTask(sessionId, 'task', 'agent')).rejects.toThrow('类型不匹配')
        expect(double.state.stopTaskCalls).toEqual([])

        double.state.stopTaskError = new Error('SDK stop failed')
        await expect(adapter.stopTask(sessionId, 'task', 'shell')).rejects.toThrow('SDK stop failed')
        expect(await adapter.getTaskOutput(sessionId, 'task')).toMatchObject({ status: 'running' })

        double.state.stopTaskError = undefined
        await adapter.stopTask(sessionId, 'task', 'shell')
        await adapter.stopTask(sessionId, 'task', 'shell')
        expect(double.state.stopTaskCalls).toEqual(['task', 'task'])
        expect(await adapter.getTaskOutput(sessionId, 'task')).toMatchObject({ status: 'stopped', isComplete: true })

        const pendingThird = stream.next()
        double.push({ type: 'system', subtype: 'task_started', task_id: 'done', task_type: 'subagent' })
        await pendingThird
        const pendingFourth = stream.next()
        double.push({ type: 'system', subtype: 'task_notification', task_id: 'done', status: 'completed', output_file: outputFile, summary: 'finished' })
        await pendingFourth
        const pendingFifth = stream.next()
        double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
        await pendingFifth
        expect(await adapter.getTaskOutput(sessionId, 'done')).toEqual({ output: 'real file output', status: 'completed', isComplete: true, summary: 'finished' })
        await adapter.stopTask(sessionId, 'done', 'agent')
        expect(double.state.stopTaskCalls).toEqual(['task', 'task'])
        if (injection !== 'legacy') {
          expect(manager.get(sessionId, 'task')?.status).toBe('stopped')
          expect(constructorManager.get(sessionId, 'task')).toBeUndefined()
          // 另一个未注入 port 的 adapter 看不到宿主记录，证明没有双写 legacy manager。
          const legacyHarness = createHarness()
          try {
            await expect(legacyHarness.adapter.getTaskOutput(sessionId, 'task')).rejects.toThrow('不属于当前会话')
          } finally {
            legacyHarness.dispose()
          }
        } else {
          // legacy：宿主未注入 port 时，使用 provider 内部 BackgroundTaskManager 兜底。
          expect(await adapter.getTaskOutput(sessionId, 'task')).toMatchObject({ status: 'stopped' })
        }
      } finally {
        harness.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  test('Given 未注入宿主 port When 使用内部兜底记录 Then 行为与宿主实现一致', async () => {
    const harness = createHarness()
    const dir = mkdtempSync(join(tmpdir(), 'claude-task-legacy-'))
    const outputFile = join(dir, 'output.txt')
    writeFileSync(outputFile, 'legacy output')
    try {
      const stream = harness.adapter.query(baseInput('legacy-internal'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'system', subtype: 'task_notification', task_id: 't', status: 'completed', output_file: outputFile })
      await pending
      expect(await harness.adapter.getTaskOutput('legacy-internal', 't')).toMatchObject({ output: 'legacy output', status: 'completed' })
      const manager = new BackgroundTaskManager()
      expect(manager.get('legacy-internal', 't')).toBeUndefined()
    } finally {
      harness.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Claude provider：终态、取消与清理', () => {
  test('Given terminal result When 本轮真正结束 Then 输入通道关闭并在 yield 后终止 iterator', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('terminal'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await expect(pending).resolves.toMatchObject({ done: false })
      // 通道关闭后 adapter 主动结束 iterator，不会继续等待 SDK 输出。
      const next = await stream.next()
      expect(next.done).toBe(true)
      expect(harness.double.state.returnCalls).toBe(1)
    } finally {
      harness.dispose()
    }
  })

  for (const terminalReason of ['aborted_streaming', 'aborted_tools', 'tool_deferred', 'hook_stopped', 'stop_hook_prevented']) {
    test(`Given terminal_reason=${terminalReason} When result 到达 Then 保留消息通道并等待下一轮`, async () => {
      const harness = createHarness()
      try {
        const stream = harness.adapter.query(baseInput(`continuable-${terminalReason}`))[Symbol.asyncIterator]()
        const pending = stream.next()
        await waitUntil(() => harness.double.state.options !== undefined)
        harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: terminalReason })
        await pending
        expect(harness.double.state.returnCalls).toBe(0)
        const pendingNext = stream.next()
        harness.double.push({ type: 'assistant', session_id: 's', message: { role: 'assistant', content: [{ type: 'text', text: 'next turn' }] } })
        const next = await pendingNext
        expect(next.done).toBe(false)
        expect(harness.double.state.returnCalls).toBe(0)
      } finally {
        harness.dispose()
      }
    })
  }

  async function park(harness: Harness) {
    const stream = harness.adapter.query(baseInput('park'))[Symbol.asyncIterator]()
    const first = stream.next()
    await waitUntil(() => harness.double.state.options !== undefined)
    const hooks = harness.double.state.options!.hooks as {
      Stop: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>
      UserPromptSubmit: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>
    }
    await hooks.Stop[0]!.hooks[0]!({ background_tasks: [{ task_id: 'bg' }] })
    harness.double.push({ type: 'result', terminal_reason: 'completed' })
    expect((await first).value._keepChannelOpenForTasks).toBe(true)
    return { stream, hooks }
  }

  test('后台进度持续到达也不能续期，超预算只通知一次并结束 SDK', async () => {
    const notices: string[] = []
    const harness = createHarness({ backgroundWaitMs: 30, onDetachedResult: (_, text) => notices.push(text) })
    let progress: ReturnType<typeof setInterval> | undefined
    try {
      const { stream } = await park(harness)
      progress = setInterval(() => harness.double.push({ type: 'system', subtype: 'task_progress', task_id: 'bg' }), 5)
      while (!(await stream.next()).done) expect(notices).toHaveLength(0)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain('可能中断')
      expect(harness.double.state.closeCalls).toBe(1)
    } finally { clearInterval(progress); harness.dispose() }
  })

  test('后台完成但宿主拒绝接管，仅通知结果，不透传续轮', async () => {
    const notices: string[] = []
    const harness = createHarness({ backgroundWaitMs: 500, beforeBackgroundWake: () => false,
      onDetachedResult: (_, text) => notices.push(text) })
    try {
      const { stream } = await park(harness)
      harness.double.push({ type: 'system', subtype: 'task_notification', task_id: 'bg', summary: '完成构建' })
      expect((await stream.next()).done).toBe(true)
      expect(notices[0]).toContain('完成构建')
      expect(harness.double.state.closeCalls).toBe(1)
    } finally { harness.dispose() }
  })

  for (const source of ['user', 'schedule_wakeup']) {
    test(`${source} 接管后取消旧预算，后续任务通知不重复申请运行权`, async () => {
      const claims: string[] = []
      const harness = createHarness({ backgroundWaitMs: 20, beforeBackgroundWake: id => { claims.push(id); return true } })
      try {
        const { stream, hooks } = await park(harness)
        if (source === 'user') {
          await harness.adapter.sendQueuedMessage('park', {
            type: 'user', message: { role: 'user', content: '继续' }, parent_tool_use_id: null,
            session_id: 'park', uuid: 'queued-1', priority: 'now',
          })
        } else {
          await hooks.UserPromptSubmit[0]!.hooks[0]!({ source })
        }
        await new Promise(resolve => setTimeout(resolve, 40))
        expect(harness.double.state.closeCalls).toBe(0)
        harness.double.push({ type: 'system', subtype: 'task_notification', task_id: 'bg' })
        expect((await stream.next()).done).toBe(false)
        expect(claims).toEqual(source === 'user' ? [] : ['park'])
        await stream.return?.()
      } finally { harness.dispose() }
    })
  }

  test('Given Stop hook 观察到后台任务 When 本轮主体结束 Then 保持通道并标注软空闲', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('background-pending'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hooks = harness.double.state.options!.hooks as {
        Stop: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>
      }
      await hooks.Stop[0]!.hooks[0]!({ background_tasks: [{ task_id: 'bg' }], session_crons: [] })
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      const message = await pending
      expect((message.value as Record<string, unknown>)._keepChannelOpenForTasks).toBe(true)
      expect(harness.double.state.returnCalls).toBe(0)

      // 后台任务结束：Stop hook 再次观察为空数组，下一轮 result 才真正关闭通道。
      await hooks.Stop[0]!.hooks[0]!({ background_tasks: [], session_crons: [] })
      const pendingNext = stream.next()
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pendingNext
      const done = await stream.next()
      expect(done.done).toBe(true)
      expect(harness.double.state.returnCalls).toBe(1)
    } finally {
      harness.dispose()
    }
  })

  test('Given PreToolUse hook When Write 父目录不存在 Then 与迁移前一致地拒绝', async () => {
    const harness = createHarness()
    const dir = mkdtempSync(join(tmpdir(), 'claude-hook-'))
    try {
      const stream = harness.adapter.query(baseInput('hook', { cwd: dir }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hooks = harness.double.state.options!.hooks as {
        PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<{ continue: boolean; decision?: string }>> }>
      }
      const blocked = await hooks.PreToolUse[0]!.hooks[0]!({ tool_name: 'Write', tool_input: { file_path: 'missing/new.txt' } })
      expect(blocked).toMatchObject({ continue: false, decision: 'block' })
      const allowed = await hooks.PreToolUse[0]!.hooks[0]!({ tool_name: 'Write', tool_input: { file_path: join(dir, 'new.txt') } })
      expect(allowed).toEqual({ continue: true })
      const other = await hooks.PreToolUse[0]!.hooks[0]!({ tool_name: 'Read', tool_input: { file_path: 'missing.txt' } })
      expect(other).toEqual({ continue: true })
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Given 流式追加消息 When 查询已就绪 Then 消息经通道注入且可软中断当前 turn', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('queued'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const initial = await harness.double.nextPromptInput()
      expect((initial as { message: { content: string } }).message.content).toBe('fixture')

      await harness.adapter.sendQueuedMessage('queued', {
        type: 'user',
        message: { role: 'user', content: 'queued turn' },
        parent_tool_use_id: null,
        session_id: 'queued',
        uuid: 'queued-1',
        priority: 'now',
      })
      const injected = await harness.double.nextPromptInput()
      expect((injected as { message: { content: string } }).message.content).toBe('queued turn')

      await harness.adapter.interruptQuery('queued')
      expect(harness.double.state.interruptCalls).toBe(1)
      await harness.adapter.setPermissionMode('queued', 'bypassPermissions', true)
      await harness.adapter.setPermissionMode('queued', 'plan', true)
      expect(harness.double.state.permissionModeCalls).toEqual(['bypassPermissions', 'plan'])
      await expect(harness.adapter.setPermissionMode('not-active', 'plan', true)).rejects.toThrow('尚未就绪或已结束')

      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })

  test('Given abort When 取消运行中会话 Then 关闭 query、中止信号并清理会话状态', async () => {
    const { port, exits } = createFakeClaudeLifecyclePort()
    const harness = createHarness({ processLifecycle: port })
    try {
      const stream = harness.adapter.query(baseInput('abort'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const controller = harness.double.state.options!.abortController as AbortController
      const child = harness.double.spawn() as FakeChildProcess
      expect(controller.signal.aborted).toBe(false)
      harness.adapter.abort('abort')
      expect(harness.double.state.closeCalls).toBe(1)
      expect(controller.signal.aborted).toBe(true)
      expect((await pending).done).toBe(true)
      // 会话状态已清理：getTaskOutput 不再命中本进程内兜底记录。
      await expect(harness.adapter.getTaskOutput('abort', 'missing')).rejects.toThrow('后台任务不存在')
      harness.adapter.dispose()
      // close/abort/dispose 都不是进程退出证据，真实 exit 后才通知一次。
      expect(exits).toEqual([])
      child.exit()
      child.exit()
      expect(exits).toEqual(['abort'])
    } finally {
      harness.dispose()
    }
  })

  test('Given SDK 流以错误结束 When 消费 adapter Then 错误透传且会话状态被清理', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('failure'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'system', subtype: 'init', session_id: 's' })
      await expect(pending).resolves.toMatchObject({ done: false })
      const pendingFailure = stream.next()
      harness.double.fail(new Error('sdk stream boom'))
      await expect(pendingFailure).rejects.toThrow('sdk stream boom')
      // 失败后 adapter 仍可被再次使用（映射已清理）。
      const second = harness.adapter.query(baseInput('failure-2'))[Symbol.asyncIterator]()
      const pendingSecond = second.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await expect(pendingSecond).resolves.toMatchObject({ done: false })
    } finally {
      harness.dispose()
    }
  })

  test('Given dispose When 释放资源 Then 关闭所有 query，进程真实退出后才通知宿主 onExit', async () => {
    const { port, exits } = createFakeClaudeLifecyclePort()
    const harness = createHarness({ processLifecycle: port })
    try {
      const stream = harness.adapter.query(baseInput('dispose'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const child = harness.double.spawn() as FakeChildProcess
      harness.double.push({ type: 'system', subtype: 'init', session_id: 's' })
      await expect(pending).resolves.toMatchObject({ done: false })
      harness.adapter.dispose()
      expect(harness.double.state.closeCalls).toBe(1)
      expect(exits).toEqual([])
      expect((await stream.next()).done).toBe(true)
      child.exit()
      child.exit()
      expect(exits).toEqual(['dispose'])

      // dispose 后 adapter 仍可再次发起 query（证明实例级状态未损坏）。
      const second = harness.adapter.query(baseInput('dispose-2'))[Symbol.asyncIterator]()
      const pendingSecond = second.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await expect(pendingSecond).resolves.toMatchObject({ done: false })
    } finally {
      harness.dispose()
    }
  })
})

describe('Claude provider：spawn 替身与进程生命周期', () => {
  test('Given spawnClaudeCodeProcess When SDK 启动子进程 Then 注入堆上限、记录 PID 并转发 stderr', async () => {
    const { port, spawns } = createFakeClaudeLifecyclePort()
    const harness = createHarness({ processLifecycle: port })
    const stderrChunks: string[] = []
    try {
      const stream = harness.adapter.query(baseInput('spawn', { onStderr: (data) => stderrChunks.push(data) }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const child = harness.double.spawn({ env: { NODE_OPTIONS: '--expose-gc' } }) as FakeChildProcess
      expect(harness.double.state.spawnCalls).toBe(1)
      expect(harness.double.state.spawnedEnvs[0]!.NODE_OPTIONS).toBe('--expose-gc --max-old-space-size=4096')
      expect(child).toBe(harness.double.state.lastChild!)
      expect(spawns).toEqual([{ sessionId: 'spawn', pid: child.pid }])
      child.stderr.emit('data', Buffer.from('stderr fixture'))
      expect(stderrChunks).toEqual(['stderr fixture'])

      const second = harness.double.spawn({ env: { NODE_OPTIONS: '--max-old-space-size=1024' } }) as FakeChildProcess
      expect(harness.double.state.spawnedEnvs[1]!.NODE_OPTIONS).toBe('--max-old-space-size=1024')
      child.exit()
      second.exit()

      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })

  test('Given 无 onStderr When 子进程有 stderr 输出 Then 仍然消费流避免缓冲阻塞', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('spawn-no-stderr'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const child = harness.double.spawn() as FakeChildProcess
      expect(() => child.stderr.resume()).not.toThrow()
      child.stderr.emit('data', Buffer.from('ignored'))
      child.exit()
      harness.double.push({ type: 'result', subtype: 'success', session_id: 's', terminal_reason: 'completed' })
      await pending
    } finally {
      harness.dispose()
    }
  })
})

describe('Claude provider：错误映射与平台 helper', () => {
  test('Given PowerShell 未加入 PATH 但系统组件存在 When 解析 Then 使用 SystemRoot 下的绝对路径', () => {
    const path = getWindowsPowerShellPath(
      { SystemRoot: 'C:\\Windows' },
      (candidate) => candidate === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
    expect(path).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  })

  test('Given 系统组件不可用 When 解析 Then 安全降级为 null', () => {
    expect(getWindowsPowerShellPath({ SystemRoot: 'C:\\Windows' }, () => false)).toBeNull()
    expect(getWindowsPowerShellPath({}, () => true)).toBeNull()
  })

  test('Given Profer Agent SDK 查询 When 配置设置来源 Then 不加载用户级 Claude 设置', () => {
    expect(SDK_SETTING_SOURCES).toEqual(['project'])
    expect(SDK_SETTING_SOURCES).not.toContain('user')
  })

  test('Given Ollama tool-result stream error When mapping Then do not classify as transient network retry', () => {
    const message = 'API Error: 500 no user query found in messages'
    const error = mapSDKErrorToTypedError('unknown', message, message)
    expect(error.code).toBe('provider_error')
    expect(error.title).toBe('Ollama 工具流兼容性错误')
    expect(error.canRetry).toBe(false)
    expect(friendlyErrorMessage(message)).toContain('Ollama')
  })

  test('Given OpenAI 官方上游请求量较大 When 映射错误 Then 使用统一文案并允许重试', () => {
    const message = 'OpenAI 官方上游服务当前请求量较大，请稍后重试。'
    const error = mapSDKErrorToTypedError('unknown', message, message)
    expect(error.code).toBe('provider_error')
    expect(error.title).toBe('OpenAI 官方服务繁忙')
    expect(error.message).toContain('与你的账户无关')
    expect(error.canRetry).toBe(true)
  })

  test('Given 独立上游 billing 页面 402 When 未注入额度检测器 Then 按普通上游错误处理（开源版不识别额度语义）', () => {
    const message = 'API Error: 402 Insufficient credit. Add funds at zyloo.io/dashboard/billing.'
    const error = mapSDKErrorToTypedError('unknown', message, message)
    // 402 不属于 429/>=500 分支，额度识别缺失时只能落到兜底。
    // 这是开源版的有意边界：开源包里不内置「额度不足，请充值」文案。
    expect(error.code).toBe('unknown_error')
    expect(error.code).not.toBe('insufficient_credits')
  })

  test('Given 独立上游 billing 页面 402 When 宿主注入额度检测器 Then 识别为不可自动重试的额度不足', () => {
    const message = 'API Error: 402 Insufficient credit. Add funds at zyloo.io/dashboard/billing.'
    const detectCredits = (text: unknown, status?: number) =>
      status === 402 || /insufficient credit/i.test(String(text)) ? { message: '平台额度不足，请联系管理员充值' } : null
    const error = mapSDKErrorToTypedError('unknown', message, message, detectCredits)
    expect(error.code).toBe('insufficient_credits')
    expect(error.title).toBe('额度不足')
    expect(error.canRetry).toBe(false)
  })

  test('Given 上游供应通道账户余额不足 When 映射错误 Then 不引导用户充值且可重试', () => {
    const message = 'API Error: 403 {"error":"当前模型供应通道额度不足","code":"upstream_channel_insufficient"}'
    const error = mapSDKErrorToTypedError('unknown', message, message)
    expect(error.code).toBe('provider_error')
    expect(error.title).toBe('模型供应通道暂不可用')
    expect(error.canRetry).toBe(true)
    expect(error.actions.some((action) => action.action === 'open_credits')).toBe(false)
  })

  test('Given provider 实例 When 读取能力快照 Then 原生能力全部保持', () => {
    const harness = createHarness()
    try {
      const capabilities = harness.adapter.getCapabilities()
      expect(capabilities).toEqual({
        supportsTaskOutput: true,
        supportsTaskStop: true,
        supportsRewind: true,
        supportsInterrupt: true,
        supportsQueuedMessage: true,
        supportsBackgroundWakeup: true,
        supportsNativeMcp: true,
        runtimeSupportsSubagents: true,
      })
      expect(typeof harness.adapter.errorHelpers.shouldKeepChannelOpen).toBe('function')
      expect(harness.adapter.isAnthropicProxyProvider('kimi-api')).toBe(true)
      expect(harness.adapter.isAnthropicProxyProvider('openai')).toBe(false)
    } finally {
      harness.dispose()
    }
  })
})

describe('Claude provider：一次性收尾建议（takeTodoWrapUp）', () => {
  function postToolBatchHook(harness: Harness): (input: { agent_id?: string }) => Promise<unknown> {
    const hooks = harness.double.state.options?.hooks as { PostToolBatch?: { hooks: ((event: unknown) => Promise<unknown>)[] }[] } | undefined
    const hook = hooks?.PostToolBatch?.[0]?.hooks[0]
    if (!hook) throw new Error('PostToolBatch 钩子未注册')
    return hook
  }

  test('Given takeTodoWrapUp 主线程返回提示 When PostToolBatch Then additionalContext 注入且不打断', async () => {
    const harness = createHarness()
    try {
      let calls = 0
      const wrapUp = async () => { calls += 1; return '建议收尾' }
      const stream = harness.adapter.query(baseInput('wrap-up', { takeTodoWrapUp: wrapUp }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const hook = postToolBatchHook(harness)
      const result = await hook({}) as { continue: boolean; hookSpecificOutput?: { hookEventName: string; additionalContext?: string } }
      expect(result.continue).toBe(true)
      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolBatch')
      expect(result.hookSpecificOutput?.additionalContext).toBe('建议收尾')
      expect(calls).toBe(1)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'wrap-up', terminal_reason: 'completed' })
      await pending
    } finally { harness.dispose() }
  })

  test('Given takeTodoWrapUp 返回 undefined When PostToolBatch Then 不注入且 continue', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('wrap-up-none', { takeTodoWrapUp: async () => undefined }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const result = await postToolBatchHook(harness)({}) as { continue: boolean; hookSpecificOutput?: unknown }
      expect(result.continue).toBe(true)
      expect(result.hookSpecificOutput).toBeUndefined()
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'wrap-up-none', terminal_reason: 'completed' })
      await pending
    } finally { harness.dispose() }
  })

  test('Given 子代理触发的 PostToolBatch When 主钩子 Then 不注入（避开子代理）', async () => {
    const harness = createHarness()
    try {
      let calls = 0
      const stream = harness.adapter.query(baseInput('wrap-up-sub', { takeTodoWrapUp: async () => { calls += 1; return 'x' } }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const result = await postToolBatchHook(harness)({ agent_id: 'sub-1' }) as { continue: boolean; hookSpecificOutput?: unknown }
      expect(result.continue).toBe(true)
      expect(result.hookSpecificOutput).toBeUndefined()
      expect(calls).toBe(0)
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'wrap-up-sub', terminal_reason: 'completed' })
      await pending
    } finally { harness.dispose() }
  })

  test('Given takeTodoWrapUp 抛错 When PostToolBatch Then 吞掉错误不影响原任务', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('wrap-up-err', {
        takeTodoWrapUp: async () => { throw new Error('boom') },
      }))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      const result = await postToolBatchHook(harness)({}) as { continue: boolean; hookSpecificOutput?: unknown }
      expect(result.continue).toBe(true)
      expect(result.hookSpecificOutput).toBeUndefined()
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'wrap-up-err', terminal_reason: 'completed' })
      await pending
    } finally { harness.dispose() }
  })

  test('Given 未提供 takeTodoWrapUp When 查询 Then 不注册 PostToolBatch 钩子', async () => {
    const harness = createHarness()
    try {
      const stream = harness.adapter.query(baseInput('no-wrap-up'))[Symbol.asyncIterator]()
      const pending = stream.next()
      await waitUntil(() => harness.double.state.options !== undefined)
      expect(harness.double.state.options?.hooks).not.toHaveProperty('PostToolBatch')
      harness.double.push({ type: 'result', subtype: 'success', session_id: 'no-wrap-up', terminal_reason: 'completed' })
      await pending
    } finally { harness.dispose() }
  })
})
