import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRunLedger, createInMemoryRunLedgerPort } from '@profer/agent-runtime'
import { CoreAutomationService } from './automation-service'
import { CoreAutomationStore } from './automation-store'
import { createCoreAgentRuntime } from './runtime'

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup()
  try { await run(f) } finally { f.service.dispose(); await f.runtime.shutdown(); rmSync(f.root, { recursive: true, force: true }) }
}
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'core-preset-binding-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture', name: 'fixture', provider: 'anthropic' as const, apiKey: 'unused' }] }
  const runtime = createCoreAgentRuntime(config)
  const workspace = runtime.workspaces.createManaged('Binding')
  const path = join(root, 'binding-automations.json')
  const ledger = new AgentRunLedger(createInMemoryRunLedgerPort())
  const store = new CoreAutomationStore(path)
  // 固定相同毫秒，证明CAS不依赖updatedAt或测试sleep。
  const service = new CoreAutomationService(config, ledger, store, () => 1_800_000_000_000)
  service.bindRuntime(runtime)
  const task = service.create({ name: 'Binding', prompt: 'fixture', active: false, scheduleType: 'interval', intervalMinutes: 10,
    workspaceId: workspace.id, channelId: 'fixture', agentRuntime: 'pi', presetId: 'standard' })
  return { root, config, runtime, workspace, path, ledger, store, service, task }
}
const replacement = { presetId: 'code', presetScope: 'builtin-meta' as const }

test('automation snapshot compensation preserves legacy bare-ID storage and rejects stale or newly active restores', async () => fixture(async f => {
  const index = f.store.read()
  delete index.automations[0]!.presetReference
  f.store.write(index)
  const before = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  expect(before.reference).toEqual({ presetId: 'standard', presetScope: 'builtin-meta' })
  expect(before.restore).toBeFunction()
  const changed = f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, before.revision)
  const restoredRevision = await before.restore!(changed)
  expect(restoredRevision).toBeGreaterThan(changed)
  const restored = f.store.read().automations[0]!
  expect(restored.presetId).toBe('standard')
  expect(Object.hasOwn(restored, 'presetReference')).toBe(false)
  await expect(before.restore!(changed)).rejects.toThrow('REVISION_CONFLICT')
  const latest = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  const rebound = f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, latest.revision)
  f.store.write({ ...f.store.read(), triggers: [{ triggerId: 'late', occurrenceId: 'late', automationId: f.task.id,
    kind: 'manual', status: 'queued', scheduledAt: 1, createdAt: 1, updatedAt: 1 }] })
  const bytes = readFileSync(f.path, 'utf8')
  await expect(latest.restore!(rebound)).rejects.toThrow('活跃')
  expect(readFileSync(f.path, 'utf8')).toBe(bytes)
}))

test('joint rebind rollback restores a bound legacy automation without materializing a scoped reference', async () => fixture(async f => {
  const standard = { presetId: 'standard', presetScope: 'builtin-meta' as const }
  const session = f.runtime.sessions.create({ title: 'Bound', workspaceId: f.workspace.id, channelId: 'fixture', runtime: 'pi', presetReference: standard })
  const task = f.runtime.automations.create({ name: 'Legacy pair', prompt: 'offline', active: false, scheduleType: 'interval', intervalMinutes: 10,
    workspaceId: f.workspace.id, channelId: 'fixture', agentRuntime: 'pi', boundSessionId: session.id, presetReference: standard })
  const path = join(f.root, 'core-automations.json')
  const index = JSON.parse(readFileSync(path, 'utf8'))
  delete index.automations.find((item: { id: string }) => item.id === task.id).presetReference
  writeFileSync(path, JSON.stringify(index))
  const before = f.runtime.automations.readPresetBinding(task.id, f.workspace.slug)
  const write = f.runtime.automations.writePresetBinding.bind(f.runtime.automations)
  f.runtime.automations.writePresetBinding = (id, slug, reference, revision) => {
    const result = write(id, slug, reference, revision)
    if (reference?.presetId === 'code') f.runtime.sessions.create({ title: 'Concurrent', workspaceId: f.workspace.id, channelId: 'fixture', runtime: 'pi', presetReference: standard })
    return result
  }
  await expect(f.runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [f.workspace.slug, standard, replacement] })).rejects.toThrow('新的预设引用')
  expect(f.runtime.sessions.getMeta(session.id)?.presetReference).toEqual(standard)
  const restored = JSON.parse(readFileSync(path, 'utf8')).automations.find((item: { id: string }) => item.id === task.id)
  expect(restored.presetId).toBe('standard')
  expect(Object.hasOwn(restored, 'presetReference')).toBe(false)
  expect(f.runtime.automations.readPresetBinding(task.id, f.workspace.slug).revision).toBe(before.revision + 2)
}))

test('preset binding CAS rejects same-millisecond updates without partial mutation and survives service restart', async () => fixture(async f => {
  const before = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  const oldTime = f.service.list()[0]!.updatedAt
  f.service.update({ id: f.task.id, name: 'Changed in same millisecond' })
  expect(f.service.list()[0]!.updatedAt).toBe(oldTime)
  const current = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  expect(current.revision).toBeGreaterThan(before.revision)
  const bytes = readFileSync(f.path, 'utf8')
  expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, before.revision)).toThrow('REVISION_CONFLICT')
  expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  f.service.dispose()
  const restarted = new CoreAutomationService(f.config, f.ledger, f.store, () => 1_800_000_000_000)
  restarted.bindRuntime(f.runtime)
  try {
    expect(restarted.readPresetBinding(f.task.id, f.workspace.slug).revision).toBe(current.revision)
    const revision = restarted.writePresetBinding(f.task.id, f.workspace.slug, replacement, current.revision)
    expect(revision).toBeGreaterThan(current.revision)
    expect(restarted.list()[0]!.presetReference).toEqual(replacement)
    expect(restarted.writePresetBinding(f.task.id, f.workspace.slug, before.reference, revision)).toBeGreaterThan(revision)
    expect(restarted.list()[0]!.presetReference).toEqual(before.reference)
  } finally { restarted.dispose() }
}))

test('preset binding rejects wrong workspace, invalid revisions and active/unconfirmed triggers without changing storage', async () => fixture(async f => {
  const snapshot = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  const bytes = readFileSync(f.path, 'utf8')
  expect(() => f.service.readPresetBinding(f.task.id, 'another-workspace')).toThrow()
  for (const revision of [-1, 0.5, NaN]) expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, revision)).toThrow()
  expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  for (const status of ['queued', 'blocked', 'running', 'interrupted'] as const) {
    const index = f.store.read()
    index.triggers = [{ triggerId: 'busy', occurrenceId: 'busy', automationId: f.task.id, kind: 'manual', status,
      scheduledAt: 1, createdAt: 1, updatedAt: 1 }]
    f.store.write(index)
    expect(f.service.readPresetBinding(f.task.id, f.workspace.slug).active).toBe(true)
    const busy = readFileSync(f.path, 'utf8')
    expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, snapshot.revision)).toThrow()
    expect(readFileSync(f.path, 'utf8')).toBe(busy)
  }
}))

test('preset binding revision tombstones prevent deletion/recreation ABA and ignore stale revision maps', async () => fixture(async f => {
  const initial = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  const saved = f.store.read()
  f.service.delete(f.task.id)
  // 模拟显式项目恢复重用同ID；旧输入map不能回退持久化水位。
  f.store.write(saved)
  expect(f.service.readPresetBinding(f.task.id, f.workspace.slug).revision).toBeGreaterThan(initial.revision + 1)
  expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, initial.revision)).toThrow('REVISION_CONFLICT')
  const state = f.store.read()
  state.presetBindingRevisions = { [f.task.id]: 0 }
  f.store.write(state)
  expect(f.service.readPresetBinding(f.task.id, f.workspace.slug).revision).toBeGreaterThan(initial.revision + 1)
}))

test('corrupt binding revision metadata fails closed without overwriting the old file', async () => fixture(async f => {
  const index = f.store.read()
  for (const revisions of [null, [], { [f.task.id]: -1 }, { [f.task.id]: 0.5 }, { [f.task.id]: Number.MAX_SAFE_INTEGER + 1 }]) {
    const bytes = JSON.stringify({ ...index, presetBindingRevisions: revisions })
    writeFileSync(f.path, bytes)
    expect(() => f.store.read()).toThrow('revision')
    expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  }
}))

test('preset binding revisions observe direct manager mutations, including ABA, and preserve Core ownership', async () => fixture(async f => {
  const before = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  f.service.manager.updateAutomation({ id: f.task.id, name: 'temporary' })
  f.service.manager.updateAutomation({ id: f.task.id, name: f.task.name })
  const current = f.service.readPresetBinding(f.task.id, f.workspace.slug)
  expect(current.revision).toBeGreaterThan(before.revision + 1)
  expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, before.revision)).toThrow('REVISION_CONFLICT')
  const other = f.runtime.workspaces.createManaged('Other')
  f.service.update({ id: f.task.id, workspaceId: other.id })
  expect(() => f.service.writePresetBinding(f.task.id, f.workspace.slug, replacement, current.revision)).toThrow()
}))
