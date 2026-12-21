import { expect, test } from 'bun:test'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCoreAgentRuntime } from './runtime'
import { createCoreServer, listenCoreServer, closeCoreServer } from './server'

// 使用Core自己的设置与渠道，无凭据解析/模型调用，不加载桌面配置。
test('Core配置创建原子解析runtime/渠道模型/岗位，拒绝非法选择且不产生会话', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-configured-session-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true,
    channels: [
      { id: 'pi', name: 'Pi', provider: 'anthropic' as const, apiKey: 'fixture', agentRuntimes: ['pi' as const], models: [{ id: 'pi-model', name: 'Pi model', enabled: true }] },
      { id: 'claude', name: 'Claude', provider: 'anthropic' as const, apiKey: 'fixture', agentRuntimes: ['claude' as const], models: [{ id: 'claude-model', name: 'Claude model', enabled: true }] },
      { id: 'disabled', name: 'Disabled', provider: 'anthropic' as const, apiKey: 'fixture', enabled: false, models: [{ id: 'off', name: 'off', enabled: true }] },
    ] }
  const settings = JSON.stringify({ agentRuntime: 'pi', agentChannelId: 'pi', agentModelId: 'pi-model' })
  await writeFile(join(root, 'settings.json'), settings)
  let runtime = createCoreAgentRuntime(config)
  const server = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const post = (path: string, body: object, auth = true) => fetch(`${base}${path}`, { method: 'POST', headers: {
    'content-type': 'application/json', ...(auth ? { authorization: 'Bearer fixture' } : {}),
  }, body: JSON.stringify(body) })
  try {
    const workspace = runtime.workspaces.createManaged('Owner')
    await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [
      { id: 'owner-preset', name: 'Owner', description: 'Configured session owner fixture', createdAt: 0, updatedAt: 0, permissionMode: 'plan', promptSections: [], skillSlugs: [], mcpServerNames: [] },
    ], defaultPresetId: 'owner-preset', defaultPresetReference: { presetId: 'owner-preset', presetScope: 'workspace', workspaceSlug: workspace.slug } }))
    expect((await post('/sessions/configured', {}, false)).status).toBe(401)
    const created = await post('/sessions/configured', { workspaceId: workspace.id, title: 'Pocket Core', permissionMode: 'bypassPermissions' })
    expect(created.status).toBe(201)
    const session = await created.json() as { id: string }
    expect(runtime.sessions.getMeta(session.id)).toMatchObject({ title: 'Pocket Core', workspaceId: workspace.id, agentRuntime: 'pi',
      channelId: 'pi', modelId: 'pi-model', presetId: 'owner-preset', permissionMode: 'plan' })
    const count = runtime.sessions.list().length
    // Given 已有合法工作区，When 省略或显式传入无效归属，Then 拒绝且不隐式绑定。
    for (const path of ['/sessions', '/sessions/configured']) {
      expect((await post(path, {})).status).toBeGreaterThanOrEqual(400)
      expect((await post(path, { workspaceId: 'missing' })).status).toBeGreaterThanOrEqual(400)
      expect(runtime.sessions.list()).toHaveLength(count)
    }
    for (const input of [
      { runtime: 'unsupported' }, { runtime: 'claude', channelId: 'pi' }, { channelId: 'missing' }, { channelId: 'disabled' },
      { channelId: 'pi', modelId: 'claude-model' }, { channelId: 'pi', modelId: 'missing' }, { workspaceId: 'missing' },
      { presetId: 'missing-preset' }, { permissionMode: 'allow' }, { modelId: 42 },
    ]) {
      const response = await post('/sessions/configured', { workspaceId: workspace.id, ...input })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(runtime.sessions.list()).toHaveLength(count)
    }
    // 显式旧引擎（含 claude 渠道与模型）一律拒绝，不产生会话、不改设置。
    const explicitClaude = await post('/sessions/configured', { workspaceId: workspace.id, runtime: 'claude', channelId: 'claude', modelId: 'claude-model' })
    expect(explicitClaude.status).toBeGreaterThanOrEqual(400)
    expect(runtime.sessions.list()).toHaveLength(count)
    expect(await readFile(join(root, 'settings.json'), 'utf8')).toBe(settings)
    // 新建不套用旧引擎偏好：settings.agentRuntime='claude' 仍建 Pi 会话，并保留该偏好原值不丢。
    const legacyPrefs = JSON.stringify({ agentRuntime: 'claude', agentChannelId: 'pi', agentModelId: 'pi-model' })
    await writeFile(join(root, 'settings.json'), legacyPrefs)
    const legacyCreated = await post('/sessions/configured', { workspaceId: workspace.id })
    expect(legacyCreated.status).toBe(201)
    expect(await legacyCreated.json()).toMatchObject({ agentRuntime: 'pi', channelId: 'pi', modelId: 'pi-model' })
    expect(await readFile(join(root, 'settings.json'), 'utf8')).toBe(legacyPrefs)
    // 旧 Claude-only 勾选的启用渠道同样按 Pi 使用，配置并启用即用于 Agent。
    const claudeOnly = await post('/sessions/configured', { workspaceId: workspace.id, channelId: 'claude', modelId: 'claude-model' })
    expect(claudeOnly.status).toBe(201)
    expect(await claudeOnly.json()).toMatchObject({ agentRuntime: 'pi', channelId: 'claude', modelId: 'claude-model' })
    // 没有保存运行时偏好时也遵循共享默认 Pi。
    await writeFile(join(root, 'settings.json'), '{}')
    const defaultCreated = await post('/sessions/configured', { workspaceId: workspace.id })
    expect(defaultCreated.status).toBe(201)
    expect(await defaultCreated.json()).toMatchObject({ agentRuntime: 'pi', channelId: 'pi', modelId: 'pi-model' })
    // Given 持久化首选渠道为旧 Claude-only 的启用渠道，When 建会话，Then 同样按 Pi 使用。
    await writeFile(join(root, 'settings.json'), JSON.stringify({ agentChannelId: 'claude', agentModelId: 'claude-model' }))
    const legacyDefault = await post('/sessions/configured', { workspaceId: workspace.id })
    expect(legacyDefault.status).toBe(201)
    expect(await legacyDefault.json()).toMatchObject({ agentRuntime: 'pi', channelId: 'claude', modelId: 'claude-model' })
    // Given 指定或持久化首选渠道不可用（已停用或缺失），When 另一个 Pi 渠道可用，Then 不得静默换到首个渠道。
    const beforePreferred = runtime.sessions.list().length
    for (const preferred of [
      { channelId: 'disabled' },
    ]) {
      const response = await post('/sessions/configured', { workspaceId: workspace.id, ...preferred })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(runtime.sessions.list()).toHaveLength(beforePreferred)
    }
    for (const persisted of [
      JSON.stringify({ agentChannelId: 'disabled' }),
      JSON.stringify({ agentChannelId: 'missing' }),
    ]) {
      await writeFile(join(root, 'settings.json'), persisted)
      const response = await post('/sessions/configured', { workspaceId: workspace.id })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(runtime.sessions.list()).toHaveLength(beforePreferred)
      expect(await readFile(join(root, 'settings.json'), 'utf8')).toBe(persisted)
    }
    // Given 已配置模型在可用渠道中找不到（或未启用），When 建会话，Then 不得静默换成渠道首个模型。
    await writeFile(join(root, 'settings.json'), JSON.stringify({ agentRuntime: 'pi', agentChannelId: 'pi', agentModelId: 'missing-model' }))
    const missingModel = await post('/sessions/configured', { workspaceId: workspace.id })
    expect(missingModel.status).toBeGreaterThanOrEqual(400)
    expect(runtime.sessions.list()).toHaveLength(beforePreferred)
    // 没配置模型时才回落到渠道首个启用模型。
    await writeFile(join(root, 'settings.json'), JSON.stringify({ agentRuntime: 'pi', agentChannelId: 'pi' }))
    const fallback = await post('/sessions/configured', { workspaceId: workspace.id })
    expect(fallback.status).toBe(201)
    expect(await fallback.json()).toMatchObject({ channelId: 'pi', modelId: 'pi-model' })
    await writeFile(join(root, 'settings.json'), settings)
    const drafts = await Promise.all(Array.from({ length: 4 }, () => post('/project-draft-sessions/configured', { workspaceId: workspace.id })))
    const values = await Promise.all(drafts.map(response => response.json())) as Array<{ id: string }>
    expect(new Set(values.map(value => value.id)).size).toBe(1)
    expect(runtime.sessions.getMeta(values[0]!.id)).toMatchObject({ draft: true, agentRuntime: 'pi', channelId: 'pi', modelId: 'pi-model', presetId: 'owner-preset' })
    expect(await readFile(join(root, 'settings.json'), 'utf8')).toBe(settings)
    await closeCoreServer(server); await runtime.shutdown()
    runtime = createCoreAgentRuntime(config)
    expect(runtime.sessions.getMeta(session.id)).toMatchObject({ workspaceId: workspace.id, agentRuntime: 'pi', channelId: 'pi', modelId: 'pi-model', permissionMode: 'plan' })
  } finally { await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 20000)
