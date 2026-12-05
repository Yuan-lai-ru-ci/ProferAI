/**
 * P3：profile 化组装——embedded 启动零执行（不挂自动调度），independent 维持自动派发。
 */
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime, type CoreAgentRuntime } from './runtime'
import type { CoreProfile } from './config'

async function waitFor(check: () => boolean, timeoutMs = 6_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!check() && Date.now() < until) await Bun.sleep(20)
  expect(check()).toBe(true)
}

function config(root: string, profile: CoreProfile, overrides: Record<string, unknown> = {}) {
  return {
    host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, profile,
    channels: [{ id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }] }],
    ...overrides,
  }
}

function definition(runtime: CoreAgentRuntime) {
  const workspace = runtime.workspaces.createManaged('automation profile')
  return { name: 'profile fixture', prompt: 'return fixture text only', scheduleType: 'interval' as const, intervalMinutes: 10,
    agentRuntime: 'pi' as const, channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: workspace.id }
}

async function ledgerRuns(root: string): Promise<number> {
  const text = await readFile(join(root, 'core-agent-runs.json'), 'utf8').catch(() => '{"runs":[]}')
  const parsed = JSON.parse(text) as { runs?: unknown[] }
  return parsed.runs?.length ?? 0
}

test('embedded profile 启动零执行：到期任务不自动派发，手动运行仍可用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-profile-embedded-'))
  const runtime = createCoreAgentRuntime(config(root, 'embedded'), { mockAgentDelay: async () => {} })
  try {
    const task = runtime.automations.create(definition(runtime))
    runtime.automations.manager.setNextRunAt(task.id, Date.now() - 1_000)
    // 若仍挂自动时钟，这里 1.5 秒内会派发；embedded 不应发生。
    await Bun.sleep(1_500)
    expect(runtime.automations.list()[0]?.runCount).toBe(0)
    expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
    expect(await ledgerRuns(root)).toBe(0)
    // 直接 tick 也不排到期任务。
    for (let index = 0; index < 3; index += 1) runtime.automations.tick()
    expect(runtime.automations.manager.listAutomationTriggers()).toHaveLength(0)
    // 显式手动运行照常执行。
    runtime.automations.runNow(task.id)
    await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test('independent profile 保持自动派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-profile-independent-'))
  const runtime = createCoreAgentRuntime(config(root, 'independent'), { mockAgentDelay: async () => {} })
  try {
    const task = runtime.automations.create(definition(runtime))
    runtime.automations.manager.setNextRunAt(task.id, Date.now() - 1_000)
    await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test('embedded + 显式开关时恢复自动派发（默认仍为关闭）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-profile-embedded-auto-'))
  const runtime = createCoreAgentRuntime(config(root, 'embedded', { automationScheduling: true }), { mockAgentDelay: async () => {} })
  try {
    const task = runtime.automations.create(definition(runtime))
    runtime.automations.manager.setNextRunAt(task.id, Date.now() - 1_000)
    await waitFor(() => runtime.automations.list()[0]?.runCount === 1)
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 30_000)