import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCorePreset } from './preset-resources'
import { createCoreAgentRuntime } from './runtime'

// 真实故障复现：历史账本只列了旧工作区，新工作区新建会话报「已解除当前工作区生效范围: standard」。
test('账本里残留的内置标准条目不再把新工作区排除在建会话之外', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-preset-ledger-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }
  const runtime = createCoreAgentRuntime(config)
  try {
    await writeFile(join(root, 'agent-presets.json'), JSON.stringify({
      version: 1, presets: [], workspaceScopes: { standard: ['old-workspace'] },
    }))
    const workspace = runtime.workspaces.createManaged('new workspace')
    const session = runtime.sessions.create({ title: 'draft', runtime: 'pi', workspaceId: workspace.id })
    // 隐式默认与显式内置引用都必须解析成功，且不受账本名单影响。
    expect(resolveCorePreset(config, runtime.sessions.getMeta(session.id)!, workspace).preset.id).toBe('standard')
    expect(resolveCorePreset(config, { ...runtime.sessions.getMeta(session.id)!, presetReference: { presetId: 'standard', presetScope: 'builtin-meta' } }, workspace).preset.id).toBe('standard')
    // 显式禁用仍然生效（这才是内置预设唯一正确的关闭方式）。
    await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [], disabledGlobalPresetIds: ['standard'] }))
    expect(() => resolveCorePreset(config, runtime.sessions.getMeta(session.id)!, workspace)).toThrow()
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

// 不访问当前用户配置；只使用每例创建的Core fixture。
test('Core严格预设解析隔离作用域、版本、继承与禁用项', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-presets-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('preset fixture')
    const directory = join(config.workspaceRoot, workspace.slug)
    const preset = { id: 'fixture-preset', name: 'fixture', description: 'fixture', version: '1', createdAt: 0, updatedAt: 0,
      basePresetId: 'code', permissionMode: 'plan', disabledTools: ['Write'], skillSlugs: [], mcpServerNames: [] }
    await writeFile(join(directory, 'agent-presets.json'), JSON.stringify({ presets: [preset], defaultPresetId: 'standard' }))
    const created = runtime.sessions.create({ title: 'preset', runtime: 'pi', workspaceId: workspace.id, permissionMode: 'bypassPermissions',
      presetReference: { presetId: preset.id, presetScope: 'workspace', workspaceSlug: workspace.slug, presetVersion: '1' } })
    // Simulate persisted history from before a workspace rename, not a new cross-workspace request.
    runtime.sessions.updateMeta(created.id, { presetReference: { ...created.presetReference!, workspaceSlug: 'old-workspace' } })
    const session = runtime.sessions.getMeta(created.id)!
    const resolved = resolveCorePreset(config, session, workspace)
    expect(resolved.policy.permissionMode).toBe('plan')
    const manual = await runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' })
    expect(manual).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
    expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
    expect(resolveCorePreset(config, manual, workspace).policy.permissionMode).toBe('bypassPermissions')
    expect(resolved.policy.disabledTools).toContain('Write')
    expect(resolved.policy.disabledToolGroups).toContain('browser')
    expect(resolved.policy.allowedSkillSlugs).toEqual([])
    expect(resolved.policy.allowedMcpServerNames).toEqual([])
    expect(() => resolveCorePreset(config, { ...session, presetReference: { ...session.presetReference!, presetVersion: 'old' } }, workspace)).toThrow('版本已变化')
    expect(() => resolveCorePreset(config, { ...session, presetReference: undefined, presetId: 'missing' }, workspace)).toThrow('Core预设不存在')
    expect(() => resolveCorePreset(config, { ...session, presetReference: { presetId: 'standard', presetScope: 'builtin-meta', workspaceSlug: workspace.slug } }, workspace)).toThrow('全局预设引用不得携带')
    await writeFile(join(directory, 'agent-presets.json'), JSON.stringify({ presets: [preset], disabledWorkspacePresetIds: [preset.id] }))
    expect(() => resolveCorePreset(config, session, workspace)).toThrow('预设不存在')
    await mkdir(join(directory, 'presets'))
    await writeFile(join(directory, 'presets', '_config.json'), JSON.stringify({ schema: 'profer.presets/1', defaultPresetId: 'standard' }))
    await writeFile(join(directory, 'presets', `${preset.id}.json`), JSON.stringify({ ...preset, schema: 'profer.preset/1' }))
    expect(resolveCorePreset(config, session, workspace).preset.id).toBe(preset.id)
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('legacy bare IDs remain ambiguous when the colliding workspace entity is disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-disabled-identity-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('Disabled identity')
    const preset = { id: 'standard', name: 'Local standard', description: '', version: '1.0.0', createdAt: 1, updatedAt: 1 }
    await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [preset], disabledWorkspacePresetIds: ['standard'] }))
    const session = { id: 'history', title: 'history', createdAt: 1, updatedAt: 1, workspaceId: workspace.id, presetId: 'standard' }
    expect(() => resolveCorePreset(config, session, workspace)).toThrow('多个作用域')
    expect(() => runtime.sessions.create({ title: 'No guessing', workspaceId: workspace.id, presetId: 'standard' })).toThrow('多个作用域')
    expect(resolveCorePreset(config, { ...session, presetReference: { presetId: 'standard', presetScope: 'builtin-meta' } }, workspace).reference.presetScope).toBe('builtin-meta')
    expect(() => resolveCorePreset(config, { ...session, presetReference: { presetId: 'standard', presetScope: 'workspace', workspaceSlug: workspace.slug } }, workspace)).toThrow('禁用')
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('Core无法取得原预设时在provider前失败，不创建默认替代运行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-preset-missing-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true })
  try {
    const workspace = runtime.workspaces.createManaged('missing-preset')
    const session = runtime.sessions.create({ title: 'missing', runtime: 'pi', workspaceId: workspace.id })
    runtime.sessions.updateMeta(session.id, { presetReference: { presetId: 'not-on-core', presetScope: 'user-global' } })
    const handle = runtime.coordinator.run(runtime.createQuery(session, 'must not use standard'))
    expect(await handle.promise).toMatchObject({ status: 'failed', error: expect.stringContaining('预设不存在') })
    expect(runtime.sessions.getMeta(session.id)?.presetReference?.presetId).toBe('not-on-core')
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('新建与重绑采用目标预设默认，手动权限持久化，历史无来源不冒充授权', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-preset-source-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  let runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('source fixture')
    const presets = ['plan', 'bypassPermissions'].map((permissionMode, index) => ({ id: `mode-${index}`, name: `Mode ${index}`, description: 'source fixture', version: '1', createdAt: 0, updatedAt: 0, permissionMode, disabledTools: ['Write'] }))
    await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets }))
    const session = runtime.sessions.create({ title: 'defaults', runtime: 'pi', workspaceId: workspace.id, presetId: 'mode-1' })
    expect(session).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'preset' })
    const rebound = await runtime.updateSessionMeta(session.id, { presetId: 'mode-0' })
    expect(rebound).toMatchObject({ permissionMode: 'plan', permissionModeSource: 'preset' })
    const manual = await runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' })
    expect(manual.permissionModeSource).toBe('user')
    expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
    const manualGate = runtime.permissions.createCanUseTool({ sessionId: session.id, sendPermissionRequest: () => {} })
    expect((await manualGate('Write', { file_path: join(root, 'still-disabled.txt') }, { signal: new AbortController().signal })).behavior).toBe('deny')
    runtime.dispose()
    runtime = createCoreAgentRuntime(config)
    expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
    expect(resolveCorePreset(config, { ...manual, permissionModeSource: undefined }, workspace).policy.permissionMode).toBe('plan')
    const loose = await runtime.updateSessionMeta(session.id, { presetId: 'mode-1' })
    expect(loose).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'preset' })
    const strict = await runtime.updateSessionMeta(session.id, { presetId: 'mode-0', permissionMode: 'bypassPermissions' })
    expect(strict).toMatchObject({ permissionMode: 'plan', permissionModeSource: 'preset' })
    const gate = runtime.permissions.createCanUseTool({ sessionId: session.id, sendPermissionRequest: () => {} })
    expect((await gate('Write', { file_path: join(root, 'denied.txt') }, { signal: new AbortController().signal })).behavior).toBe('deny')
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('可信手动权限仍不能越过委派父级模式或父级禁用工具', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-delegated-cap-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('cap fixture')
    const child = runtime.sessions.create({ title: 'child', runtime: 'pi', workspaceId: workspace.id })
    const policy = resolveCorePreset(config, child, workspace).policy
    await writeFile(join(root, 'core-delegations.json'), JSON.stringify({ version: 1, operations: [], records: [{
      schemaVersion: 1, delegationId: 'fixture-delegation', parentSessionId: 'fixture-parent', childSessionId: child.id,
      status: 'completed', blockedEvents: [], parentPolicy: { ...policy, permissionMode: 'auto', disabledTools: ['Write'] },
    }] }))
    runtime.sessions.updateMeta(child.id, { sourceDelegationId: 'fixture-delegation' })
    expect(runtime.permissions.getMode(child.id)).toBe('auto')
    await expect(runtime.updateSessionMeta(child.id, { permissionMode: 'bypassPermissions' })).rejects.toThrow('父级权限上限')
    const manual = await runtime.updateSessionMeta(child.id, { permissionMode: 'auto' })
    expect(manual.permissionModeSource).toBe('user')
    const gate = runtime.permissions.createCanUseTool({ sessionId: child.id, sendPermissionRequest: () => {} })
    expect((await gate('Write', { file_path: join(root, 'disabled.txt') }, { signal: new AbortController().signal })).behavior).toBe('deny')
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('活跃运行保持已准入预设快照；管理更新只改变下一Run，禁用后新Run在provider前拒绝', async () => {
  const { capturePiQueries, importClaudeHistory } = await import('./pi-query-fixture')
  const { writeCoreChannelStore } = await import('./channel-store')
  const { executeCorePresetOperation } = await import('./resource-presets')
  const root = await mkdtemp(join(tmpdir(), 'profer-core-preset-frozen-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }
  // Pi 真实装配 + 脚本化 provider 入口（无 SDK double、无网络）。
  const capture = capturePiQueries()
  writeCoreChannelStore(root, [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'fixture-only-key', agentRuntimes: ['pi'], models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }] }])
  const runtime = createCoreAgentRuntime(config, { independent: true })
  const workspace = runtime.workspaces.createManaged('frozen fixture')
  const context = { config, workspaces: runtime.workspaces, sessions: runtime.sessions, automations: { list: () => [] } }
  const call = (operation: string, ...args: unknown[]) => executeCorePresetOperation(context, operation, args)
  try {
    const preset = await call('createAgentPreset', workspace.slug, { name: 'frozen', description: '', permissionMode: 'bypassPermissions' }) as import('@profer/shared').AgentPreset
    const session = runtime.createConfiguredSession({ workspaceId: workspace.id, title: 'frozen', runtime: 'pi', channelId: 'offline', presetReference: { presetId: preset.id, presetScope: 'workspace', workspaceSlug: workspace.slug } })
    // provider 入口阻塞到账本推进，确保运行保持活跃时做管理更新。
    const { promise: release, resolve: releaseProvider } = Promise.withResolvers<void>()
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
    let hold = true
    capture.onCall = async () => { if (hold) { markEntered(); await release } }
    let handle
    try {
      handle = runtime.coordinator.run(runtime.createQuery(session, 'offline fixture'))
      await entered
      expect(capture.calls).toHaveLength(1)
      expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
      await call('updateAgentPreset', workspace.slug, preset.id, { expectedVersion: '1.0.0', permissionMode: 'plan', disabledTools: ['Write'] })
      expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
      await expect(runtime.updateSessionMeta(session.id, { presetReference: { presetId: 'standard', presetScope: 'builtin-meta' } }, runtime.sessions.getMeta(session.id)?.revision)).rejects.toThrow('正在运行')
      await expect(call('deleteAgentPreset', workspace.slug, preset.id)).rejects.toThrow('引用')
      await call('setWorkspacePresetEnabled', workspace.slug, preset.id, false)
      expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
    } finally { hold = false; releaseProvider() }
    expect((await handle.promise).status).toBe('completed')
    const second = runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'must reject disabled'))
    expect(await second.promise).toMatchObject({ status: 'failed', error: expect.stringContaining('禁用') })
    expect(capture.calls).toHaveLength(1)
    await call('setWorkspacePresetEnabled', workspace.slug, preset.id, true)
    expect(runtime.permissions.getMode(session.id)).toBe('plan')
    const gate = runtime.permissions.createCanUseTool({ sessionId: session.id, sendPermissionRequest: () => {} })
    expect((await gate('Write', { file_path: join(root, 'not-written.txt') }, { signal: new AbortController().signal })).behavior).toBe('deny')
    // 反例：显式 Claude 历史会话不进入 provider。
    const claudeHistory = await importClaudeHistory(runtime, workspace.id, { title: 'claude history' })
    expect(claudeHistory.agentRuntime).toBe('claude')
    expect(() => runtime.createQuery(claudeHistory, 'must not run')).toThrow('请新建 Pi 会话')
    expect(capture.calls).toHaveLength(1)
  } finally {
    for (const item of runtime.sessions.list()) if (runtime.coordinator.isRunning(item.id)) await runtime.coordinator.stopAndWait(item.id)
    runtime.dispose(); capture.restore(); await rm(root, { recursive: true, force: true })
  }
})

test('bound session/automation pair rollback restores session before automation after scope write failure', async () => {
  const { spyOn } = await import('bun:test')
  const fs = await import('node:fs/promises')
  const { readFileSync } = await import('node:fs')
  const root = await mkdtemp(join(tmpdir(), 'profer-bound-preset-rollback-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [{ id: 'fixture', name: 'fixture', provider: 'anthropic' as const, apiKey: 'unused' }] }
  const runtime = createCoreAgentRuntime(config)
  const workspace = runtime.workspaces.createManaged('Bound rollback')
  const source = { presetId: 'standard', presetScope: 'builtin-meta' as const }, replacement = { presetId: 'code', presetScope: 'builtin-meta' as const }
  const session = runtime.sessions.create({ title: 'bound', runtime: 'pi', workspaceId: workspace.id, channelId: 'fixture', presetReference: source, permissionMode: 'bypassPermissions' })
  const task = runtime.automations.create({ name: 'bound', prompt: 'fixture', active: false, scheduleType: 'interval', intervalMinutes: 10,
    workspaceId: workspace.id, channelId: 'fixture', agentRuntime: 'pi', presetReference: source, boundSessionId: session.id })
  const beforeSession = runtime.sessions.getMeta(session.id)!, beforeTaskRevision = runtime.automations.readPresetBinding(task.id, workspace.slug).revision
  const workspaceFile = join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), globalFile = join(root, 'agent-presets.json')
  const rename = fs.rename
  let injected = false
  const fault = spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof rename>) => {
    if (!injected && String(args[1]) === workspaceFile) {
      // 元预设的开关落在每工作区禁用列表；内置ID不进全局范围账本。
      let disabled: string[] | undefined
      try { disabled = JSON.parse(readFileSync(String(args[0]), 'utf8')).disabledGlobalPresetIds } catch {}
      if (disabled?.includes('standard')) { injected = true; throw new Error('fixture bound pair scope write failed') }
    }
    return rename(...args)
  })
  try {
    const failure = await runtime.resourceOperation({ operation: 'rebindAndDisableGlobalPresetScope', args: [workspace.slug, source, replacement] }).then(() => undefined, error => error)
    expect(injected).toBe(true)
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(AggregateError)
    expect(failure.message).toContain('fixture bound pair scope write failed')
    const restored = runtime.sessions.getMeta(session.id)!, restoredTask = runtime.automations.list().find(item => item.id === task.id)!
    expect(restored.presetReference).toEqual(source)
    expect(restored.permissionMode).toBe(beforeSession.permissionMode)
    expect(restored.permissionModeSource).toBe(beforeSession.permissionModeSource)
    expect(restoredTask.presetReference).toEqual(source)
    expect(restoredTask.boundSessionId).toBe(session.id)
    expect(runtime.automations.readPresetBinding(task.id, workspace.slug).revision).toBeGreaterThan(beforeTaskRevision)
    // Re-run ordinary manager validation; compensation must not bypass bound identity checks.
    expect(() => runtime.automations.update({ id: task.id, name: 'still valid bound pair' })).not.toThrow()
  } finally { fault.mockRestore(); await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('隐式默认 standard 在当前工作区不可用时回退首个可用预设，显式默认仍严格报错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-preset-fallback-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('preset fallback fixture')
    const directory = join(config.workspaceRoot, workspace.slug)
    const draft = { id: '', workspaceId: workspace.id } as Parameters<typeof resolveCorePreset>[1]
    const bound = runtime.sessions.create({ title: 'bound', runtime: 'pi', workspaceId: workspace.id,
      presetReference: { presetId: 'standard', presetScope: 'builtin-meta' } })
    // 未显式选择默认（只有注入的 standard）且 standard 被本工作区禁用：改选内置 code，而不是让新建会话失败。
    await writeFile(join(directory, 'agent-presets.json'), JSON.stringify({ presets: [], disabledGlobalPresetIds: ['standard'] }))
    expect(resolveCorePreset(config, draft, workspace).reference).toEqual({ presetId: 'code', presetScope: 'builtin-meta' })
    // 显式默认不可用时不得悄悄换岗。
    await writeFile(join(directory, 'agent-presets.json'), JSON.stringify({ presets: [], disabledGlobalPresetIds: ['standard'],
      defaultPresetReference: { presetId: 'standard', presetScope: 'builtin-meta' } }))
    expect(() => resolveCorePreset(config, draft, workspace)).toThrow('禁用')
    // 已绑定会话的预设不可用同样失败，不回退。
    expect(() => resolveCorePreset(config, runtime.sessions.getMeta(bound.id)!, workspace)).toThrow('禁用')
    // 历史账本把内置 standard 写进生效范围：读取时丢弃，草稿会话不再被其他工作区的范围隐式排除。
    await writeFile(join(config.configDir, 'agent-presets.json'), JSON.stringify({ version: 1, presets: [], workspaceScopes: { standard: ['other'] } }))
    await writeFile(join(directory, 'agent-presets.json'), JSON.stringify({ presets: [] }))
    expect(runtime.ensureProjectDraftSession({ workspaceId: workspace.id })).toMatchObject({ presetId: 'standard' })
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})
