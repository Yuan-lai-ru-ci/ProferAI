import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentPreset, AgentWorkspace, PresetReference } from '@profer/shared'
import { executeCorePresetOperation } from './resource-presets'
import { reference } from './resource-preset-validation'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-preset-domain-'))); roots.push(root)
  const directory = join(root, 'workspaces', 'demo'); mkdirSync(directory, { recursive: true })
  const workspace = { id: 'ws', slug: 'demo', name: 'Demo' } as AgentWorkspace
  const sessions: Array<{id: string; workspaceId: string; presetReference: PresetReference}> = []
  const context = { config: { host: 'localhost', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }, workspaces: { list: () => [workspace] }, sessions: { list: () => sessions }, automations: { list: () => [] } }
  const call = (operation: string, ...args: unknown[]) => executeCorePresetOperation(context, operation, args)
  const local = (presets: unknown[], extra = {}) => writeFileSync(join(directory, 'agent-presets.json'), JSON.stringify({ presets, ...extra }))
  const global = (presets: unknown[], extra = {}) => writeFileSync(join(root, 'agent-presets.json'), JSON.stringify({ version: 1, presets, ...extra }))
  return { root, directory, context, sessions, call, local, global }
}
const entity = (id = 'custom', extra = {}) => ({ id, name: id, description: '', isBuiltin: false, createdAt: 1, updatedAt: 1, ...extra })
const ref = (id = 'custom'): PresetReference => ({ presetId: id, presetScope: 'workspace', workspaceSlug: 'demo' })

test('reference preserves explicit version and rejects invalid type or empty version', () => {
  expect(reference({ ...ref(), presetVersion: '1.2.3' })).toEqual({ ...ref(), presetVersion: '1.2.3' })
  for (const presetVersion of [1, null, '', ' ']) expect(() => reference({ ...ref(), presetVersion })).toThrow()
})

test('create/copy/update initialize and advance versions; CAS serializes concurrent mutations', async () => {
  const f = fixture()
  const created = await f.call('createAgentPreset', 'demo', { name: 'First', description: '' }) as AgentPreset
  expect(created.version).toBe('1.0.0')
  const copy = await f.call('copyAgentPreset', 'demo', created.id) as AgentPreset
  expect(copy.version).toBe('1.0.0')
  const updates = await Promise.allSettled(['A', 'B'].map(name => f.call('updateAgentPreset', 'demo', created.id, { name, expectedVersion: created.version })))
  expect(updates.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(updates.filter(item => item.status === 'rejected')).toHaveLength(1)
  const latest = (await f.call('listAgentPresets', 'demo') as AgentPreset[]).find(p => p.id === created.id)!
  expect(latest.version).toBe('1.0.1')
  await expect(f.call('updateAgentPreset', 'demo', created.id, { name: 'stale', expectedVersion: '1.0.0' })).rejects.toThrow('版本')
  expect((await f.call('copyAgentPreset', null, 'code') as AgentPreset).version).toBe('1.0.0')
  const global = await f.call('createAgentPreset', null, { name: 'Global', description: '' }) as AgentPreset
  expect((await f.call('updateAgentPreset', null, global.id, { expectedVersion: '1.0.0', description: 'next' }) as AgentPreset).version).toBe('1.0.1')
})

test('legacy no-version files read safely; explicitly pinned versions never match them', async () => {
  const f = fixture(); f.local([entity()])
  expect((await f.call('listAgentPresets', 'demo') as AgentPreset[]).find(p => p.id === 'custom')?.version).toBeUndefined()
  await expect(f.call('setDefaultPresetReference', 'demo', { ...ref(), presetVersion: '1.0.0' })).rejects.toThrow('版本')
  const updated = await f.call('updateAgentPreset', 'demo', 'custom', { name: 'migrated', expectedVersion: null }) as AgentPreset
  expect(updated.version).toBe('1.0.0')
})

test('same ID in builtin/global/workspace lists resolves each own identity and rejects ambiguous ID-only mutation', async () => {
  const f = fixture(); f.local([entity('code')]); f.global([entity('code')])
  const listed = (await f.call('listAgentPresets', 'demo') as AgentPreset[]).filter(p => p.id === 'code')
  expect(listed.map(p => p.scope).sort()).toEqual(['builtin-meta', 'user-global', 'workspace'])
  await expect(f.call('setDefaultPresetId', 'demo', 'code')).rejects.toThrow('作用域')
  await f.call('setDefaultPresetReference', 'demo', { presetId: 'code', presetScope: 'user-global' })
  expect(JSON.parse(readFileSync(join(f.directory, 'agent-presets.json'), 'utf8')).defaultPresetReference.presetScope).toBe('user-global')
})

test('export/import is pure portable payload with flattened scoped base, new IDs, versions and all-or-nothing validation', async () => {
  const f = fixture(); f.local([entity('base', { disabledTools: ['Write'] }), entity('child', { basePresetReference: ref('base'), skillSlugs: [] })])
  const payload = await f.call('exportAgentPresets', 'demo', [ref('child')]) as string
  const data = JSON.parse(payload)
  expect(data).toMatchObject({ format: 'profer-agent-presets', version: 1, presets: [{ disabledTools: ['Write'], skillSlugs: [] }] })
  expect(data.presets[0].id).toBeUndefined(); expect(data.presets[0].basePresetReference).toBeUndefined()
  const imported = await f.call('importAgentPresets', null, payload) as { imported: AgentPreset[] }
  expect(imported.imported[0]).toMatchObject({ scope: 'user-global', version: '1.0.0', disabledTools: ['Write'], skillSlugs: [] })
  expect(imported.imported[0]!.id).not.toBe('child')
  const before = readFileSync(join(f.root, 'agent-presets.json'), 'utf8')
  data.presets.push({ name: 'bad', effort: 123 })
  await expect(f.call('importAgentPresets', null, JSON.stringify(data))).rejects.toThrow()
  expect(readFileSync(join(f.root, 'agent-presets.json'), 'utf8')).toBe(before)
})

test('disable is scoped; default and persistent references block unsafe disable/delete', async () => {
  const f = fixture(); f.local([entity()]); f.global([entity('global')])
  await f.call('setDefaultPresetReference', 'demo', ref())
  await expect(f.call('setWorkspacePresetEnabled', 'demo', 'custom', false)).rejects.toThrow('默认')
  await f.call('setDefaultPresetReference', 'demo', { presetId: 'standard', presetScope: 'builtin-meta' })
  f.sessions.push({ id: 's', workspaceId: 'ws', presetReference: ref() })
  await expect(f.call('deleteAgentPreset', 'demo', 'custom')).rejects.toThrow('引用')
  await f.call('setWorkspacePresetEnabled', 'demo', 'custom', false)
  await expect(f.call('setDefaultPresetReference', 'demo', ref())).rejects.toThrow()
  await f.call('disableGlobalPresetInWorkspace', 'demo', { presetId: 'global', presetScope: 'user-global' })
  await f.call('deleteAgentPreset', null, 'global')
})

test('builtin scope toggles never materialize the global scope ledger', async () => {
  const f = fixture(); f.local([entity()])
  // 默认换成工作区预设后，元预设“标准”才允许在当前工作区关闭
  await f.call('setDefaultPresetReference', 'demo', ref())
  await f.call('disableGlobalPresetInWorkspace', 'demo', { presetId: 'standard', presetScope: 'builtin-meta' })
  const globalPath = join(f.root, 'agent-presets.json')
  expect(JSON.parse(readFileSync(globalPath, 'utf8')).workspaceScopes ?? {}).not.toHaveProperty('standard')
  expect(JSON.parse(readFileSync(join(f.directory, 'agent-presets.json'), 'utf8')).disabledGlobalPresetIds).toEqual(['standard'])
  // 历史写入的内置ID账本在读取时丢弃：其他/新建工作区不再被隐式排除
  f.local([entity()]); f.global([], { workspaceScopes: { standard: ['other'] } })
  expect((await f.call('listAgentPresets', 'demo') as AgentPreset[]).find(p => p.id === 'standard')?.enabledInWorkspace).toBe(true)
  await f.call('enableGlobalPresetInWorkspace', 'demo', { presetId: 'standard', presetScope: 'builtin-meta' })
  expect(JSON.parse(readFileSync(globalPath, 'utf8')).workspaceScopes ?? {}).not.toHaveProperty('standard')
})

test('management listing includes disabled locals while default resolution and pinned global toggles stay strict', async () => {
  const f = fixture(); f.local([entity()], { disabledWorkspacePresetIds: ['custom'] }); f.global([entity('global', { version: '2' })])
  expect((await f.call('listAgentPresets', 'demo') as AgentPreset[]).find(p => p.id === 'custom')).toMatchObject({ enabledInWorkspace: false })
  await expect(f.call('disableGlobalPresetInWorkspace', 'demo', { presetId: 'global', presetScope: 'user-global', presetVersion: '1' })).rejects.toThrow('版本')
  const f2 = fixture(); f2.local([entity('code')]); f2.global([entity('code')])
  await expect(f2.call('disableGlobalPresetInWorkspace', 'demo', { presetId: 'code', presetScope: 'builtin-meta' })).rejects.toThrow('作用域')
})

test('rebind preflights all revisions and active runs, uses CAS writes and disables only after durable rebinds', async () => {
  const f = fixture(); f.global([entity('global', { version: '1.0.0' })]); f.local([])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  const replacement: PresetReference = { presetId: 'standard', presetScope: 'builtin-meta' }
  f.sessions.push({ id: 's', workspaceId: 'ws', presetReference: source })
  await f.call('setDefaultPresetReference', 'demo', source)
  let revision = 4, active = true, writes = 0
  const context = { ...f.context, presetBindings: {
    read: () => ({ reference: f.sessions[0]!.presetReference, revision, active }),
    write: async (_kind: 'session' | 'automation', _id: string, _slug: string, reference: PresetReference | undefined, expectedRevision: number) => {
      if (active || expectedRevision !== revision) throw new Error('REVISION_CONFLICT')
      writes++; f.sessions[0]!.presetReference = reference!; return ++revision
    },
  } }
  const call = (...args: unknown[]) => executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, replacement, ...args])
  await expect(call()).rejects.toThrow('活跃'); expect(writes).toBe(0)
  active = false
  await expect(call({ expectedRevisions: { sessions: { s: 3 } } })).rejects.toThrow('REVISION_CONFLICT'); expect(writes).toBe(0)
  expect(await call({ expectedRevisions: { sessions: { s: 4 } } })).toMatchObject({ reboundDefaults: 1, reboundSessions: 1, reboundAutomations: 0, scopeDisabled: true })
  expect(revision).toBe(5); expect(f.sessions[0]!.presetReference).toEqual(replacement)
  expect(JSON.parse(readFileSync(join(f.directory, 'agent-presets.json'), 'utf8'))).toMatchObject({ defaultPresetReference: replacement, disabledGlobalPresetIds: ['global'] })
})

test('rebind mid-flight failure compensates prior CAS writes without disabling source', async () => {
  const f = fixture(); f.global([entity('global')]); f.local([])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  for (const id of ['a', 'b']) f.sessions.push({ id, workspaceId: 'ws', presetReference: source })
  const revisions: Record<string, number> = { a: 1, b: 2 }, calls: string[] = []
  const context = { ...f.context, presetBindings: {
    read: (_kind: 'session' | 'automation', id: string) => ({ reference: f.sessions.find(s => s.id === id)!.presetReference, revision: revisions[id]!, active: false }),
    write: async (_kind: 'session' | 'automation', id: string, _slug: string, reference: PresetReference | undefined, expectedRevision: number) => {
      calls.push(`${id}:${expectedRevision}`)
      if (id === 'b') throw new Error('automation fixture write failed')
      if (expectedRevision !== revisions[id]) throw new Error('REVISION_CONFLICT')
      f.sessions.find(s => s.id === id)!.presetReference = reference!; return ++revisions[id]!
    },
  } }
  await expect(executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, { presetId: 'standard', presetScope: 'builtin-meta' }])).rejects.toThrow('fixture write failed')
  expect(calls).toEqual(['a:1', 'b:2', 'a:2'])
  expect(f.sessions.every(s => s.presetReference.presetId === 'global')).toBe(true)
  expect(JSON.parse(readFileSync(join(f.root, 'agent-presets.json'), 'utf8')).workspaceScopes).toBeUndefined()
})

test('disabled workspace presets can be edited and copied without re-enabling them', async () => {
  const f = fixture(); f.local([entity('custom', { version: '1.2.3' })], { disabledWorkspacePresetIds: ['custom'] })
  expect(await f.call('updateAgentPreset', 'demo', 'custom', { name: 'edited', expectedVersion: '1.2.3' })).toMatchObject({ name: 'edited', version: '1.2.4' })
  expect(await f.call('copyAgentPreset', 'demo', 'custom')).toMatchObject({ version: '1.0.0' })
  expect(JSON.parse(readFileSync(join(f.directory, 'agent-presets.json'), 'utf8')).disabledWorkspacePresetIds).toEqual(['custom'])
})

test('runtime legacy ID-only references reject same ID across scopes instead of choosing builtin', async () => {
  const { resolveCorePreset } = await import('./preset-resources')
  const f = fixture(); f.local([entity('code')]); f.global([entity('code')])
  expect(() => resolveCorePreset(f.context.config, { id: 's', workspaceId: 'ws', presetId: 'code', title: 'test', createdAt: 0, updatedAt: 0 }, f.context.workspaces.list()[0])).toThrow('作用域')
})

test('scoped base detach freezes content and preserves historical opaque version lineage', async () => {
  const f = fixture(); f.local([entity('base', { disabledTools: ['Write'] }), entity('custom', { basePresetReference: ref('base'), version: 'legacy-release' })])
  const detached = await f.call('updateAgentPreset', 'demo', 'custom', { basePresetReference: null, expectedVersion: 'legacy-release' }) as AgentPreset
  expect(detached).toMatchObject({ disabledTools: ['Write'], version: 'legacy-release.1' })
  expect(detached.basePresetReference).toBeUndefined()
  await f.call('deleteAgentPreset', 'demo', 'base')
  const payload = JSON.parse(await f.call('exportAgentPresets', 'demo', [ref()]) as string)
  expect(payload.presets[0].disabledTools).toEqual(['Write'])
})

test('legacy full-form update keeps the scoped base line; switching or explicit detach rewires exactly one base', async () => {
  const f = fixture(); f.local([entity('base', { disabledTools: ['Write'] }), entity('custom', { basePresetReference: ref('base') })])
  // 旧客户端（界面）总是发全量字段，basePresetId:null 不能把已存在的 scoped 基座拆掉。
  const kept = await f.call('updateAgentPreset', 'demo', 'custom', { name: 'renamed', description: '', basePresetId: null }) as AgentPreset
  expect(kept.basePresetReference).toEqual(ref('base'))
  expect(kept.basePresetId).toBeUndefined()
  // 切到内置基座：只留 basePresetId，旧 scoped 基座必须清掉。
  const switched = await f.call('updateAgentPreset', 'demo', 'custom', { name: 'renamed', description: '', basePresetId: 'code' }) as AgentPreset
  expect(switched.basePresetId).toBe('code')
  expect(switched.basePresetReference).toBeUndefined()
  // 再切回作用域基座：反向清理，不会两条线同时存在。
  const back = await f.call('updateAgentPreset', 'demo', 'custom', { name: 'renamed', description: '', basePresetReference: ref('base') }) as AgentPreset
  expect(back.basePresetReference).toEqual(ref('base'))
  expect(back.basePresetId).toBeUndefined()
  // 显式 null 仍然表示脱离并冻结。
  const detached = await f.call('updateAgentPreset', 'demo', 'custom', { name: 'renamed', description: '', basePresetReference: null }) as AgentPreset
  expect(detached.basePresetReference).toBeUndefined(); expect(detached.basePresetId).toBeUndefined()
  expect(detached.disabledTools).toEqual(['Write'])
})

test('promotion keeps builtin and global base lines and only flattens workspace bases', async () => {
  const f = fixture()
  f.global([entity('gbase', { disabledTools: ['Edit'] })])
  f.local([
    entity('wbase', { disabledTools: ['Write'] }),
    entity('from-builtin', { basePresetId: 'code' }),
    entity('from-global', { basePresetReference: { presetId: 'gbase', presetScope: 'user-global' } }),
    entity('from-workspace', { basePresetReference: ref('wbase') }),
  ])
  const builtin = await f.call('promoteWorkspacePresetToGlobal', 'demo', 'from-builtin', ['demo'], false) as AgentPreset
  expect(builtin).toMatchObject({ scope: 'user-global', basePresetId: 'code' })
  expect(builtin.basePresetReference).toBeUndefined()
  const global = await f.call('promoteWorkspacePresetToGlobal', 'demo', 'from-global', ['demo'], false) as AgentPreset
  expect(global.basePresetReference).toEqual({ presetId: 'gbase', presetScope: 'user-global' })
  expect(global.basePresetId).toBeUndefined()
  const workspace = await f.call('promoteWorkspacePresetToGlobal', 'demo', 'from-workspace', ['demo'], false) as AgentPreset
  expect(workspace.basePresetReference).toBeUndefined(); expect(workspace.basePresetId).toBeUndefined()
  expect(workspace.disabledTools).toEqual(['Write'])
  // 保留下来的线仍然可解析：内置/全局基座都能合并进生效配置。
  const listed = await f.call('listGlobalAgentPresets') as AgentPreset[]
  expect(listed.find(item => item.id === builtin.id)?.basePresetId).toBe('code')
  expect(listed.find(item => item.id === global.id)?.basePresetReference).toEqual({ presetId: 'gbase', presetScope: 'user-global' })
})

test('promotion rejects a kept base line that no longer resolves in global scope', async () => {
  const f = fixture()
  f.global([])
  f.local([entity('orphan', { basePresetReference: { presetId: 'gone', presetScope: 'user-global' } })])
  await expect(f.call('promoteWorkspacePresetToGlobal', 'demo', 'orphan', ['demo'], false)).rejects.toThrow('gone')
  expect(JSON.parse(readFileSync(join(f.root, 'agent-presets.json'), 'utf8')).presets).toEqual([])
})

test('rebind covers automation revisions and replacement scope/availability before writes', async () => {
  const f = fixture(); f.local([entity('off')], { disabledWorkspacePresetIds: ['off'] }); f.global([entity('global')])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  const automation = { id: 'auto', workspaceId: 'ws', presetReference: source }
  let revision = 2
  const context = { ...f.context, automations: { list: () => [automation] }, presetBindings: {
    read: () => ({ reference: automation.presetReference, revision, active: false }),
    write: async (kind: 'session' | 'automation', id: string, _slug: string, reference: PresetReference | undefined, expectedRevision: number) => {
      expect(kind).toBe('automation'); expect(id).toBe('auto'); expect(expectedRevision).toBe(revision)
      automation.presetReference = reference!; return ++revision
    },
  } }
  await expect(executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, ref('off')])).rejects.toThrow('禁用')
  await expect(executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, { ...ref(), workspaceSlug: 'other' }])).rejects.toThrow('工作区')
  expect(await executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, { presetId: 'standard', presetScope: 'builtin-meta' }, { expectedRevisions: { automations: { auto: 2 } } }])).toMatchObject({ reboundAutomations: 1, reboundSessions: 0, scopeDisabled: true })
})

test('partial scope persistence failure restores global/workspace config before reverse binding CAS', async () => {
  const { spyOn } = await import('bun:test')
  const fsPromises = await import('node:fs/promises')
  const { resolveAgentPresetReference } = await import('@profer/shared')
  const { corePresetStore } = await import('./preset-resources')
  const f = fixture(); f.local([]); f.global([entity('global')])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  const replacement: PresetReference = { presetId: 'standard', presetScope: 'builtin-meta' }
  f.sessions.push({ id: 's', workspaceId: 'ws', presetReference: source })
  const globalFile = join(f.root, 'agent-presets.json'), workspaceFile = join(f.directory, 'agent-presets.json')
  const beforeGlobal = readFileSync(globalFile, 'utf8'), beforeWorkspace = readFileSync(workspaceFile, 'utf8')
  let revision = 1, injected = false
  const writes: string[] = []
  const context = { ...f.context, presetBindings: {
    read: () => ({ reference: f.sessions[0]!.presetReference, revision, active: false }),
    write: async (_kind: 'session' | 'automation', _id: string, _slug: string, reference: PresetReference | undefined, expectedRevision: number) => {
      if (expectedRevision !== revision) throw new Error('REVISION_CONFLICT')
      resolveAgentPresetReference(reference!, 'demo', corePresetStore(f.context.config, f.context.workspaces.list()[0]))
      writes.push(`${reference!.presetId}:${expectedRevision}`)
      f.sessions[0]!.presetReference = reference!; return ++revision
    },
  } }
  const rename = fsPromises.rename
  const fault = spyOn(fsPromises, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
    if (!injected && String(args[1]) === workspaceFile && JSON.parse(readFileSync(globalFile, 'utf8')).workspaceScopes?.global?.length === 0) {
      injected = true
      throw new Error('fixture workspace rename failed after scope persisted')
    }
    return rename(...args)
  })
  try {
    const result = await executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, replacement]).then(() => undefined, error => error)
    expect(injected).toBe(true)
    expect(result).toBeInstanceOf(Error)
    // Successful compensation preserves the original failure rather than AggregateError.
    expect(result).not.toBeInstanceOf(AggregateError)
    expect(result.message).toContain('fixture workspace rename failed after scope persisted')
    expect(writes).toEqual(['standard:1', 'global:2'])
    expect(f.sessions[0]!.presetReference).toEqual(source)
    expect(revision).toBe(3)
    expect(readFileSync(globalFile, 'utf8')).toBe(beforeGlobal)
    expect(readFileSync(workspaceFile, 'utf8')).toBe(beforeWorkspace)
  } finally { fault.mockRestore() }
})

test('rebind compensation prefers runtime snapshot restore closure with the committed CAS revision', async () => {
  const f = fixture(); f.local([]); f.global([entity('global')])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  const replacement: PresetReference = { presetId: 'standard', presetScope: 'builtin-meta' }
  for (const id of ['a', 'b']) f.sessions.push({ id, workspaceId: 'ws', presetReference: source })
  // A non-consecutive write revision proves domain forwards the authoritative returned revision.
  let revision = 2
  let permissionMode = 'plan', permissionModeSource = 'user'
  const calls: string[] = []
  const context = { ...f.context, presetBindings: {
    read: (_kind: 'session' | 'automation', id: string) => {
      const original = structuredClone(f.sessions.find(s => s.id === id)!.presetReference)
      const mode = permissionMode, modeSource = permissionModeSource
      return {
        reference: original, revision: id === 'a' ? revision : 3, active: false,
        restore: async (expectedRevision: number) => {
          calls.push(`restore:${id}:${expectedRevision}`)
          if (id !== 'a' || expectedRevision !== revision) throw new Error('REVISION_CONFLICT')
          f.sessions.find(s => s.id === id)!.presetReference = original
          permissionMode = mode; permissionModeSource = modeSource
          return ++revision
        },
      }
    },
    write: async (_kind: 'session' | 'automation', id: string, _slug: string, reference: PresetReference | undefined, expectedRevision: number) => {
      calls.push(`write:${id}:${expectedRevision}`)
      if (id === 'b') throw new Error('fixture second binding failed')
      if (expectedRevision !== revision) throw new Error('REVISION_CONFLICT')
      f.sessions.find(s => s.id === id)!.presetReference = reference!
      permissionMode = 'bypassPermissions'; permissionModeSource = 'preset'
      revision += 5
      return revision
    },
  } }
  await expect(executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, replacement])).rejects.toThrow('fixture second binding failed')
  expect(calls).toEqual(['write:a:2', 'write:b:3', 'restore:a:7'])
  expect(f.sessions.every(s => s.presetReference.presetId === 'global')).toBe(true)
  expect(permissionMode).toBe('plan'); expect(permissionModeSource).toBe('user')
  expect(revision).toBe(8)
})

test('management promotes a disabled directory preset without enabling its runtime source', async () => {
  const { existsSync } = await import('node:fs')
  const { resolveCorePreset } = await import('./preset-resources')
  const f = fixture(), dir = join(f.directory, 'presets')
  mkdirSync(dir)
  writeFileSync(join(dir, '_config.json'), JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard', future: { keep: true }, disabledWorkspacePresetIds: ['directory-source'] }))
  writeFileSync(join(dir, 'directory-source.json'), JSON.stringify({ schema: 'profer.preset/1', preset: entity('directory-source', { version: '2', disabledTools: ['Write'] }) }))
  const sourceSession = { id: 's', title: 'fixture', createdAt: 0, updatedAt: 0, workspaceId: 'ws', presetReference: ref('directory-source') }
  expect(() => resolveCorePreset(f.context.config, sourceSession, f.context.workspaces.list()[0])).toThrow('禁用')
  const promoted = await f.call('promoteWorkspacePresetToGlobal', 'demo', 'directory-source', ['demo'], false) as AgentPreset
  expect(promoted).toMatchObject({ scope: 'user-global', version: '1.0.0', disabledTools: ['Write'] })
  expect(existsSync(join(dir, 'directory-source.json'))).toBe(false)
  expect(JSON.parse(readFileSync(join(dir, '_config.json'), 'utf8'))).toMatchObject({ future: { keep: true }, disabledWorkspacePresetIds: [] })
  expect((await f.call('listGlobalAgentPresets') as AgentPreset[]).find(p => p.id === promoted.id)).toMatchObject({ disabledTools: ['Write'] })
})

test('ordinary global disable rejects owned session, automation and derived-base references without changing either config', async () => {
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  for (const kind of ['session', 'automation', 'base'] as const) {
    const f = fixture(); f.global([entity('global')]); f.local(kind === 'base' ? [entity('child', { basePresetReference: source })] : [])
    if (kind === 'session') f.sessions.push({ id: 's', workspaceId: 'ws', presetReference: source })
    const context = kind === 'automation' ? { ...f.context, automations: { list: () => [{ id: 'auto', workspaceId: 'ws', presetReference: source }] } } : f.context
    const files = [join(f.root, 'agent-presets.json'), join(f.directory, 'agent-presets.json')]
    const before = files.map(file => readFileSync(file, 'utf8'))
    await expect(executeCorePresetOperation(context, 'disableGlobalPresetInWorkspace', ['demo', source])).rejects.toThrow('引用')
    expect(files.map(file => readFileSync(file, 'utf8'))).toEqual(before)
  }
})

test('legacy workspace default uses the same unique identity for management and runtime; unsafe defaults never fallback', async () => {
  const { resolveCorePreset } = await import('./preset-resources')
  const f = fixture(); f.global([])
  const resolve = () => resolveCorePreset(f.context.config, { id: 's', title: 'fixture', workspaceId: 'ws', createdAt: 0, updatedAt: 0 }, f.context.workspaces.list()[0])
  f.local([entity('focus', { version: '2' })], { defaultPresetId: 'focus' })
  expect(await f.call('getDefaultPresetId', 'demo')).toBe('focus')
  expect(resolve().reference).toEqual({ presetId: 'focus', presetScope: 'workspace', workspaceSlug: 'demo' })
  f.global([entity('focus')])
  await expect(f.call('getDefaultPresetId', 'demo')).rejects.toThrow('作用域')
  expect(resolve).toThrow('作用域')
  f.global([])
  f.local([entity('focus')], { defaultPresetId: 'focus', disabledWorkspacePresetIds: ['focus'] })
  await expect(f.call('getDefaultPresetId', 'demo')).rejects.toThrow()
  expect(resolve).toThrow()
  f.local([entity('focus', { version: '2' })], { defaultPresetId: 'focus', defaultPresetReference: { ...ref('focus'), presetVersion: '1' } })
  await expect(f.call('getDefaultPresetId', 'demo')).rejects.toThrow('版本')
  expect(resolve).toThrow('版本')
  // 显式清空默认不等于没有预设：按「内置 → 全局 → 工作区」顺序取首个可用预设，不能把新建会话打死。
  f.local([entity('focus')], { defaultPresetId: '', defaultPresetExplicitlyCleared: true })
  expect(await f.call('getDefaultPresetId', 'demo')).toBe('')
  expect(resolve().reference).toEqual({ presetId: 'standard', presetScope: 'builtin-meta' })
  // 连一个可用预设都没有时才要求用户先配置。
  f.local([], { defaultPresetId: '', defaultPresetExplicitlyCleared: true, disabledGlobalPresetIds: ['standard', 'code', 'minimal'] })
  expect(resolve).toThrow('没有可用预设')
})


test('legacy default resolves unique global/builtin and rejects missing or disabled global identity', async () => {
  const { resolveCorePreset } = await import('./preset-resources')
  const f = fixture(); f.global([entity('global')])
  const resolve = () => resolveCorePreset(f.context.config, { id: 's', title: 'fixture', workspaceId: 'ws', createdAt: 0, updatedAt: 0 }, f.context.workspaces.list()[0])
  f.local([], { defaultPresetId: 'global' })
  expect(await f.call('getDefaultPresetId', 'demo')).toBe('global')
  expect(resolve().reference).toEqual({ presetId: 'global', presetScope: 'user-global' })
  f.local([], { defaultPresetId: 'code' })
  expect(await f.call('getDefaultPresetId', 'demo')).toBe('code')
  expect(resolve().reference).toEqual({ presetId: 'code', presetScope: 'builtin-meta' })
  f.local([], { defaultPresetId: 'unknown' })
  await expect(f.call('getDefaultPresetId', 'demo')).rejects.toThrow('不存在')
  expect(resolve).toThrow('不存在')
  f.local([], { defaultPresetId: 'global', disabledGlobalPresetIds: ['global'] })
  await expect(f.call('getDefaultPresetId', 'demo')).rejects.toThrow()
  expect(resolve).toThrow()
})

for (const operation of ['disableGlobalPresetInWorkspace', 'rebindAndDisableGlobalPresetScope'] as const) {
  for (const concurrent of ['create-session', 'ordinary-rebind', 'create-automation', 'run-admission'] as const) {
    test(`${operation} postcommit audit preserves concurrent ${concurrent} rather than leaving a dangling source`, async () => {
      const { spyOn } = await import('bun:test')
      const fs = await import('node:fs/promises')
      const { createCoreAgentRuntime } = await import('./runtime')
      const { resolveCorePreset } = await import('./preset-resources')
      const f = fixture()
      const runtime = createCoreAgentRuntime({ ...f.context.config, mockAgent: true,
        channels: [{ id: 'fixture', name: 'fixture', provider: 'anthropic', apiKey: 'unused' }] })
      const workspace = runtime.workspaces.createManaged('Concurrent audit')
      const source: PresetReference = { presetId: 'global-source', presetScope: 'user-global' }
      const replacement: PresetReference = { presetId: 'code', presetScope: 'builtin-meta' }
      f.global([entity(source.presetId)])
      const original = operation === 'rebindAndDisableGlobalPresetScope'
        ? runtime.sessions.create({ title: 'original', runtime: 'pi', workspaceId: workspace.id, channelId: 'fixture', presetReference: source }) : undefined
      const target = runtime.sessions.create({ title: 'concurrent target', runtime: 'pi', workspaceId: workspace.id, channelId: 'fixture', presetReference: replacement })
      const originalRevision = original?.revision ?? 0
      let admitted: ReturnType<typeof runtime.coordinator.run> | undefined
      let arrived!: () => void, release!: () => void
      const atRename = new Promise<void>(resolve => { arrived = resolve })
      const resumeRename = new Promise<void>(resolve => { release = resolve })
      const globalFile = join(f.root, 'agent-presets.json'), rename = fs.rename
      let gated = false
      const gate = spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
        if (!gated && String(args[1]) === globalFile) { gated = true; arrived(); await resumeRename }
        return rename(...args)
      })
      try {
        const pending = runtime.resourceOperation({ operation, args: [workspace.slug, source, ...(operation === 'rebindAndDisableGlobalPresetScope' ? [replacement] : [])] })
          .then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
        await atRename
        let concurrentSession = target
        let automationId: string | undefined
        if (concurrent === 'create-session') {
          concurrentSession = runtime.sessions.create({ title: 'new concurrent', runtime: 'pi', workspaceId: workspace.id, channelId: 'fixture', presetReference: source })
        } else if (concurrent === 'create-automation') {
          automationId = runtime.automations.create({ name: 'new concurrent', prompt: 'fixture', active: false, scheduleType: 'interval', intervalMinutes: 10,
            workspaceId: workspace.id, channelId: 'fixture', agentRuntime: 'pi', presetReference: source }).id
        } else {
          concurrentSession = await runtime.updateSessionMeta(target.id, { presetReference: source }, target.revision ?? 0)
          if (concurrent === 'run-admission') admitted = runtime.coordinator.run(runtime.createQuery(concurrentSession, 'offline concurrent fixture'))
        }
        const concurrentRevision = concurrentSession.revision ?? 0
        release()
        const outcome = await pending
        expect(outcome.error).toBeInstanceOf(Error)
        expect(outcome.error.message).toContain('REVISION_CONFLICT')
        if (automationId) {
          const task = runtime.automations.list().find(item => item.id === automationId)!
          expect(task.presetReference).toEqual(source)
          expect(resolveCorePreset(f.context.config, { id: 'audit', title: 'audit', createdAt: 0, updatedAt: 0, workspaceId: workspace.id, presetReference: task.presetReference }, workspace).preset.id).toBe(source.presetId)
        } else {
          const persisted = runtime.sessions.getMeta(concurrentSession.id)!
          expect(persisted.presetReference).toEqual(source)
          // An admitted run can legitimately advance its own revision, but rollback must not rewrite it.
          if (concurrent === 'run-admission') expect(persisted.revision ?? 0).toBeGreaterThanOrEqual(concurrentRevision)
          else expect(persisted.revision ?? 0).toBe(concurrentRevision)
          expect(resolveCorePreset(f.context.config, persisted, workspace).preset.id).toBe(source.presetId)
        }
        if (original) {
          const restored = runtime.sessions.getMeta(original.id)!
          expect(restored.presetReference).toEqual(source)
          expect(restored.revision ?? 0).toBeGreaterThan(originalRevision)
        }
      } finally {
        release(); gate.mockRestore()
        if (admitted) await runtime.coordinator.stopAndWait(target.id)
        await runtime.shutdown()
      }
    }, 10_000)
  }
}

test('first binding failure before config writes preserves external directory preset additions/edits and global additions', async () => {
  const { existsSync } = await import('node:fs')
  const f = fixture(), dir = join(f.directory, 'presets'); mkdirSync(dir)
  const metadata = join(dir, '_config.json'), existing = join(dir, 'existing.json'), added = join(dir, 'added.json'), globalFile = join(f.root, 'agent-presets.json')
  const wrap = (value: unknown) => JSON.stringify({ schema: 'profer.preset/1', preset: value })
  writeFileSync(metadata, JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard' }))
  writeFileSync(existing, wrap(entity('existing'))); f.global([entity('global')])
  const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
  f.sessions.push({ id: 's', workspaceId: 'ws', presetReference: source })
  let externalGlobal = ''
  const context = { ...f.context, presetBindings: {
    read: () => ({ reference: source, revision: 1, active: false }),
    write: async () => {
      writeFileSync(existing, wrap(entity('existing', { name: 'External edit' })))
      writeFileSync(added, wrap(entity('added')))
      externalGlobal = JSON.stringify({ version: 1, presets: [entity('global'), entity('external-global')] })
      writeFileSync(globalFile, externalGlobal)
      throw new Error('fixture first binding failed before config write')
    },
  } }
  await expect(executeCorePresetOperation(context, 'rebindAndDisableGlobalPresetScope', ['demo', source, { presetId: 'code', presetScope: 'builtin-meta' }])).rejects.toThrow('fixture first binding failed')
  expect(existsSync(added)).toBe(true)
  expect(JSON.parse(readFileSync(existing, 'utf8')).preset.name).toBe('External edit')
  expect(readFileSync(globalFile, 'utf8')).toBe(externalGlobal)
})

for (const operation of ['disableGlobalPresetInWorkspace', 'rebindAndDisableGlobalPresetScope'] as const) {
  test(`${operation} preserves external postcommit config edits and reports compensation conflict`, async () => {
    const { spyOn } = await import('bun:test')
    const fs = await import('node:fs/promises')
    const f = fixture(), dir = join(f.directory, 'presets'); mkdirSync(dir)
    const metadata = join(dir, '_config.json'), existing = join(dir, 'existing.json'), added = join(dir, 'added.json'), globalFile = join(f.root, 'agent-presets.json')
    const wrap = (value: unknown) => JSON.stringify({ schema: 'profer.preset/1', preset: value })
    writeFileSync(metadata, JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard' }))
    writeFileSync(existing, wrap(entity('existing'))); f.global([entity('global')])
    const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
    let externalGlobal = '', externalMetadata = '', injected = false
    const rename = fs.rename
    const fault = spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
      if (!injected && String(args[1]) === metadata) {
        injected = true
        externalGlobal = JSON.stringify({ ...JSON.parse(readFileSync(globalFile, 'utf8')), external: 'keep global', presets: [entity('global'), entity('external-global')] })
        externalMetadata = JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard', external: 'keep workspace' })
        writeFileSync(globalFile, externalGlobal); writeFileSync(metadata, externalMetadata)
        writeFileSync(existing, wrap(entity('existing', { name: 'External edit' }))); writeFileSync(added, wrap(entity('added')))
        throw new Error('fixture workspace commit failed after external edit')
      }
      return rename(...args)
    })
    try {
      const failure = await executeCorePresetOperation(f.context, operation, ['demo', source]).then(() => undefined, error => error)
      expect(injected).toBe(true)
      expect(failure).toBeInstanceOf(AggregateError)
      expect(failure.errors.some((error: Error) => error.message.includes('REVISION_CONFLICT'))).toBe(true)
      expect(readFileSync(globalFile, 'utf8')).toBe(externalGlobal)
      expect(readFileSync(metadata, 'utf8')).toBe(externalMetadata)
      expect(readFileSync(existing, 'utf8')).toBe(wrap(entity('existing', { name: 'External edit' })))
      expect(readFileSync(added, 'utf8')).toBe(wrap(entity('added')))
    } finally { fault.mockRestore() }
  })
}

for (const conflict of [false, true]) {
  test(`committed scope journal ${conflict ? 'detects external config edits' : 'restores scope only'} without touching external preset entities`, async () => {
    const { spyOn } = await import('bun:test')
    const fs = await import('node:fs/promises')
    const f = fixture(), dir = join(f.directory, 'presets'); mkdirSync(dir)
    const metadata = join(dir, '_config.json'), existing = join(dir, 'existing.json'), added = join(dir, 'added.json'), globalFile = join(f.root, 'agent-presets.json')
    const wrap = (value: unknown) => JSON.stringify({ schema: 'profer.preset/1', preset: value })
    writeFileSync(metadata, JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard' }))
    writeFileSync(existing, wrap(entity('existing'))); f.global([entity('global')])
    const beforeGlobal = readFileSync(globalFile, 'utf8'), beforeMetadata = readFileSync(metadata, 'utf8')
    const source: PresetReference = { presetId: 'global', presetScope: 'user-global' }
    let externalGlobal = '', externalMetadata = '', injected = false
    const rename = fs.rename
    const fault = spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
      await rename(...args)
      if (!injected && String(args[1]) === metadata) {
        injected = true
        writeFileSync(existing, wrap(entity('existing', { name: 'External edit' }))); writeFileSync(added, wrap(entity('added')))
        if (conflict) {
          externalGlobal = JSON.stringify({ ...JSON.parse(readFileSync(globalFile, 'utf8')), external: 'keep committed global' })
          externalMetadata = JSON.stringify({ ...JSON.parse(readFileSync(metadata, 'utf8')), external: 'keep committed workspace' })
          writeFileSync(globalFile, externalGlobal); writeFileSync(metadata, externalMetadata)
        }
        // Commit succeeds; final post-audit must detect this new reference, then compensate.
        f.sessions.push({ id: 'concurrent', workspaceId: 'ws', presetReference: source })
      }
    })
    try {
      const failure = await executeCorePresetOperation(f.context, 'disableGlobalPresetInWorkspace', ['demo', source]).then(() => undefined, error => error)
      expect(injected).toBe(true)
      expect(failure).toBeInstanceOf(conflict ? AggregateError : Error)
      if (!conflict) expect(failure).not.toBeInstanceOf(AggregateError)
      expect(failure.message).toContain(conflict ? '恢复失败' : 'REVISION_CONFLICT')
      expect(readFileSync(globalFile, 'utf8')).toBe(conflict ? externalGlobal : beforeGlobal)
      expect(readFileSync(metadata, 'utf8')).toBe(conflict ? externalMetadata : beforeMetadata)
      expect(readFileSync(existing, 'utf8')).toBe(wrap(entity('existing', { name: 'External edit' })))
      expect(readFileSync(added, 'utf8')).toBe(wrap(entity('added')))
      expect(f.sessions[0]!.presetReference).toEqual(source)
    } finally { fault.mockRestore() }
  })
}

for (const operation of ['disableGlobalPresetInWorkspace', 'rebindAndDisableGlobalPresetScope']) {
  for (const layout of ['directory', 'legacy', 'missing'] as const) {
    test(`${operation} rejects stale first ${layout} metadata write and restores only committed global config`, async () => {
      const { spyOn } = await import('bun:test')
      const fs = await import('node:fs/promises')
      const f = fixture()
      const workspace = f.context.workspaces.list()[0]!
      workspace.storageMode = 'project'; workspace.rootPath = f.directory
      const directory = join(f.directory, '.profer'), dir = join(directory, 'presets')
      mkdirSync(layout === 'directory' ? dir : directory, { recursive: true })
      const metadataPath = layout === 'directory' ? join(dir, '_config.json') : join(directory, 'agent-presets.json')
      if (layout !== 'missing') writeFileSync(metadataPath, JSON.stringify(layout === 'directory'
        ? { schema: 'profer.presets/1', defaultPresetId: 'standard' }
        : { presets: [], defaultPresetId: 'standard' }))
      f.global([entity('global')])
      const globalPath = join(f.root, 'agent-presets.json'), beforeGlobal = readFileSync(globalPath, 'utf8')
      const external = ` { "${layout === 'directory' ? 'schema' : 'presets'}": ${layout === 'directory' ? '"profer.presets/1"' : '[]'}, "defaultPresetId": "code", "external": "should remain" }\n`
      let injected = false
      const renames: string[] = [], rename = fs.rename
      const fault = spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
        await rename(...args)
        renames.push(String(args[1]))
        if (!injected && String(args[1]) === globalPath) {
          injected = true
          // Completed before workspace journal.write starts, not a read/rename race.
          writeFileSync(metadataPath, external)
        }
      })
      try {
        const failure = await executeCorePresetOperation(f.context, operation, ['demo', { presetId: 'global', presetScope: 'user-global' }]).then(() => undefined, error => error)
        expect(injected).toBe(true)
        expect(failure).toBeInstanceOf(Error)
        expect(failure?.message).toContain('REVISION_CONFLICT')
        expect(readFileSync(metadataPath, 'utf8')).toBe(external)
        expect(readFileSync(globalPath, 'utf8')).toBe(beforeGlobal)
        expect(renames).toEqual([globalPath, globalPath])
      } finally { fault.mockRestore() }
    })
  }
}
