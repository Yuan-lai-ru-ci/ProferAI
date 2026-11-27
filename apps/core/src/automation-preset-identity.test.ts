import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PresetReference } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = setup()
  try { await run(f) } finally { await f.runtime.shutdown(); rmSync(f.root, { recursive: true, force: true }) }
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'core-automation-identity-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture', name: 'fixture', provider: 'anthropic' as const, apiKey: 'unused' }] }
  const runtime = createCoreAgentRuntime(config)
  const a = runtime.workspaces.createManaged('Owner A'), b = runtime.workspaces.createManaged('Owner B')
  const preset = { id: 'focus', version: '1.0.0', name: 'Focus', description: '', isBuiltin: false, createdAt: 1, updatedAt: 1 }
  writeFileSync(join(root, 'agent-presets.json'), JSON.stringify({ presets: [preset] }))
  for (const w of [a, b]) writeFileSync(join(config.workspaceRoot, w.slug, 'agent-presets.json'), JSON.stringify({ presets: [preset] }))
  const global: PresetReference = { presetId: 'focus', presetScope: 'user-global' }
  const local: PresetReference = { presetId: 'focus', presetScope: 'workspace', workspaceSlug: a.slug }
  const input = { name: 'Binding', prompt: 'fixture', active: false, scheduleType: 'interval' as const, intervalMinutes: 10,
    workspaceId: a.id, channelId: 'fixture', agentRuntime: 'pi' as const, presetReference: global }
  const path = join(root, 'core-automations.json')
  return { root, config, runtime, a, b, preset, global, local, input, path }
}

test('Automation create/update reject same-ID different-scope bound sessions without any persisted mutation', async () => fixture(async f => {
  const session = f.runtime.sessions.create({ title: 'Bound', workspaceId: f.a.id, channelId: 'fixture', runtime: 'pi', presetReference: f.local })
  expect(() => f.runtime.automations.create({ ...f.input, boundSessionId: session.id })).toThrow('预设')
  const task = f.runtime.automations.create({ ...f.input, presetReference: f.local, boundSessionId: session.id })
  const bytes = readFileSync(f.path, 'utf8')
  expect(() => f.runtime.automations.update({ id: task.id, presetReference: f.global })).toThrow('预设')
  expect(readFileSync(f.path, 'utf8')).toBe(bytes)
}))

test('Automation dispatch revalidates scoped preset identity after an existing session changes roles', async () => fixture(async f => {
  const session = f.runtime.sessions.create({ title: 'Bound', workspaceId: f.a.id, channelId: 'fixture', runtime: 'pi', presetReference: f.global })
  const task = f.runtime.automations.create({ ...f.input, boundSessionId: session.id })
  await f.runtime.updateSessionMeta(session.id, { presetReference: f.local }, session.revision ?? 0)
  const trigger = f.runtime.automations.runNow(task.id)
  expect(trigger.status).toBe('blocked')
  expect(trigger.error).toContain('预设')
  expect(f.runtime.listRuns()).toHaveLength(0)
  expect(f.runtime.sessions.readMessages(session.id)).toHaveLength(0)
}))

test('Core Automation rejects foreign workspace, malformed reference and contradictory ID across create/update/manager/dispatch', async () => fixture(async f => {
  const task = f.runtime.automations.create(f.input)
  const foreign = { ...f.local, workspaceSlug: f.b.slug }
  const bytes = readFileSync(f.path, 'utf8')
  for (const presetReference of [foreign, { ...f.global, presetVersion: 7 }, null, []]) {
    expect(() => f.runtime.automations.create({ ...f.input, presetReference } as never)).toThrow()
    expect(() => f.runtime.automations.update({ id: task.id, presetReference } as never)).toThrow()
    expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  }
  expect(() => f.runtime.automations.manager.createAutomation({ ...f.input, presetReference: foreign })).toThrow()
  expect(() => f.runtime.automations.create({ ...f.input, presetId: 'code' })).toThrow()
  expect(() => f.runtime.automations.update({ id: task.id, presetReference: f.global, presetId: 'code' })).toThrow()
  expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  // 模拟旧错误记录；读取不静默修盘，实际派发必须拒绝。
  const index = JSON.parse(bytes)
  index.automations[0].presetReference = foreign
  writeFileSync(f.path, JSON.stringify(index))
  const trigger = f.runtime.automations.runNow(task.id)
  expect(trigger.status).toBe('blocked')
  expect(f.runtime.listRuns()).toHaveLength(0)
}))

test('Automation accepts the same effective entity with an unpinned reference and rejects expired pins', async () => fixture(async f => {
  const pinned = { ...f.global, presetVersion: '1.0.0' }
  const session = f.runtime.sessions.create({ title: 'Bound', workspaceId: f.a.id, channelId: 'fixture', runtime: 'pi', presetReference: pinned })
  const task = f.runtime.automations.create({ ...f.input, boundSessionId: session.id })
  expect(task.presetReference).toEqual(f.global)
  const inferred = f.runtime.automations.create({ ...f.input, presetReference: { ...f.local, workspaceSlug: undefined } })
  expect(inferred.presetReference?.workspaceSlug).toBe(f.a.slug)
  writeFileSync(join(f.root, 'agent-presets.json'), JSON.stringify({ presets: [{ ...f.preset, version: '2.0.0' }] }))
  const trigger = f.runtime.automations.runNow(task.id)
  expect(trigger.status).toBe('blocked')
  expect(f.runtime.listRuns()).toHaveLength(0)
}))
