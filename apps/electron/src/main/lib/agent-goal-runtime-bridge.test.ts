import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isChannelEnabledForRuntime, resolveAgentRuntimeChannelConflict, resolveRunInitiator, normalizeAgentRuntime, AgentSessionRuntimeMismatchError, AgentExecutionRejectedError, assertPiExecution, classifyAgentHistory } from '@profer/shared'
import { buildAgentSessionUiProjection } from './agent-session-ui-projection'
import type { AgentSessionMeta, AgentWorkspace, AgentMessage, AgentSendInput, AgentStreamPayload, SDKMessage } from '@profer/shared'
import type { AgentOrchestrator, SessionCallbacks } from './agent-orchestrator'
import { AgentRunAlreadyActiveError, releaseActiveSession, tryAcquireActiveSession, isPartialSDKMessage } from './agent-orchestrator-p0-guards'
import { normalizeAgentEndReason } from './agent-end-reason'
import { shouldClearSessionUnreadOnRunStart, shouldMarkSessionUnreadOnCompletion } from './agent-unread-policy'
import { createAgentRunOutcomeReporter } from './agent-run-outcome'
import { AgentRunLedger, createInMemoryRunLedgerPort, createAgentRunContext, stampRunMessage, appendRunOriginPrompt, createRunTriggerMessage, createAgentQueryPreparationPort, createAgentRunOwnershipRegistry, createAgentRunOwnershipView, createAgentRunRejectionError } from '@profer/agent-runtime'
import { createElectronPermissionPort } from './agent-runtime-permission-port'
import { resolveCredentialPreflightTypedError } from './agent-preflight-typed-errors'
import { normalizeHeadlessSendInput } from './agent-input-origin'
import { forwardHeadlessAgentCompletion, getAgentStopCompletionOptions } from './agent-headless-runner-registry'
import { createShadowEvidenceLedger, resolveWriteToolFact, sameEvidencePath } from './workspace-shadow-write-evidence'
import { createShadowEditSink } from './workspace-shadow-edits'

// 本文件验证的是**旧路径**的拒绝语义（runtime 与渠道不匹配等）。
// 新链已默认开启，这里显式关掉，避免用例静默切到另一条分支。
process.env.PROFER_RUNTIME_HEADLESS = '0'
process.env.PROFER_RUNTIME_DESKTOP = '0'

// 编译真实 service 函数和 orchestrator 类，显式注入边界依赖。
// 不导入 Electron 单例、不读写用户目录、不加载或修改 Claude/Pi adapter。
// 这里验证 bridge/lifecycle 契约，不把受控回调测试声称为真实模型 E2E。
const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' })
function compile<T>(source: string, symbol: string, dependencies: Record<string, unknown>): T {
  const compiled = transpiler.transformSync(source.replace(/export /g, ''))
  return new Function(...Object.keys(dependencies), `${compiled}\nreturn ${symbol}`)(...Object.values(dependencies)) as T
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const quietConsole = { log() {}, info() {}, warn() {}, error() {} }
const serviceSource = readFileSync(new URL('./agent-service.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** 切一段真实 service 源码；标记失效立即抛错，避免“切到空串仍假绿”。 */
function serviceSlice(label: string, startMarker: string, endMarker: string): string {
  const start = serviceSource.indexOf(startMarker)
  const end = serviceSource.indexOf(endMarker, start + startMarker.length)
  if (start < 0 || end <= start) throw new Error(`${label} 切片标记已失效：${startMarker}`)
  return serviceSource.slice(start, end)
}

// 切片只能落在函数边界，因此 runAgent / runAgentHeadless 会引用位于切片外的真实 helper。
// 活跃判定、未读策略、headless 开关判定本身就是 run 生命周期逻辑，必须编译真实实现，
// 只注入它们的边界依赖（模块单例 / 未读落盘 / 设置模式）；用等价闭包代替会让被验证的契约静默失效。
const activeSessionHelpersSource = serviceSlice('活跃判定 helper', 'function getAgentSessionRunState(', 'export function restoreActiveAgentStreams(')
const unreadPolicyHelpersSource = serviceSlice('未读策略 helper', 'function clearSessionUnreadOnRequestEntry(', 'export async function runAgent(')
const headlessGateSource = serviceSlice('headless 开关判定', 'function canUseRuntimeHeadless(', '/**\n * 将完整 headless 输入交给 runtime coordinator')

// 从 `resolveInputInitiator` 起切：runAgent 入口的发起者推断与三条未读策略 helper 都是 run 生命周期
// 自身的真实逻辑，必须一起编译进来，只把它们的边界依赖（设置模式 / 未读落盘 / 策略判定）注入。
// 若只从 `export async function runAgent(` 起切，slice 会引用未注入的模块级 helper，编译期不报、
// 运行时才 ReferenceError，整类契约会静默失效。
const runAgentSource = `${activeSessionHelpersSource}\n${serviceSlice('runAgent', 'function resolveInputInitiator(', '/**\n * 无渲染进程')}`
if (!runAgentSource.includes('export async function runAgent(')) throw new Error('runAgent slice 起点已失效：未包含 runAgent 函数体')
const orchestratorSource = readFileSync(new URL('./agent-orchestrator.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

type RunOutcome = Parameters<NonNullable<AgentSendInput['onRunOutcome']>>[0]
type UnreadPolicyMode = 'auto' | 'manual'
function serviceFixture(sendMessage: (input: AgentSendInput, callbacks: SessionCallbacks) => Promise<void>, isActive = () => false, unreadMode: UnreadPolicyMode = 'auto') {
  const events: AgentStreamPayload[] = []
  const unreadWrites: Array<{ sessionId: string; unread: boolean }> = []
  const webContents = { isDestroyed: () => false, send() {} }
  const invalidations: string[] = []
  const run = compile<(input: AgentSendInput, wc: typeof webContents) => Promise<void>>(runAgentSource, 'runAgent', {
    localAgentWindows: () => [webContents],
    invalidateAgentActivity: (_windows: unknown, id: string) => invalidations.push(id),
    orchestrator: { sendMessage, isActive, checkEntryGuards: () => undefined },
    // 真实 runAgent 入口先做 Pi 执行准入（原始请求值 + 存量历史分类）。
    assertPiExecution, classifyAgentHistory,
    usageRecorder: { begin: () => {}, finish: () => {}, observe: () => {} },
    isIndependentLocalCore: () => false,
    shouldUseLocalCorePi: () => false,
    isLocalCoreSessionActive: () => false,
    // 桌面 runtime 开关默认关：本 fixture 固定走旧分支（新分支由入口路由 parity 覆盖）。
    resolveDesktopRunChain: () => 'orchestrator',
    // isAgentExecutionActive 真实实现读 runOwnership 的会话状态（getAgentSessionRunState）。
    runOwnership: { isParked: () => false, getSessionRunState: () => (isActive() ? 'running' : 'idle') },
    queueAgentMessage: async () => { throw new Error('fixture 未覆盖 parked 排队分支') },
    runtimeCoordinator: { isRunning: () => false },
    createAgentRunOutcomeReporter,
    // 入口发起者推断与未读策略判定都用真实实现；只把「模式设置」与「未读落盘」两个边界注入。
    resolveRunInitiator,
    getAgentUnreadPolicyMode: () => unreadMode,
    shouldClearSessionUnreadOnRunStart,
    shouldMarkSessionUnreadOnCompletion,
    setAgentSessionUnread: (sessionId: string, unread: boolean) => { unreadWrites.push({ sessionId, unread }); return null },
    registerWebContents() {},
    activeStreamEventBacklogs: new Map(),
    completedStreamEventBacklogs: new Map(),
    updateAgentSessionMeta() {},
    getAgentSessionMeta: () => undefined,
    publishAgentSessionProjection() {},
    sessionWebContents: new Map(),
    eventBus: { emit: (_id: string, payload: AgentStreamPayload) => events.push(payload) },
    runtimeContextStore: { clear() {} },
    preserveCompletedBacklog() {},
    // 真实 runAgent 入口先做 Pi 执行准入：显式 Claude 在取得 owner 前就以 AgentExecutionRejectedError 拒绝，
    // 编排器抛出的内核不匹配不会到达；两种具名拒绝都不得广播假终态或清 backlog。
    AgentRunAlreadyActiveError, AgentSessionRuntimeMismatchError, AgentExecutionRejectedError,
    serializeErrorDetail: String,
    AGENT_IPC_CHANNELS: {},
    console: quietConsole,
  })
  return { run: (input: AgentSendInput) => run(input, webContents), events, unreadWrites, invalidations }
}

test('桌面与 headless 的内核不匹配拒绝不广播假终态，也不清除已有 backlog', async () => {
  const outcomes: RunOutcome[] = []
  const h = serviceFixture(async () => { throw new AgentSessionRuntimeMismatchError('pi', 'claude') }, () => true)
  const rejection = await h.run({ sessionId: 'session', channelId: 'channel', userMessage: 'late', agentRuntime: 'claude', modelId: 'pi-fixture-model', onRunOutcome: outcome => outcomes.push(outcome) }).then(() => undefined, (reason: unknown) => reason)
  // runAgent 入口的 Pi 准入先于编排器：显式 Claude 以执行准入拒绝；编排器层的内核不匹配也被具名透传。
  expect(rejection).toBeInstanceOf(AgentExecutionRejectedError)
  const mismatch = await h.run({ sessionId: 'session', channelId: 'channel', userMessage: 'late', agentRuntime: 'pi', modelId: 'pi-fixture-model', onRunOutcome: outcome => outcomes.push(outcome) }).then(() => undefined, (reason: unknown) => reason)
  expect(mismatch).toBeInstanceOf(AgentSessionRuntimeMismatchError)
  expect(h.events).toEqual([])
  expect(outcomes).toEqual([])

  const events: AgentStreamPayload[] = []
  const backlog = new Map([['session', [{ kind: 'sdk_message' }]]])
  const notifications: string[] = []
  const conflict = new AgentSessionRuntimeMismatchError('pi', 'claude')
  const source = `${activeSessionHelpersSource}\n${unreadPolicyHelpersSource}\n${headlessGateSource}\n${serviceSlice('runAgentHeadless', 'export async function runAgentHeadless(', '// headless run 的渲染进程 completion')}`
  const headless = compile<(input: AgentSendInput, callbacks: { onError: () => void; onComplete: () => void; onTitleUpdated: () => void }) => Promise<void>>(source, 'runAgentHeadless', {
    localAgentWindows: () => [],
    agentStreamOwner: () => undefined,
    getSessionWebContents: () => null,
    normalizeHeadlessSendInput,
    resolveRunInitiator,
    // 真实 runAgentHeadless 入口同样先过 Pi 执行准入。
    assertPiExecution, classifyAgentHistory,
    orchestrator: { isActive: () => true, sendMessage: async () => { throw conflict } },
    usageRecorder: { begin: () => {}, finish: () => {}, observe: () => {} },
    isIndependentLocalCore: () => false,
    shouldUseLocalCorePi: () => false,
    isLocalCoreSessionActive: () => false,
    runOwnership: { isParked: () => false, getSessionRunState: () => 'running' },
    runtimeCoordinator: { isRunning: () => false },
    activeStreamEventBacklogs: backlog,
    completedStreamEventBacklogs: new Map(),
    AgentRunAlreadyActiveError, AgentSessionRuntimeMismatchError, AgentExecutionRejectedError,
    eventBus: { emit: (_id: string, payload: AgentStreamPayload) => events.push(payload) },
    runtimeContextStore: { clear: () => notifications.push('clear') },
    sessionWebContents: new Map(), preserveCompletedBacklog: () => notifications.push('preserve'),
    // 宿主事实边界：窗口登记、会话元数据读写、未读落盘、设置模式。
    registerWebContents: () => {},
    getAgentSessionMeta: () => undefined,
    updateAgentSessionMeta: () => undefined,
    publishAgentSessionProjection: () => {},
    getAgentUnreadPolicyMode: () => 'auto' as UnreadPolicyMode,
    setAgentSessionUnread: () => null,
    shouldClearSessionUnreadOnRunStart, shouldMarkSessionUnreadOnCompletion,
    forwardHeadlessAgentCompletion,
    serializeErrorDetail: String,
    // 本用例只覆盖旧路径拒绝语义；若开关被打开会在此显式失败，而不是静默走错分支。
    runAgentRuntimeHeadless: () => { throw new Error('fixture 未覆盖 runtime headless 分支：PROFER_RUNTIME_HEADLESS 必须保持未开启') },
    console: quietConsole,
  })
  const headlessRejection = await headless({ sessionId: 'session', channelId: 'channel', userMessage: 'late', agentRuntime: 'claude', modelId: 'pi-fixture-model' }, {
    onError: () => notifications.push('error'), onComplete: () => notifications.push('complete'), onTitleUpdated() {},
  }).then(() => undefined, (reason: unknown) => reason)
  // 旧链入口现在先过 Pi 执行准入：显式 Claude 在取得 owner 前就以 AgentExecutionRejectedError 拒绝，
  // 编排器抛出的内核不匹配不会到达；两种具名拒绝都不得广播假终态或清 backlog。
  expect(headlessRejection).toBeInstanceOf(AgentExecutionRejectedError)
  const conflictReached = await headless({ sessionId: 'session', channelId: 'channel', userMessage: 'late', agentRuntime: 'pi', modelId: 'pi-fixture-model' }, {
    onError: () => notifications.push('error'), onComplete: () => notifications.push('complete'), onTitleUpdated() {},
  }).then(() => undefined, (reason: unknown) => reason)
  expect(conflictReached).toBe(conflict)
  expect(events).toEqual([])
  expect(notifications).toEqual([])
  expect(backlog.get('session')).toHaveLength(1)
})
interface ShadowTurnHooks {
  /** 返回 undefined = 不需要等待（常见路径），编排器据此保持同步时序。 */
  begin(workspaceId: string | undefined): Promise<void> | undefined
  end(workspaceId: string | undefined, context?: { sessionId?: string; turnId?: string; runtime?: string; evidence?: unknown[] }): void
}

const noShadowHooks: ShadowTurnHooks = { begin: () => undefined, end: () => {} }

function ownerFixture(
  initialSession?: AgentSessionMeta,
  runLedger?: AgentRunLedger,
  shadowHooks: ShadowTurnHooks = noShadowHooks,
  runWorkspace?: AgentWorkspace,
) {
  let session = initialSession
  let bindingFailure = false
  const events: AgentStreamPayload[] = []
  const bindingCalls: string[] = []
  const credentials = deferred<{ ok: false; code: 'token_expired' | 'api_key_decrypt_failed' }>()
  const aborted: string[] = []
  const permissionCleanup: string[] = []
  let routingFailure = false
  const lockRuntime = (id: string, runtime: 'claude' | 'pi') => {
    bindingCalls.push(id)
    if (bindingFailure) throw new Error('binding write failed')
    if (!session || normalizeAgentRuntime(session.agentRuntime) !== runtime) throw new Error('runtime mismatch')
    session = { ...session, agentRuntimeLocked: true, revision: (session.revision ?? 0) + 1 }
    return session
  }
  const Orchestrator = compile<typeof AgentOrchestrator>(orchestratorSource.slice(orchestratorSource.indexOf('export class AgentOrchestrator')), 'AgentOrchestrator', {
    registerCollaborationEventBus() {}, setHeadlessAgentRunner() {}, setAgentStopper() {},
    getRuntimeStatus: () => null,
    normalizeAgentRuntime,
    // 执行准入用共享真实实现：旧链入口同样只允许 Pi，拒绝发生在 claim 之前。
    assertPiExecution, classifyAgentHistory, AgentExecutionRejectedError,
    // 工作区守卫在类外定义（与 agent-service 共用）：本 fixture 的会话/输入都没有 workspaceId，
    // 因此只需注入「无工作区 → undefined」的等价实现；真实守卫行为由 agent-run-workspace-guard.test.ts 覆盖。
    requireAgentRunWorkspace: () => runWorkspace,
    getAgentSessionMeta: () => session,
    getAgentSessionMessages: () => [],
    getAgentSessionSDKMessages: () => [],
    lockAgentSessionRuntime: lockRuntime,
    buildAgentSessionUiProjection,
    isAgentSessionForking: () => false,
    randomUUID, tryAcquireActiveSession, releaseActiveSession, createAgentRunOwnershipRegistry, createAgentRunOwnershipView, createAgentRunRejectionError, AgentRunAlreadyActiveError, AgentSessionRuntimeMismatchError,
    routePluginModel: (_key: string, input: AgentSendInput) => {
      if (routingFailure) throw new Error('routing failed')
      return input
    },
    createCommandExecutionLedger: () => new Map(),
    updateAgentSessionMeta() {}, appendSDKMessages() {},
    getChannelById: () => ({ provider: 'anthropic', enabled: true, agentRuntimes: ['pi', 'claude'] }),
    // 编排器改用可见变体；这个 harness 直接求值源码文本，必须同步提供该导出。
    getVisibleChannelById: () => ({ provider: 'anthropic', enabled: true, agentRuntimes: ['pi', 'claude'] }),
    isChannelEnabledForRuntime,
    // 跨内核拦截用真实实现：本条契约就是「请求在取得 owner 之前被拒绝」，
    // 用等价闭包替换会掩盖真实判据（channel × session runtime）。
    resolveAgentRuntimeChannelConflict,
    isXaiChannelAvailableForRuntime: () => true,
    DEFAULT_MODEL_ID: 'test',
    resolveRuntimeCredentials: () => credentials.promise,
    settlePiHarnessRun() {}, pauseActivePiHarnessRun() {},
    browserController: { cancelSession() {} }, stopDelegationsForParent() {},
    createElectronPermissionPort,
    createAgentQueryPreparationPort, createAgentRunContext, stampRunMessage, appendRunOriginPrompt, createRunTriggerMessage, isPartialSDKMessage,
    resolveCredentialPreflightTypedError,
    permissionService: { clearSessionPending() {} }, exitPlanService: { clearSessionPending() {} },
    normalizeAgentEndReason,
    getAgentStopCompletionOptions,
    beginWorkspaceShadowTurn: shadowHooks.begin,
    endWorkspaceShadowTurn: shadowHooks.end,
    // S2：证据采集规则已抽到 workspace-shadow-write-evidence.ts，编译 sendMessage 时必须注入。
    createShadowEvidenceLedger,
    resolveWriteToolFact,
    createShadowEditSink,
    // 与 agent-orchestrator 的 SHADOW_BEGIN_WAIT_MS 同语义：超时后以空基线继续，不拖住首字。
    withShadowBeginTimeout: (promise: Promise<unknown>, fallback: unknown) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(fallback), 2000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      promise.then(
        (value) => { clearTimeout(timer); resolve(value) },
        () => { clearTimeout(timer); resolve(fallback) },
      )
    }),
    console: quietConsole,
  })
  // 只触发本测试覆盖的 preflight/stop 边界，adapter.query 不会执行。
  const adapter = { abort: (id: string) => { aborted.push(id) }, errorHelpers: {} }
  const ports = {
    runLedger,
    sessions: {
      getMeta: () => session,
      appendMessages(): undefined {},
      updateMeta(): undefined {},
      lockRuntime,
      getMessages: () => [],
      getAgentMessages: () => [],
    },
    credentials: { resolve: () => credentials.promise },
    permissions: {
      ...createElectronPermissionPort(),
      clearSessionPending: (sessionId: string) => permissionCleanup.push(`pending:${sessionId}`),
      clearSessionWhitelist: (sessionId: string) => permissionCleanup.push(`whitelist:${sessionId}`),
    },
  }
  const instance = new Orchestrator(
    adapter as unknown as ConstructorParameters<typeof AgentOrchestrator>[0],
    { emit: (_id: string, payload: AgentStreamPayload) => events.push(payload) } as unknown as ConstructorParameters<typeof AgentOrchestrator>[1],
    ports,
  )
  const callbacks: SessionCallbacks = { onError() {}, onComplete() {}, onTitleUpdated() {} }
  // 旧编排器 sendMessage 已改为在 claim 前做 Pi 执行准入（含显式模型绑定）：
  // 本 fixture 的会话台账/凭证桩只覆盖准入后的生命周期，默认提供显式 Pi 模型。
  const input: AgentSendInput = { sessionId: 'session', channelId: 'channel', modelId: 'pi-fixture-model', userMessage: '', triggeredBy: 'goal', goalRunId: 'goal-run-1' }
  return { instance, input, credentials, callbacks, aborted, events, bindingCalls, permissionCleanup, getSession: () => session, failBinding: () => { bindingFailure = true }, failRouting: () => { routingFailure = true } }
}

describe('旧编排器持久 Run 生命周期', () => {
  test('pi claim 后同步 queued，preflight 失败仅 finish 一次且无 startedAt', async () => {
    const runtime = 'pi' as const
    const port = createInMemoryRunLedgerPort()
    const ledger = new AgentRunLedger(port)
    let finishes = 0
    const finish = ledger.finish.bind(ledger)
    ledger.finish = (id, outcome) => { finishes++; return finish(id, outcome) }
    const f = ownerFixture(undefined, ledger)
    const run = f.instance.sendMessage({ ...f.input, agentRuntime: runtime, uuid: 'user-message' }, f.callbacks)
    expect(ledger.list()).toHaveLength(1)
    expect(ledger.list()[0]).toMatchObject({ status: 'queued', triggerId: 'message:session:user-message', executorRef: 'session', sessionRef: 'session', runtime })
    expect(ledger.list()[0]!.id).not.toBe((f.instance as unknown as { activeSessions: { get(id: string): string } }).activeSessions.get('session'))
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    expect(ledger.list()[0]!.status).toBe('failed')
    expect(ledger.list()[0]!.startedAt).toBeUndefined()
    expect(port.load().events.map(event => event.type)).toEqual(['queued', 'failed'])
    expect(finishes).toBe(1)
    expect(f.instance.isActive('session')).toBe(false)
  })

  test('准备中停止后发生 preflight 错误仍只记 stopped', async () => {
    const port = createInMemoryRunLedgerPort()
    const ledger = new AgentRunLedger(port)
    const f = ownerFixture(undefined, ledger)
    const run = f.instance.sendMessage({ ...f.input, agentRuntime: 'pi' }, f.callbacks)
    f.instance.stop('session')
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    expect(ledger.list()[0]!.status).toBe('stopped')
    expect(ledger.list()[0]!.startedAt).toBeUndefined()
    expect(port.load().events.map(event => event.type)).toEqual(['queued', 'stopped'])
  })

  test('begin/finish 保存失败均可见且 owner 释放，finish 不重试', async () => {
    for (const failAt of [1, 2]) {
      const port = createInMemoryRunLedgerPort()
      let saves = 0
      const ledger = new AgentRunLedger({ load: port.load, save: snapshot => {
        if (++saves === failAt) throw new Error('ledger save failed')
        port.save(snapshot)
      } })
      const f = ownerFixture(undefined, ledger)
      f.credentials.resolve({ ok: false, code: 'token_expired' })
      await expect(f.instance.sendMessage({ ...f.input, agentRuntime: 'pi' }, f.callbacks)).rejects.toThrow('ledger save failed')
      expect(f.instance.isActive('session')).toBe(false)
      expect(saves).toBe(failAt)
      if (failAt === 2) expect(ledger.list()[0]!.status).toBe('queued')
    }
  })

  test('run owned 回调抛错也收束 failed 并释放 owner', async () => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture(undefined, ledger)
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: 'pi' }, { ...f.callbacks, onRunOwned: () => { throw new Error('owned observer failed') } })).rejects.toThrow('owned observer failed')
    expect(ledger.list()[0]!.status).toBe('failed')
    expect(f.instance.isActive('session')).toBe(false)
  })
})

test('run finally 清 turn pending，不清除会话白名单', async () => {
  const h = ownerFixture({ id: 'session', title: 'fixture', createdAt: 1, updatedAt: 1, agentRuntime: 'pi', agentRuntimeLocked: true })
  h.credentials.resolve({ ok: false, code: 'token_expired' })
  await h.instance.sendMessage({ ...h.input, agentRuntime: 'pi' }, h.callbacks)
  expect(h.permissionCleanup).toEqual(['pending:session'])
})

for (const runtime of ['pi'] as const) {
  describe(`${runtime} Goal bridge`, () => {
    test('正常上下文传递 input，完整 runtime 消息回调不依赖 isolatedRuntimeSession', async () => {
      const messages = [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'work' }] } },
        { type: 'result', subtype: 'success', usage: { input_tokens: 4, output_tokens: 3 } },
      ] as unknown as SDKMessage[]
      const received: SDKMessage[] = []
      const outcomes: RunOutcome[] = []
      const { run } = serviceFixture(async (input, callbacks) => {
        callbacks.onRunOwned?.()
        expect(input.agentRuntime).toBe(runtime)
        expect(input.goalRunId).toBe('turn')
        expect(input.isolatedRuntimeSession).toBeUndefined()
        expect(input.suppressUserMessagePersistence).toBe(true)
        for (const message of messages) input.onRuntimeMessage?.(message)
        callbacks.onComplete([], { resultSubtype: 'success' })
      })
      await run({ sessionId: 'session', channelId: 'channel', userMessage: '', internalPrompt: 'continue', agentRuntime: runtime, goalRunId: 'turn', suppressUserMessagePersistence: true, onRuntimeMessage: msg => received.push(msg), onRunOutcome: outcome => outcomes.push(outcome) })
      expect(received).toEqual(messages)
      expect(outcomes).toEqual([{ status: 'completed' }])
    })

    test('错误被服务吸收后仍回传 failed，停止覆盖错误，busy 不发假终态', async () => {
      for (const mode of ['error-success', 'subtype', 'throw', 'stop', 'busy'] as const) {
        const outcomes: RunOutcome[] = []
        const { run, events } = serviceFixture(async (_input, callbacks) => {
          if (mode === 'busy') throw new AgentRunAlreadyActiveError(false)
          callbacks.onRunOwned?.()
          if (mode === 'throw') throw new Error('provider failed')
          if (mode === 'error-success' || mode === 'stop') callbacks.onError('provider failed')
          callbacks.onComplete([], { resultSubtype: mode === 'subtype' ? 'error_during_execution' : 'success', stoppedByUser: mode === 'stop' })
        }, () => mode === 'busy')
        const promise = run({ sessionId: 'session', channelId: 'channel', userMessage: '', agentRuntime: runtime, onRunOutcome: outcome => outcomes.push(outcome) })
        if (mode === 'busy') {
          await expect(promise).rejects.toBeInstanceOf(AgentRunAlreadyActiveError)
          expect(outcomes).toEqual([])
          expect(events).toEqual([])
        } else {
          expect(await promise).toBeUndefined()
          expect(outcomes).toHaveLength(1)
          expect(outcomes[0]?.status).toBe(mode === 'stop' ? 'stopped' : 'failed')
        }
      }
    })

    test('获得锁才登记 Goal owner；普通 busy 和错误 runId 不能停止 owner', async () => {
      const f = ownerFixture()
      const owner = f.instance.sendMessage({ ...f.input, agentRuntime: runtime }, f.callbacks)
      expect(f.instance.isGoalRunActive('session', 'goal-run-1')).toBe(true)
      await expect(f.instance.sendMessage({ ...f.input, goalRunId: 'goal-run-2' }, f.callbacks)).rejects.toBeInstanceOf(AgentRunAlreadyActiveError)
      expect(f.instance.isGoalRunActive('session', 'goal-run-2')).toBe(false)
      await f.instance.stopGoalRunAndWait('session', 'goal-run-2')
      expect(f.aborted).toEqual([])
      expect(f.instance.isActive('session')).toBe(true)
      const stopped = f.instance.stopGoalRunAndWait('session', 'goal-run-1')
      expect(f.aborted).toEqual(['session'])
      let completed = false
      void stopped.then(() => { completed = true })
      await Promise.resolve()
      expect(completed).toBe(false)
      f.credentials.resolve({ ok: false, code: 'token_expired' })
      await owner
      await stopped
      expect(f.instance.isGoalRunActive('session')).toBe(false)
      expect(f.instance.isActive('session')).toBe(false)
    })

    test('preflight/setup await 中停止后，即使出错 complete 也必须标 stopped', async () => {
      const f = ownerFixture()
      const completions: Array<Parameters<SessionCallbacks['onComplete']>[1]> = []
      const owner = f.instance.sendMessage({ ...f.input, agentRuntime: runtime }, { ...f.callbacks, onComplete: (_messages, opts) => completions.push(opts) })
      const stopping = f.instance.stopGoalRunAndWait('session', 'goal-run-1')
      f.credentials.resolve({ ok: false, code: 'token_expired' })
      await owner
      await stopping
      expect(completions).toHaveLength(1)
      expect(completions[0]?.stoppedByUser).toBe(true)
      expect(completions[0]?.endReason).toBe('stopped_by_user')
    })
  })
}

describe('会话内核绑定与 owner 顺序', () => {
  const meta = (runtime: 'claude' | 'pi'): AgentSessionMeta => ({ id: 'session', title: 'empty', agentRuntime: runtime, agentRuntimeLocked: false, createdAt: 1, updatedAt: 1 })
  test.each(['pi'] as const)('%s 首次请求在凭证 await 前固定，失败和停止不解锁', async (runtime) => {
    const f = ownerFixture(meta(runtime))
    const run = f.instance.sendMessage({ ...f.input, agentRuntime: runtime }, f.callbacks)
    expect(f.instance.isActive('session')).toBe(true)
    expect(f.getSession()?.agentRuntimeLocked).toBe(true)
    expect(f.events[0]).toMatchObject({ kind: 'session_projection', operation: 'upsert', session: { agentRuntime: runtime, agentRuntimeLocked: true } })
    const stop = f.instance.stopGoalRunAndWait('session', 'goal-run-1')
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    await stop
    expect(f.getSession()?.agentRuntimeLocked).toBe(true)
    expect(f.instance.isActive('session')).toBe(false)
  })
  test.each(['pi'] as const)('%s headless 请求不能覆盖会话内核，也不能释放已有 owner', async (runtime) => {
    const f = ownerFixture(meta(runtime))
    const other = runtime === 'pi' ? 'claude' : 'pi'
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: other }, f.callbacks)).rejects.toBeInstanceOf(AgentExecutionRejectedError)
    expect(f.bindingCalls).toEqual([])
    expect(f.events).toEqual([])
    expect(f.instance.isActive('session')).toBe(false)
    const owner = f.instance.sendMessage({ ...f.input, agentRuntime: runtime }, f.callbacks)
    // 旧链入口的 Pi 准入先于 owner 检查：显式 Claude（含“另一内核”请求）先以执行准入拒绝；
    // 请求与已绑定 Pi 一致而 owner 被占用时，仍由共享登记表拒绝为并发。
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: other }, f.callbacks)).rejects.toBeInstanceOf(AgentExecutionRejectedError)
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: runtime }, f.callbacks)).rejects.toBeInstanceOf(AgentRunAlreadyActiveError)
    expect(f.instance.isActive('session')).toBe(true)
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await owner
    expect(f.bindingCalls).toEqual(['session'])
  })
  test('绑定写盘失败时不执行 adapter 并释放 active/Goal owner', async () => {
    const f = ownerFixture(meta('pi'))
    f.failBinding()
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: 'pi' }, f.callbacks)).rejects.toThrow('binding write failed')
    expect(f.instance.isActive('session')).toBe(false)
    expect(f.instance.isGoalRunActive('session')).toBe(false)
    expect(f.getSession()?.agentRuntimeLocked).toBe(false)
    expect(f.events.some((event) => event.kind === 'session_projection')).toBe(false)
  })
})

describe('旧链执行准入（仅 Pi）', () => {
  const meta = (runtime: 'claude' | 'pi'): AgentSessionMeta => ({ id: 'session', title: 'empty', channelId: 'channel', agentRuntime: runtime, agentRuntimeLocked: false, createdAt: 1, updatedAt: 1 })
  const admissionInput = (extra: Partial<AgentSendInput> = {}): AgentSendInput => ({ sessionId: 'session', channelId: 'channel', userMessage: 'hi', modelId: 'pi-model', ...extra })
  // 旧链 sendMessage 的 Pi 准入语义（与 runtime coordinator 对齐）：
  // 请求缺省按「新建 Pi 请求」处理（等于 Pi），存量缺省才是只读历史（不准入）。
  // 缺失模型（无输入模型且无历史模型）由编排器在 claim 前另以 AgentExecutionRejectedError 拒绝。
  test.each([
    { requested: 'claude', bound: undefined },
    { requested: 'claude', bound: 'pi' as const },
    { requested: undefined, bound: 'claude' as const },
    { requested: undefined, bound: 'legacy' as unknown as 'claude' },
  ])('Given 请求 $requested / 存量 $bound When 旧链 sendMessage Then 取得 owner 前抛 AgentExecutionRejectedError，不落盘不发终态', async ({ requested, bound }) => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const session = bound === undefined ? undefined : { ...meta('pi'), channelId: 'channel', agentRuntime: bound }
    const f = ownerFixture(session, ledger)
    const completions: Array<Parameters<SessionCallbacks['onComplete']>[1]> = []
    const errors: string[] = []
    const callbacks: SessionCallbacks = { onError: (message) => { errors.push(message) }, onComplete: (_messages, opts) => { completions.push(opts) }, onTitleUpdated() {} }
    const input = admissionInput(requested === undefined ? {} : { agentRuntime: requested as AgentSendInput['agentRuntime'] })
    const rejection = await f.instance.sendMessage(input, callbacks).then(() => undefined, (reason: unknown) => reason)
    expect(rejection).toBeInstanceOf(AgentExecutionRejectedError)
    expect((rejection as AgentExecutionRejectedError).code).toBe('AGENT_EXECUTION_REJECTED')
    expect(f.instance.isActive('session')).toBe(false)
    expect(f.instance.isGoalRunActive('session', 'goal-run-1')).toBe(false)
    expect({ runs: ledger.list().length, events: f.events.length, completions: completions.length, errors }).toEqual({ runs: 0, events: 0, completions: 0, errors: [] })
  })
  test('Given 显式 Pi 且存量 Pi/无存量 When 旧链 sendMessage Then 进入既有 preflight（凭证失败仅 finish 一次）', async () => {
    for (const session of [undefined, meta('pi')]) {
      const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
      const f = ownerFixture(session, ledger)
      const run = f.instance.sendMessage(admissionInput({ agentRuntime: 'pi' }), f.callbacks)
      expect(ledger.list()).toHaveLength(1)
      f.credentials.resolve({ ok: false, code: 'token_expired' })
      await run
      expect(ledger.list()[0]!.status).toBe('failed')
    }
  })
  test('Given 显式 Pi 但未提供模型且无历史模型 When 旧链 sendMessage Then 取得 owner 前抛 AgentExecutionRejectedError', async () => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture(undefined, ledger)
    const rejection = await f.instance.sendMessage({ sessionId: 'session', channelId: 'channel', userMessage: 'hi', agentRuntime: 'pi' }, f.callbacks).then(() => undefined, (reason: unknown) => reason)
    expect(rejection).toBeInstanceOf(AgentExecutionRejectedError)
    expect(f.instance.isActive('session')).toBe(false)
    expect(ledger.list()).toHaveLength(0)
  })
  test('Given 显式 Pi 未带模型但历史会话已绑定模型 When 旧链 sendMessage Then 沿用历史模型进入 preflight', async () => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture({ ...meta('pi'), channelId: 'channel', modelId: 'pi-history-model' }, ledger)
    const run = f.instance.sendMessage({ sessionId: 'session', channelId: 'channel', userMessage: 'hi', agentRuntime: 'pi' }, f.callbacks)
    expect(ledger.list()).toHaveLength(1)
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    expect(ledger.list()[0]!.status).toBe('failed')
  })
  test('Given 请求省略引擎且省略模型但存量 Pi 已绑定模型 When 旧链 sendMessage Then 沿用存量模型进入 preflight', async () => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture({ ...meta('pi'), modelId: 'pi-history-model' }, ledger)
    const run = f.instance.sendMessage({ sessionId: 'session', channelId: 'channel', userMessage: 'hi' }, f.callbacks)
    expect(ledger.list()).toHaveLength(1)
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    expect(ledger.list()[0]!.status).toBe('failed')
  })
  test('Given 请求省略引擎且存量 Pi 的模型绑定在另一渠道 While 请求切了渠道 Then 取得 owner 前以执行准入拒绝', async () => {
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture({ ...meta('pi'), channelId: 'channel-a', modelId: 'pi-history-model' }, ledger)
    const rejection = await f.instance.sendMessage({ sessionId: 'session', channelId: 'channel-b', userMessage: 'hi' }, f.callbacks).then(() => undefined, (reason: unknown) => reason)
    expect(rejection).toBeInstanceOf(AgentExecutionRejectedError)
    expect(f.instance.isActive('session')).toBe(false)
    expect(ledger.list()).toHaveLength(0)
  })
})

test('Claude/Pi 共用 query bridge，消息回调不依赖 isolatedRuntimeSession', () => {
  const resumeOptions = orchestratorSource.slice(orchestratorSource.indexOf('resumeSessionId: existingSdkSessionId,'), orchestratorSource.indexOf('// 回退后 resume', orchestratorSource.indexOf('resumeSessionId: existingSdkSessionId,')))
  expect(resumeOptions).toContain('input.onRuntimeMessage?.(this.stampMessage(sessionId, message, undefined, runFacts))')
  expect(resumeOptions).toContain(': input.onRuntimeMessage,')
  expect(resumeOptions.indexOf('onRuntimeMessage:')).toBeLessThan(resumeOptions.indexOf('...(input.isolatedRuntimeSession'))
})

test('Goal 真实 onRunStarted 才建立前端运行态', async () => {
  const startedAt = 123456
  const h = serviceFixture(async (_input, callbacks) => {
    callbacks.onRunOwned?.()
    await callbacks.onRunStarted?.({ startedAt })
    callbacks.onComplete([], { resultSubtype: 'success', startedAt })
  })
  await h.run({ sessionId: 'session', channelId: 'channel', userMessage: '', triggeredBy: 'goal', goalRunId: 'run' })
  expect(h.invalidations).toEqual(['session'])
  const events = h.events.filter((payload) => payload.kind === 'profer_event' && payload.event.type === 'external_run_started')
  expect(events).toEqual([{ kind: 'profer_event', event: { type: 'external_run_started', source: 'goal', sessionId: 'session', startedAt, title: undefined, workspaceId: undefined, modelId: undefined, session: undefined } }])
})

// Goal 路径的未读口径：关闭态保真（入口即清、终态不写），开启态按发起者收敛（Goal 不清、完成才写）。
// 这两条锁住 618ead56 新引入的 initiator/未读接线在 Goal 运行上的可观测行为。
test('关闭态（auto）Goal 请求入口即清未读，终态不写未读', async () => {
  const h = serviceFixture(async (_input, callbacks) => {
    callbacks.onRunOwned?.()
    await callbacks.onRunStarted?.({ startedAt: 1 })
    callbacks.onComplete([], { resultSubtype: 'success' })
  })
  await h.run({ sessionId: 'session', channelId: 'channel', userMessage: '', triggeredBy: 'goal', goalRunId: 'run' })
  expect(h.unreadWrites).toEqual([{ sessionId: 'session', unread: false }])
})

test('开启态（manual）Goal 运行不清既有未读，完整一轮结束才写未读', async () => {
  const h = serviceFixture(async (_input, callbacks) => {
    callbacks.onRunOwned?.()
    await callbacks.onRunStarted?.({ startedAt: 1 })
    callbacks.onComplete([], { resultSubtype: 'success' })
  }, () => false, 'manual')
  await h.run({ sessionId: 'session', channelId: 'channel', userMessage: '', triggeredBy: 'goal', goalRunId: 'run' })
  expect(h.unreadWrites).toEqual([{ sessionId: 'session', unread: true }])
})

test('普通 run 不成为 Goal owner，Goal busy 拒绝不影响普通运行', async () => {
  const f = ownerFixture()
  const ordinary = f.instance.sendMessage({ ...f.input, goalRunId: undefined, triggeredBy: undefined }, f.callbacks)
  expect(f.instance.isGoalRunActive('session')).toBe(false)
  await expect(f.instance.sendMessage(f.input, f.callbacks)).rejects.toBeInstanceOf(AgentRunAlreadyActiveError)
  await f.instance.stopGoalRunAndWait('session', 'goal-run-1')
  expect(f.aborted).toEqual([])
  f.credentials.resolve({ ok: false, code: 'token_expired' })
  await ordinary
})

test('model routing 抛错也进入 owner finally，不能泄漏 active/Goal 锁', async () => {
  const f = ownerFixture()
  f.failRouting()
  await expect(f.instance.sendMessage(f.input, f.callbacks)).rejects.toThrow('routing failed')
  expect(f.instance.isActive('session')).toBe(false)
  expect(f.instance.isGoalRunActive('session')).toBe(false)
})

describe('Shadow Git turn 边界（Phase 1）', () => {
  const workspace = { id: 'ws-shadow', name: 'w', slug: 'w', createdAt: 1, updatedAt: 1 } as AgentWorkspace

  test('begin 在持久 Run 登记之前同步调用，end 在失败终态后调用一次', async () => {
    const calls: string[] = []
    const contexts: Array<Record<string, unknown>> = []
    const hooks: ShadowTurnHooks = {
      begin: (id) => { calls.push(`begin:${id}`); return undefined },
      end: (id, context) => { calls.push(`end:${id}`); if (context) contexts.push(context) },
    }
    const f = ownerFixture(undefined, undefined, hooks, workspace)
    const run = f.instance.sendMessage({ ...f.input, agentRuntime: 'pi', uuid: 'user-msg-1' }, f.callbacks)
    // 不引入微任务：调用后立刻可见，说明常见路径没有把 turn 启动推迟到下一个 tick。
    expect(calls).toEqual(['begin:ws-shadow'])
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
    expect(calls).toEqual(['begin:ws-shadow', 'end:ws-shadow'])
    // 归属键必须随 turn 传给采集层：会话 id + 用户消息 uuid + runtime 缺一不可，
    // 否则记录无法和 JSONL 消息对齐，回退时就找不到边界。
    expect(contexts[0]).toMatchObject({ sessionId: 'session', turnId: 'user-msg-1', runtime: 'pi' })
    expect(Array.isArray(contexts[0]?.evidence)).toBe(true)
  })

  test('入口拒绝（内核不匹配）不触发任何采集', async () => {
    const calls: string[] = []
    const hooks: ShadowTurnHooks = {
      begin: (id) => { calls.push(`begin:${id}`); return undefined },
      end: (id) => { calls.push(`end:${id}`) },
    }
    const f = ownerFixture({ id: 'session', title: 't', agentRuntime: 'pi', agentRuntimeLocked: false, createdAt: 1, updatedAt: 1 }, undefined, hooks, workspace)
    await expect(f.instance.sendMessage({ ...f.input, agentRuntime: 'claude' }, f.callbacks)).rejects.toBeInstanceOf(AgentExecutionRejectedError)
    expect(calls).toEqual([])
  })

  test('begin 需要等待（首个基线/上一轮未落盘）时，Run 登记被推迟到采集完成之后', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
    const f = ownerFixture(undefined, ledger, { begin: () => gate, end: () => {} }, workspace)
    const run = f.instance.sendMessage({ ...f.input, agentRuntime: 'pi' }, f.callbacks)
    expect(ledger.list()).toHaveLength(0)
    release()
    await Promise.resolve()
    await Promise.resolve()
    expect(ledger.list()).toHaveLength(1)
    f.credentials.resolve({ ok: false, code: 'token_expired' })
    await run
  })
})

describe('写入证据解析（Phase 2）', () => {
  // 直接断言真实实现（S2 起在 workspace-shadow-write-evidence.ts）：写入工具表一旦改名/改字段，这里立刻红。
  const helpers = { resolveWriteToolFact, sameEvidencePath }

  test('Pi 渠道用 Write 工具执行写入时也能取到路径（真实一轮踩到的回归）', () => {
    expect(helpers.resolveWriteToolFact('Write', { path: '/w/a.md' })).toEqual({ path: '/w/a.md', source: 'write' })
    expect(helpers.resolveWriteToolFact('write', { file_path: '/w/b.md' })).toEqual({ path: '/w/b.md', source: 'write' })
    expect(helpers.resolveWriteToolFact('Edit', { file_path: '/w/c.md' })).toEqual({ path: '/w/c.md', source: 'edit' })
    expect(helpers.resolveWriteToolFact('NotebookEdit', { notebook_path: '/w/d.ipynb' })).toEqual({
      path: '/w/d.ipynb',
      source: 'edit',
    })
  })

  test('Bash 不进证据表：从命令行文本猜路径会把非受控改动伪装成受控写入', () => {
    expect(helpers.resolveWriteToolFact('Bash', { command: 'echo hi > a.md' })).toBeUndefined()
    expect(helpers.resolveWriteToolFact('Read', { file_path: '/w/a.md' })).toBeUndefined()
  })

  test('路径归一：相对写法与绝对写法视为同一文件，兄弟文件不能误判', () => {
    expect(helpers.sameEvidencePath('note.md', '/w/note.md')).toBe(true)
    expect(helpers.sameEvidencePath('/w/note.md', 'note.md')).toBe(true)
    expect(helpers.sameEvidencePath('/w/a.ts', '/w/ab.ts')).toBe(false)
  })
})
