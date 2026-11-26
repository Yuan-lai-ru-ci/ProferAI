import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentSessionMeta, PresetScopeRebindResult } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

async function fixture(run: (runtime: ReturnType<typeof createCoreAgentRuntime>, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'core-preset-runtime-binding-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture', name: 'fixture', provider: 'anthropic', apiKey: 'unused' }] })
  try { await run(runtime, root) } finally { await runtime.shutdown(); rmSync(root, { recursive: true, force: true }) }
}
const source = { presetId: 'standard', presetScope: 'builtin-meta' as const }
const replacement = { presetId: 'code', presetScope: 'builtin-meta' as const }
function objects(runtime: ReturnType<typeof createCoreAgentRuntime>) {
  const workspace = runtime.workspaces.createManaged('Bindings')
  const session = runtime.sessions.create({ title: 'Binding', runtime: 'pi', workspaceId: workspace.id, presetId: source.presetId, presetReference: source })
  const automation = runtime.automations.create({ name: 'Binding', prompt: 'fixture', active: false, scheduleType: 'interval', intervalMinutes: 10,
    workspaceId: workspace.id, channelId: 'fixture', agentRuntime: 'pi', presetReference: source })
  return { workspace, session, automation }
}

test('runtime failed rebind restores the original user permission and source through reverse CAS', async () => fixture(async runtime => {
  const { workspace, session } = objects(runtime)
  const original = await runtime.updateSessionMeta(session.id, { permissionMode: 'plan' }, session.revision ?? 0)
  expect(original.permissionModeSource).toBe('user')
  const write = runtime.automations.writePresetBinding.bind(runtime.automations)
  runtime.automations.writePresetBinding = () => { throw new Error('fixture second object failed') }
  try {
    await expect(runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement] })).rejects.toThrow('fixture second object failed')
    const restored = runtime.sessions.getMeta(session.id)!
    expect(restored.presetReference).toEqual(original.presetReference)
    expect(restored.permissionMode).toBe(original.permissionMode)
    expect(restored.permissionModeSource).toBe('user')
    expect(restored.revision).toBeGreaterThan(original.revision ?? 0)
    expect(await runtime.resourceOperation({ operation: 'getDefaultPresetId', args: [workspace.slug] })).toBe(source.presetId)
  } finally { runtime.automations.writePresetBinding = write }
}))

for (const permissionMode of [undefined, 'plan'] as const) test(`runtime compensation restores legacy missing reference/source and ${permissionMode ?? 'missing'} mode without inventing provenance`, async () => fixture(async runtime => {
  const { workspace, session } = objects(runtime)
  runtime.sessions.updateMeta(session.id, { presetReference: undefined, permissionMode, permissionModeSource: undefined })
  const original = runtime.sessions.getMeta(session.id)!
  const write = runtime.automations.writePresetBinding.bind(runtime.automations)
  runtime.automations.writePresetBinding = () => { throw new Error('fixture second object failed') }
  try {
    await expect(runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement] })).rejects.toThrow('fixture second object failed')
    const restored = runtime.sessions.getMeta(session.id)!
    for (const key of ['presetId', 'presetReference', 'permissionMode', 'permissionModeSource'] as const) expect(restored[key]).toEqual(original[key])
    expect(restored.revision).toBeGreaterThan(original.revision ?? 0)
  } finally { runtime.automations.writePresetBinding = write }
}))

test('runtime compensation refuses stale reverse CAS rather than overwriting a concurrent session mutation', async () => fixture(async runtime => {
  const { workspace, session } = objects(runtime)
  const write = runtime.automations.writePresetBinding.bind(runtime.automations)
  let concurrent: AgentSessionMeta | undefined
  runtime.automations.writePresetBinding = () => {
    runtime.sessions.updateMeta(session.id, { title: 'Concurrent edit', permissionMode: 'plan', permissionModeSource: 'user' })
    concurrent = runtime.sessions.getMeta(session.id)
    throw new Error('fixture second object failed')
  }
  try {
    const error = await runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement] }).catch(error => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors.map((error: Error) => error.message)).toEqual(expect.arrayContaining(['fixture second object failed', expect.stringContaining('REVISION_CONFLICT')]))
    expect(runtime.sessions.getMeta(session.id)).toEqual(concurrent)
    expect(concurrent?.presetReference).toEqual(replacement)
    expect(concurrent?.permissionModeSource).toBe('user')
    expect(await runtime.resourceOperation({ operation: 'getDefaultPresetId', args: [workspace.slug] })).toBe(source.presetId)
  } finally { runtime.automations.writePresetBinding = write }
}))

test('runtime preset scope mutation rejects an owned active session before touching any binding', async () => fixture(async runtime => {
  const { workspace, session, automation } = objects(runtime)
  const token = Symbol('fixture run owner')
  expect(runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi', token }).ok).toBe(true)
  try {
    const before = runtime.sessions.getMeta(session.id), { restore: _beforeRestore, ...beforeAuto } = runtime.automations.readPresetBinding(automation.id, workspace.slug)
    await expect(runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement] })).rejects.toThrow('活跃')
    expect(runtime.sessions.getMeta(session.id)).toEqual(before)
    // 每次snapshot创建独立补偿closure；比较持久事实，不把函数对象身份当数据变化。
    const { restore: _afterRestore, ...afterAuto } = runtime.automations.readPresetBinding(automation.id, workspace.slug)
    expect(afterAuto).toEqual(beforeAuto)
  } finally { runtime.coordinator.ownership.release(session.id, token) }
}))

test('runtime resource rebind updates real sessions, automations and default before disabling global scope', async () => fixture(async runtime => {
  const { workspace, session, automation } = objects(runtime)
  const result = await runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement,
    { expectedRevisions: { sessions: { [session.id]: session.revision ?? 0 }, automations: { [automation.id]: runtime.automations.readPresetBinding(automation.id, workspace.slug).revision } } }] }) as PresetScopeRebindResult
  expect(result).toMatchObject({ reboundSessions: 1, reboundAutomations: 1, reboundDefaults: 1, scopeDisabled: true })
  const updated = runtime.sessions.getMeta(session.id)!
  expect(updated.presetReference).toEqual(replacement)
  expect(updated.presetId).toBe(replacement.presetId)
  expect(updated.permissionModeSource).toBe('preset')
  expect(updated.revision).toBeGreaterThan(session.revision ?? 0)
  expect(runtime.automations.list()[0]!.presetReference).toEqual(replacement)
  expect(await runtime.resourceOperation({ operation: 'getDefaultPresetId', args: [workspace.slug] })).toBe(replacement.presetId)
  await expect(runtime.updateSessionMeta(session.id, { presetReference: source }, updated.revision)).rejects.toThrow()
}))

test('runtime rebind preflight rejects stale automation revision before changing session or scope', async () => fixture(async (runtime, root) => {
  const { workspace, session, automation } = objects(runtime)
  const snapshot = runtime.automations.readPresetBinding(automation.id, workspace.slug)
  runtime.automations.update({ id: automation.id, name: 'Concurrent edit' })
  const before = runtime.sessions.getMeta(session.id)
  const bytes = readFileSync(join(root, 'core-automations.json'), 'utf8')
  await expect(runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement,
    { expectedRevisions: { automations: { [automation.id]: snapshot.revision } } }] })).rejects.toThrow('REVISION_CONFLICT')
  expect(runtime.sessions.getMeta(session.id)).toEqual(before)
  expect(readFileSync(join(root, 'core-automations.json'), 'utf8')).toBe(bytes)
  expect(await runtime.updateSessionMeta(session.id, { presetReference: source }, (before as AgentSessionMeta).revision)).toMatchObject({ presetReference: source })
}))
