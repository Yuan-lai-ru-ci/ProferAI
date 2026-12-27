/**
 * A1：一次性可编程实例（programmatic:true）不得附带执行任何无关的后台调度与恢复写入。
 *
 * 验证口径（T03）：放入到期 Automation、到期 Todo 提醒、Goal 与无关历史运行，
 * 在 programmatic 实例的整个生命周期内不挂自动时钟、不领取提醒、不改写无关记录；
 * 旧 profile（embedded / independent）行为保持原契约；关闭与旧 profile 回归不受影响。
 */
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelRuntime, createScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'
import { createCoreAgentRuntime, type CoreAgentRuntime } from './runtime'
import type { CoreProfile } from './config'

interface TimerProbe {
  restore(): void
  /** 所有以 `setInterval` 注册的延迟（ms）。 */
  readonly intervals: number[]
  /** 所有以 `setTimeout` 注册的延迟（ms），含 unref 过的。 */
  readonly timeouts: number[]
}

/** 记录本实例注册的全部计时器；不改变它们的真实行为。 */
function probeTimers(): TimerProbe {
  const originalSetInterval = globalThis.setInterval
  const originalSetTimeout = globalThis.setTimeout
  const intervals: number[] = []
  const timeouts: number[] = []
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number') intervals.push(delay)
    return originalSetInterval(callback, delay, ...args)
  }) as typeof setInterval
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number') timeouts.push(delay)
    return originalSetTimeout(callback, delay, ...args)
  }) as typeof setTimeout
  return {
    intervals, timeouts,
    restore: () => { globalThis.setInterval = originalSetInterval; globalThis.setTimeout = originalSetTimeout },
  }
}

const FIXTURE_CHANNELS = [{ id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused', baseUrl: 'https://api.anthropic.com', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }] }]

function config(root: string, overrides: Record<string, unknown> = {}) {
  return { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, channels: FIXTURE_CHANNELS, ...overrides }
}

function mtimeOf(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

function textOf(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function automationDefinition(runtime: CoreAgentRuntime) {
  const workspace = runtime.workspaces.createManaged('programmatic automation fixture')
  return { name: 'programmatic fixture automation', prompt: 'return fixture text only', scheduleType: 'interval' as const, intervalMinutes: 10,
    agentRuntime: 'pi' as const, channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: workspace.id }
}

/** 先落一份「上一实例留下」的到期 Automation + 到期 Todo 提醒，再让 programmatic 实例打开同一 config 根。 */
async function seedDueWork(root: string): Promise<void> {
  const runtime = createCoreAgentRuntime(config(root, { profile: 'embedded' }))
  try {
    const task = runtime.automations.create(automationDefinition(runtime))
    // nextRunAt 过去 → 旧 independent 实例一开就会派发；programmatic 实例不得派发。
    runtime.automations.manager.setNextRunAt(task.id, Date.now() - 1_000)
    runtime.planning.createTodo({ title: 'programmatic reminder fixture', reminders: [{ triggerAt: Date.now() - 1_000 }] })
  } finally { await runtime.shutdown() }
}

test('programmatic 实例不挂任何常驻计时器，且到期 Automation/Todo 提醒零执行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-timers-'))
  try {
    await seedDueWork(root)
    const automationFile = join(root, 'core-automations.json')
    const ledgerFile = join(root, 'core-agent-runs.json')
    const automationBefore = textOf(automationFile)
    const ledgerBefore = textOf(ledgerFile)

    const timers = probeTimers()
    let runtime: CoreAgentRuntime
    try { runtime = createCoreAgentRuntime(config(root), { programmatic: true, mockAgentDelay: async () => {} }) }
    finally { timers.restore() }
    try {
      // 提醒（30s）、资源回收（60s）、Automation tick（2s/60s）、Todo 排期都不应被注册。
      expect(timers.intervals).toEqual([])
      expect(timers.timeouts.filter(ms => ms >= 1_000)).toEqual([])

      // 跨过至少一个调度周期：没有定时器就没有任何附带执行。
      await Bun.sleep(1_200)
      expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
      expect(runtime.automations.list()[0]?.runCount ?? 0).toBe(0)
      expect(runtime.listRuns()).toHaveLength(0)

      // 直接 tick 也不能把已到期的旧任务重新排到本实例上（programmatic 关闭自动调度）。
      for (let index = 0; index < 3; index += 1) runtime.automations.tick()
      expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
      expect(runtime.automations.list()[0]?.runCount ?? 0).toBe(0)
      expect(runtime.listRuns()).toHaveLength(0)

      // 无关历史记录没有被本实例改写：Automation 账本、Run 账本逐字节一致。
      expect(textOf(automationFile)).toBe(automationBefore)
      expect(textOf(ledgerFile)).toBe(ledgerBefore)
      // 到期的 Todo 提醒仍在待领取态（没有任何计时器去领取它）。
      expect(runtime.planning.claimDuePlanningReminders().length).toBe(1)
    } finally { await runtime.shutdown() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

test('programmatic 实例不改写 Goal / 委派 / 运行账本，也不投影 Goal 结果到会话', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-recovery-'))
  try {
    // 落一份「上一实例」留下的：活跃 Goal、running 委派、running 运行记录。
    const seed = createCoreAgentRuntime(config(root, { profile: 'embedded' }))
    const goalFile = join(root, 'core-goals.json')
    const delegationFile = join(root, 'core-delegations.json')
    const ledgerFile = join(root, 'core-agent-runs.json')
    try {
      const workspace = seed.workspaces.createManaged('programmatic goal fixture')
      const session = seed.sessions.create({ title: 'programmatic goal session', workspaceId: workspace.id, channelId: 'fixture', modelId: 'claude-sonnet-4-5', runtime: 'pi' })
      await seed.goals.start(session.id, 'fixture goal')
    } finally { await seed.shutdown() }
    writeFileSync(delegationFile, JSON.stringify({ version: 1, records: [{ schemaVersion: 1, delegationId: 'fixture-delegation', parentSessionId: 'p', childSessionId: 'c', workspaceId: 'w', channelId: 'fixture', modelId: 'claude-sonnet-4-5', triggerId: 'fixture-trigger', rootSessionId: 'p', status: 'running', blockedEvents: [], updatedAt: 1 }], operations: [] }))
    writeFileSync(ledgerFile, JSON.stringify({ schemaVersion: 1, triggers: [{ schemaVersion: 1, id: 'fixture-trigger', kind: 'user_message', actor: { type: 'external' }, createdAt: 1 }], runs: [{ schemaVersion: 1, id: 'fixture-run', triggerId: 'fixture-trigger', sessionRef: 'fixture-parent', executorRef: 'core:fixture', runtime: 'pi', status: 'running', createdAt: 1, startedAt: 1 }], events: [] }))
    const before = { goal: textOf(goalFile), delegation: textOf(delegationFile), ledger: textOf(ledgerFile) }
    const goalMtime = mtimeOf(goalFile)

    const runtime = createCoreAgentRuntime(config(root), { programmatic: true, mockAgentDelay: async () => {} })
    try {
      // 恢复只进内存：读取可用，但不做归一化写盘、不投影结果、不收敛旧记录。
      expect(runtime.goals.list()).toHaveLength(1)
      // Goal 状态未被改写成 paused 落盘，也没有被投影进会话消息。
      expect(textOf(goalFile)).toBe(before.goal)
      expect(mtimeOf(goalFile)).toBe(goalMtime)
      expect(textOf(delegationFile)).toBe(before.delegation)
      expect(textOf(ledgerFile)).toBe(before.ledger)
      // 旧 running 委派没有被本实例收敛成 interrupted/completed。
      expect(runtime.delegations.snapshot().find(record => record.delegationId === 'fixture-delegation')?.status).toBe('running')
      expect(runtime.listRuns().find(run => run.id === 'fixture-run')?.status).toBe('running')
    } finally { await runtime.shutdown() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

test('programmatic 实例的关闭可重复调用且共享同一等待结果；关闭后拒绝新运行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-shutdown-'))
  const runtime = createCoreAgentRuntime(config(root), { programmatic: true, mockAgentDelay: async () => {} })
  try {
    const workspace = runtime.workspaces.createManaged('programmatic shutdown fixture')
    const session = runtime.sessions.create({ title: 'programmatic shutdown session', workspaceId: workspace.id, channelId: 'fixture', modelId: 'claude-sonnet-4-5', runtime: 'pi' })
    expect(session.id).toBeTruthy()
    const first = runtime.shutdown()
    expect(runtime.shutdown()).toBe(first)
    await first
    expect(() => runtime.assertAcceptingRuns()).toThrow('不再接受新运行')
  } finally { await runtime.shutdown(); rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

test('旧 profile 回归：embedded profile 仍零执行，且旧路径仍会挂上调度时钟', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-profile-'))
  try {
    // embedded：启动零执行（与既有契约一致，programmatic 不得改变它）。
    const embedded = createCoreAgentRuntime(config(root, { profile: 'embedded' as CoreProfile }), { mockAgentDelay: async () => {} })
    try {
      const task = embedded.automations.create(automationDefinition(embedded))
      embedded.automations.manager.setNextRunAt(task.id, Date.now() - 1_000)
      await Bun.sleep(1_500)
      expect(embedded.automations.list()[0]?.runCount ?? 0).toBe(0)
      for (let index = 0; index < 3; index += 1) embedded.automations.tick()
      expect(embedded.automations.manager.listAutomationTriggers()).toHaveLength(0)
    } finally { await embedded.shutdown() }

    // independent（非常驻实例）：仍会挂上提醒计时器，说明「不挂时钟」只对 programmatic 生效。
    const timers = probeTimers()
    let independent: CoreAgentRuntime
    try { independent = createCoreAgentRuntime(config(root, { profile: 'independent' as CoreProfile })) }
    finally { timers.restore() }
    try {
      expect(timers.intervals).toContain(30_000)
    } finally { await independent.shutdown() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 60_000)

test('非 programmatic 实例仍挂提醒计时器与资源回收（既有行为不变）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-control-'))
  try {
    const timers = probeTimers()
    let runtime: CoreAgentRuntime
    try { runtime = createCoreAgentRuntime(config(root, { profile: 'embedded' })) }
    finally { timers.restore() }
    try {
      expect(timers.intervals).toContain(30_000)
      expect(timers.intervals).toContain(60_000)
    } finally { await runtime.shutdown() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

// 真实 Pi SDK + 脚本模型（不联网、不付费）：programmatic 实例仍能真正跑完一轮并正常退出。
test('programmatic 实例仍跑真实 Pi 执行，且一轮结束后可关闭', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-pi-'))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['PROGRAMMATIC_PI_OK'] }])
  prototype.stream = transport.streamSimple
  prototype.streamSimple = transport.streamSimple
  const runtime = createCoreAgentRuntime(config(root, { mockAgent: false }), { programmatic: true })
  try {
    const workspace = runtime.workspaces.createManaged('programmatic pi fixture')
    const session = runtime.sessions.create({ title: 'programmatic pi', runtime: 'pi', channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: workspace.id, permissionMode: 'bypassPermissions' })
    const handle = runtime.coordinator.run(runtime.createQuery(session, 'reply with a fixture'), { onEvent() {}, onComplete() {}, onError() {} })
    expect(await handle.promise).toEqual({ status: 'completed' })
    expect(transport.calls.length).toBeGreaterThan(0)
    expect(JSON.stringify(runtime.sessions.readMessages(session.id))).toContain('PROGRAMMATIC_PI_OK')
    // programmatic 模式不因启动而预置任何触发器；本轮结束后仍可正常关闭。
    expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
  } finally {
    prototype.stream = original.stream
    prototype.streamSimple = original.streamSimple
    transport.releasePending()
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)

// 未完成的 Pi 原生回退事务：programmatic 实例不代他人恢复（不写盘），改为拒绝该会话而不是静默执行。
test('programmatic 实例拒绝带未完成原生回退事务的会话，不改写事务文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-rewind-'))
  const runtime = createCoreAgentRuntime(config(root, { profile: 'embedded' }), { mockAgentDelay: async () => {} })
  try {
    const workspace = runtime.workspaces.createManaged('programmatic rewind fixture')
    const session = runtime.sessions.create({ title: 'rewind', runtime: 'pi', channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: workspace.id })
    runtime.sessions.updateMeta(session.id, { sdkSessionId: 'native-rewind-fixture' })
    const nativeDir = join(root, 'sdk-config', 'sessions', 'pi')
    mkdirSync(nativeDir, { recursive: true })
    const file = join(nativeDir, 'fixture.jsonl')
    const original = JSON.stringify({ type: 'session', id: 'native-rewind-fixture' }) + '\n'
    writeFileSync(file, original)
    const journal = `${file}.profer-rewind.json`
    const journalBody = JSON.stringify({ schema: 1, sessionId: session.id, expected: 'fixture-revision', original, replacement: original, messages: [], patch: {} })
    writeFileSync(journal, journalBody)
    await runtime.shutdown()

    const reopened = createCoreAgentRuntime(config(root), { programmatic: true, mockAgentDelay: async () => {} })
    try {
      const meta = reopened.sessions.getMeta(session.id)!
      expect(() => reopened.createQuery(meta, 'must be refused')).toThrow('未完成的原生回退事务')
      // 事务文件逐字节未变：本实例不代别人做恢复写入。
      expect(readFileSync(journal, 'utf8')).toBe(journalBody)
      expect(readFileSync(file, 'utf8')).toBe(original)
    } finally { await reopened.shutdown() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)
