import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_IPC_CHANNELS, assertPiExecution, classifyAgentHistory, compactProviderFields, turnResourceOptions } from '@profer/shared'

const source = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')

test('本机Core未就绪消息保留根因，无根因时返回有限文本而非自递归', () => {
  const body = source.match(/function localCoreNotReadyMessage\(\): string \{([\s\S]*?)\n\}/)?.[1]
  expect(body).toBeDefined()
  const create = (reason: string | null): (() => string) => new Function('getLocalCoreStartFailure', `return function localCoreNotReadyMessage() { ${body} }`)(() => reason) as () => string
  expect(create('fixture-startup')()).toBe('本机Core尚未就绪：fixture-startup')
  expect(create(null)()).toBe('本机Core尚未就绪')
})

test('远端发送完整转发本轮渠道模型，list迟到目标切换时不能发送', async () => {
  const start = source.indexOf('  ipcMain.handle(\n    AGENT_IPC_CHANNELS.SEND_MESSAGE,')
  const end = source.indexOf('\n  )', start)
  expect(start).toBeGreaterThan(0)
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end + 4))
  for (const stale of [false, true]) {
    const sent: unknown[] = []
    let generation = 1
    let history: string | undefined = 'pi'
    const client = {
      listSessions: async () => { if (stale) generation++; return [{ id: 'session', agentRuntime: history }] },
      sendMessage: async (...args: unknown[]) => {
        const guard = args[3]
        if (typeof guard !== 'function') throw new Error('缺少目标保护')
        guard()
        sent.push(args.slice(0, 3))
      },
    }
    let invoke: ((event: object, input: object) => Promise<void>) | undefined
    const dependencies = {
      AGENT_IPC_CHANNELS, assertPiExecution, classifyAgentHistory, compactProviderFields, turnResourceOptions, assertSensitiveAgentIpcSender() {}, getCurrentCoreTargetId: () => 'remote',
      getActiveCoreClient: () => client, getCoreTargetGeneration: () => generation, currentCoreId: () => 'linux',
      parseCoreSessionId: () => ({ coreId: 'linux', sessionId: 'session' }),
      registerWebContents() {}, randomUUID: () => 'fixture-uuid',
      startCoreSessionMirror: async () => {},
      createAgentRunContext: () => ({ traceId: 'fixture' }),
      logLifecycle() {},
      assertExecutionEnvironment: () => undefined,
      ipcMain: { handle: (_channel: string, callback: typeof invoke) => { invoke = callback } },
    }
    new Function(...Object.keys(dependencies), js)(...Object.values(dependencies))
    if (!invoke) throw new Error('未注册发送handler')
    for (const origin of [{ initiator: 'automation' }, { triggeredBy: 'goal' }, { taskOrigin: { actor: { type: 'agent' } } }, { messageAuthor: { type: 'system' } }]) {
      await expect(invoke({ sender: {} }, { ...origin, sessionId: 'core:linux:session', userMessage: 'fixture', skipGoalOnce: true })).rejects.toThrow('手动发送')
    }
    expect(sent).toEqual([])
    if (!stale) {
      for (history of ['claude', undefined, 'future']) {
        await expect(invoke({ sender: {} }, { sessionId: 'core:linux:session', agentRuntime: 'pi', userMessage: 'no' })).rejects.toThrow('新建 Pi')
      }
      history = 'pi'
      await expect(invoke({ sender: {} }, { sessionId: 'core:linux:session', agentRuntime: 'claude', userMessage: 'no' })).rejects.toThrow('Pi')
      expect(sent).toEqual([])
    }
    const promise = invoke({ sender: {} }, { sessionId: 'core:linux:session', channelId: 'chosen-channel', modelId: 'chosen-model', userMessage: 'fixture', rawUserMessage: 'raw', startedAt: 123, skipUserMcpOnce: true })
    if (stale) { await expect(promise).rejects.toThrow('Core'); expect(sent).toEqual([]) }
    else {
      await promise
      expect(sent).toEqual([['session', 'fixture', { channelId: 'chosen-channel', modelId: 'chosen-model', uuid: 'fixture-uuid', rawUserMessage: 'raw', startedAt: 123, skipUserMcpOnce: true, context: { traceId: 'fixture' } }]])
    }
  }
})

test('本机直跑发送保留本机会话 ID，走桌面协调链而非 Core', async () => {
  const start = source.indexOf('  ipcMain.handle(\n    AGENT_IPC_CHANNELS.SEND_MESSAGE,')
  const end = source.indexOf('\n  )', start)
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.slice(start, end + 4))
  const sender = {}
  const input = { sessionId: 'local-session', channelId: 'core-channel', userMessage: 'fixture' }
  let invoke: ((event: object, input: object) => Promise<void>) | undefined
  let coordinated: object | undefined
  const deps = {
    AGENT_IPC_CHANNELS, assertPiExecution, classifyAgentHistory, turnResourceOptions, assertSensitiveAgentIpcSender() {}, getCurrentCoreTargetId: () => 'local',
    normalizeUserSendInput: (value: object) => value,
    isLocalCoreEnabled: () => false, getLocalCoreClient: () => null,
    goalProposalInputFor: () => undefined,
    coordinateAgentSend: async (value: object, ports: { startAgent: () => Promise<void> }) => { coordinated = value; await ports.startAgent() },
    getAgentSessionMeta: () => ({ id: 'local-session' }),
    getAgentWorkspace: () => ({ slug: 'ws' }),
    getChannelById: () => undefined,
    presetReferenceForId: () => ({ presetId: 'standard' }),
    DEFAULT_PRESET_ID: 'standard',
    updateAgentSessionUiMeta: () => {},
    getAgentPresetByReference: () => ({}),
    feishuBridgeManager: { startSessionMirrorRun: async () => {} },
    logLifecycle() {},
    async runAgent(value: object, owner: object) {
      expect(value).toMatchObject(input)
      expect((value as { goalProposal?: unknown }).goalProposal).toBeUndefined()
      expect(owner).toBe(sender)
    },
    assertExecutionEnvironment: () => undefined,
    ipcMain: { handle: (_name: string, callback: typeof invoke) => { invoke = callback } },
  }
  new Function(...Object.keys(deps), js)(...Object.values(deps))
  await invoke!({ sender }, input)
  expect(coordinated).toMatchObject(input)
})
