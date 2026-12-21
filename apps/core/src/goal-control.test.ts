import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createGoalState } from '@profer/agent-runtime/goal-loop'
import { saveGoalStates } from '@profer/agent-runtime/goal-store'
import { ModelRuntime, createScriptedTransport, type ScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'
import { PiAgentAdapter } from '@profer/agent-provider-pi'
import { createCoreAgentRuntime } from './runtime'

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 3500
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

test('Core Goal暂停释放原owner，恢复后新Run完成；停止不继续调度', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-control-'))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  let transport = createScriptedTransport([{ pending: true }])
  const stream: ScriptedTransport['streamSimple'] = (model, context, options) => transport.streamSimple(model, context, options)
  prototype.stream = stream; prototype.streamSimple = stream
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] })
  try {
    const create = (title: string) => runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title, runtime: 'pi', permissionMode: 'bypassPermissions', channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
    const first = create('pause fixture')
    const goal = await runtime.goals.start(first.id, 'pause/resume fixture', { maxConsecutiveFailures: 2, maxIterations: 5 })
    await waitFor(() => transport.calls.length === 1)
    const oldRun = runtime.goals.get(goal.id).activeRunId
    expect((await runtime.goals.pause(goal.id)).status).toBe('paused')
    await runtime.coordinator.stopAndWait(first.id)
    expect(runtime.coordinator.isRunning(first.id)).toBe(false)
    transport.releasePending()
    transport = createScriptedTransport([{ toolCall: { id: 'goal-complete', name: 'update_goal', arguments: { status: 'complete', summary: 'resumed fixture', evidence: ['resumed run observation'] } } }, { textChunks: ['DONE'] }])
    await runtime.goals.resume(goal.id)
    await waitFor(() => runtime.goals.get(goal.id).status === 'completed')
    expect(runtime.goals.get(goal.id).history?.some(item => item.status === 'complete')).toBe(true)
    expect(runtime.goals.get(goal.id).lifecycle?.some(item => item.runId === oldRun)).toBe(true)
    transport = createScriptedTransport([{ pending: true }])
    const second = create('stop fixture')
    const stopping = await runtime.goals.start(second.id, 'stop fixture', { maxConsecutiveFailures: 2 })
    await waitFor(() => transport.calls.length === 1)
    expect((await runtime.goals.stop(stopping.id)).status).toBe('stopped')
    await runtime.coordinator.stopAndWait(second.id)
    expect(runtime.coordinator.isRunning(second.id)).toBe(false)
    expect(transport.calls).toHaveLength(1)
  } finally {
    runtime.dispose(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
}, 12000)

test('Goal停止逻辑终态不提前释放未drain的provider，资源退出后可确定等待owner释放', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-drain-'))
  const originalQuery = PiAgentAdapter.prototype.query
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ pending: true }])
  let release!: () => void
  let entered!: () => void
  const drain = new Promise<void>(resolve => { release = resolve })
  const draining = new Promise<void>(resolve => { entered = resolve })
  PiAgentAdapter.prototype.query = async function* (...args: Parameters<typeof originalQuery>) {
    try { yield* originalQuery.apply(this, args) }
    finally { entered(); await drain }
  }
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] })
  try {
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'drain fixture', runtime: 'pi', permissionMode: 'bypassPermissions', channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
    const goal = await runtime.goals.start(session.id, 'drain fixture')
    await waitFor(() => transport.calls.length === 1)
    const stopped = runtime.goals.stop(goal.id)
    await draining
    expect((await stopped).status).toBe('stopped')
    // 逻辑停止先交付，但未退出的provider仍持有执行权，不能提前放锁。
    expect(runtime.coordinator.isRunning(session.id)).toBe(true)
    const released = runtime.coordinator.stopAndWait(session.id)
    release()
    await released
    expect(runtime.coordinator.isRunning(session.id)).toBe(false)
    expect(transport.calls).toHaveLength(1)
  } finally {
    release(); transport.releasePending()
    await runtime.shutdown()
    PiAgentAdapter.prototype.query = originalQuery
    prototype.stream = original.stream; prototype.streamSimple = original.streamSimple
    await rm(root, { recursive: true, force: true })
  }
}, 12000)

test('Core关闭等待Goal原Run释放，磁盘保留可恢复暂停状态', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-shutdown-'))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ pending: true }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] }
  const runtime = createCoreAgentRuntime(config)
  try {
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'shutdown fixture', runtime: 'pi', permissionMode: 'bypassPermissions', channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
    const goal = await runtime.goals.start(session.id, 'shutdown fixture')
    await waitFor(() => transport.calls.length === 1)
    await runtime.shutdown()
    expect(runtime.coordinator.isRunning(session.id)).toBe(false)
    const restarted = createCoreAgentRuntime(config)
    try { expect(restarted.goals.get(goal.id)).toMatchObject({ status: 'paused', reasonCode: 'app_restart', activeRunId: undefined }) }
    finally { restarted.dispose() }
  } finally {
    runtime.dispose(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
}, 10000)

test('Core Goal重启恢复暂停旧active/stopping，不盲目重放原工具', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-restart-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'restart fixture', runtime: 'pi' })
  runtime.dispose()
  const state = { ...createGoalState(session.id, 'restart fixture'), activeRunId: crypto.randomUUID(), iteration: 1 }
  saveGoalStates(join(root, 'core-goals.json'), [state])
  const restarted = createCoreAgentRuntime(config)
  try {
    expect(restarted.goals.get(state.id)).toMatchObject({ status: 'paused', reasonCode: 'app_restart', activeRunId: undefined })
    expect(restarted.coordinator.isRunning(session.id)).toBe(false)
    expect(restarted.sessions.readMessages(session.id)).toEqual([])
    expect(restarted.goals.get(state.id).lifecycle?.at(-1)?.runId).toBe(state.activeRunId)
  } finally { restarted.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('旧引擎/未知来源历史的 Goal 创建与恢复执行被前置拒绝，不写 goal、不起轮，pause/stop 仍收尾', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-legacy-'))
  const { importClaudeHistory, capturePiQueries } = await import('./pi-query-fixture')
  const channels = [{ id: 'fixture-channel', name: 'Fixture', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'https://api.anthropic.com', models: [{ id: 'claude-sonnet-4-5', name: 'Claude', enabled: true }] }]
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, channels }
  const runtime = createCoreAgentRuntime(config)
  const capture = capturePiQueries()
  try {
    const workspace = runtime.workspaces.createManaged('legacy goal')
    runtime.sessions.create({ workspaceId: workspace.id, title: 'Pi 对照' })
    runtime.sessions.flushSync()
    const legacy = await importClaudeHistory(runtime, workspace.id, { title: '旧历史', messages: [
      { type: 'user', uuid: 'goal-legacy-u1', session_id: 'legacy-goal', parent_tool_use_id: null, message: { role: 'user', content: '旧消息' } } as never,
    ] })
    const legacyMetaBefore = runtime.sessions.getMeta(legacy.id)!
    // 显式 claude 历史：start 直接拒绝，无 goal 落盘、无 Pi 调用、meta 原样。
    await expect(runtime.goals.start(legacy.id, 'legacy goal')).rejects.toThrow('仅可查看或导出')
    expect(runtime.goals.list(legacy.id)).toEqual([])
    expect(runtime.sessions.getMeta(legacy.id)).toMatchObject({ agentRuntime: 'claude', revision: legacyMetaBefore.revision })
    // 缺 agentRuntime 的存量会话同样拒绝且不落 goal。
    const unknown = runtime.sessions.create({ workspaceId: workspace.id, title: '未知来源', runtime: 'pi' })
    runtime.sessions.updateMeta(unknown.id, { agentRuntime: undefined })
    await expect(runtime.goals.start(unknown.id, 'unknown goal')).rejects.toThrow('仅可查看或导出')
    expect(runtime.goals.list(unknown.id)).toEqual([])
    expect(capture.calls).toHaveLength(0)

    // 存量旧来源会话上已有 Goal 记录：启动恢复后不自动续跑；update/resume/nudge 均被拒，pause/stop 仍可收尾。
    const stale = { ...createGoalState(legacy.id, '存量旧 Goal'), status: 'paused' as const, activeRunId: undefined }
    saveGoalStates(join(root, 'core-goals.json'), [stale])
    const restarted = createCoreAgentRuntime(config)
    try {
      expect(restarted.goals.get(stale.id)).toMatchObject({ status: 'paused', activeRunId: undefined })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(restarted.coordinator.isRunning(legacy.id)).toBe(false)
      expect(capture.calls).toHaveLength(0)
      // resume 在构造 Promise 前同步抛出（不需要 await 也能捕获）；update 为同步抛错。
      expect(() => restarted.goals.resume(stale.id)).toThrow('仅可查看或导出')
      expect(() => restarted.goals.update(stale.id, { goal: '篡改' })).toThrow('仅可查看或导出')
      expect(restarted.goals.get(stale.id).goal).toBe(stale.goal)
      restarted.goals.nudge(legacy.id)
      expect(restarted.goals.get(stale.id).status).toBe('paused')
      expect((await restarted.goals.pause(stale.id)).status).toBe('paused')
      expect((await restarted.goals.stop(stale.id)).status).toBe('stopped')
    } finally { restarted.dispose() }
  } finally {
    capture.restore()
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('旧来源会话启动恢复时存量 active Goal 转暂停待辨认，且不被用户回来消息自动续跑', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-goal-legacy-restore-'))
  const { importClaudeHistory, capturePiQueries } = await import('./pi-query-fixture')
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  const capture = capturePiQueries()
  try {
    const workspace = runtime.workspaces.createManaged('legacy restore')
    runtime.sessions.create({ workspaceId: workspace.id, title: 'Pi 对照' })
    runtime.sessions.flushSync()
    const legacy = await importClaudeHistory(runtime, workspace.id, { title: '旧历史', messages: [] })
    const active = { ...createGoalState(legacy.id, '旧 active Goal'), status: 'active' as const, activeRunId: crypto.randomUUID() }
    saveGoalStates(join(root, 'core-goals.json'), [active])
    const restarted = createCoreAgentRuntime(config)
    try {
      const state = restarted.goals.get(active.id)
      expect(state).toMatchObject({ status: 'paused', activeRunId: undefined, reasonDetail: 'legacy_history_readonly' })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(restarted.coordinator.isRunning(legacy.id)).toBe(false)
      expect(capture.calls).toHaveLength(0)
      // 用户回来消息也不得触发旧来源 Goal 自动续跑。
      await restarted.goals.onRunFinished(legacy.id, 'user')
      expect(restarted.goals.get(active.id).status).toBe('paused')
      expect(capture.calls).toHaveLength(0)
    } finally { restarted.dispose() }
  } finally {
    capture.restore()
    runtime.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('标题触发推理的入口拒绝旧来源历史：regenerate 不调模型、不改标题；手动改标题仍保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-title-legacy-'))
  const { importClaudeHistory } = await import('./pi-query-fixture')
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, channels: [{ id: 'fixture-channel', name: 'Fixture', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'https://chat.invalid', models: [{ id: 'm', name: 'm', enabled: true }] }] }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('legacy title')
    runtime.sessions.create({ workspaceId: workspace.id, title: 'Pi 对照' })
    runtime.sessions.flushSync()
    const legacy = await importClaudeHistory(runtime, workspace.id, { title: '旧标题', messages: [
      { type: 'user', uuid: 'title-u1', session_id: 'legacy-title', parent_tool_use_id: null, message: { role: 'user', content: '旧消息' } } as never,
    ] })
    runtime.sessions.updateMeta(legacy.id, { channelId: 'fixture-channel', modelId: 'm' })
    // 旧来源：regenerate 在调模型前拒绝（不再走模型/网络）。
    await expect(runtime.titles.regenerate(legacy.id)).rejects.toThrow('仅可查看或导出')
    expect(runtime.sessions.getMeta(legacy.id)?.title).toBe('旧标题')
    // afterCompletedTurn 同样不触发命名。
    expect(await runtime.titles.afterCompletedTurn(legacy.id, '旧消息')).toBe(false)
    expect(runtime.sessions.getMeta(legacy.id)?.title).toBe('旧标题')
    // 手动改标题仍保留（非推理入口）。
    const updated = await runtime.updateSessionMeta(legacy.id, { title: '手动改名' })
    expect(updated.title).toBe('手动改名')
    // Pi 对照：regenerate 通过准入（无有效标题来源时也不因权限报错）。
    const pi = runtime.sessions.create({ workspaceId: workspace.id, title: 'Pi 会话', runtime: 'pi', channelId: 'fixture-channel', modelId: 'm' })
    await expect(runtime.titles.regenerate(pi.id)).rejects.not.toThrow(/仅可查看或导出/)
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
}, 20000)
