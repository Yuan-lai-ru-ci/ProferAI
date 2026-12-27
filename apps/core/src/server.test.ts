import { describe, expect, test } from 'bun:test'
import { readCoreChannelStore } from './channel-store'

import { existsSync, realpathSync } from 'node:fs'
import { request } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'
import { createCoreAgentRuntime } from './runtime'
import { readCoreOsId } from './os-identity'

async function requestJson(port: number, path: string, options: { method?: string; body?: unknown; apiKey?: string } = {}): Promise<{ statusCode: number | undefined; body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = request({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET',
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
      },
    }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => { body += chunk })
      response.on('end', () => resolve({ statusCode: response.statusCode, body: body ? JSON.parse(body) : undefined }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('core server', () => {
  test('岗位与引擎修改由Core鉴权校验、拒绝旧版本与非法引用，并在重启后保留', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-binding-'))
    const config = { host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true }
    let runtime = createCoreAgentRuntime(config)
    const server = createCoreServer({ version: 'test', runtime, apiKey: 'fixture-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      const workspace = runtime.workspaces.createManaged('binding')
      const preset = { id: 'strict', name: 'strict', description: 'Strict preset fixture', version: '1', basePresetId: 'code', permissionMode: 'plan', createdAt: 1, updatedAt: 1 }
      await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [preset] }))
      // 单引擎：新建会话即 Pi；显式 claude 不再可建、对已有 Pi 会话的引擎改绑也被拒绝。
      const session = runtime.sessions.create({ title: 'empty', runtime: 'pi', workspaceId: workspace.id, permissionMode: 'bypassPermissions' })
      const patch = (body: object, authenticated = true) => requestJson(port, `/sessions/${session.id}`, { method: 'PATCH', body, ...(authenticated ? { apiKey: 'fixture-only' } : {}) })
      expect((await patch({ agentRuntime: 'pi' }, false)).statusCode).toBe(401)
      expect(await patch({ agentRuntime: 'unknown' })).toMatchObject({ statusCode: 400 })
      // 重复声明显式 pi 是幂等 no-op：不推进 revision。
      expect(await patch({ agentRuntime: 'pi', expectedRevision: 0 })).toMatchObject({ statusCode: 200, body: { agentRuntime: 'pi', agentRuntimeLocked: false } })
      expect(runtime.sessions.getMeta(session.id)?.revision).toBeUndefined()
      expect(await patch({ agentRuntime: 'pi', expectedRevision: 1 })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('REVISION_CONFLICT') } })
      const owner = runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi' })
      if (!owner.ok) throw new Error('fixture claim failed')
      expect(await patch({ agentRuntime: 'claude' })).toMatchObject({ statusCode: 400 })
      expect(await patch({ presetId: 'code' })).toMatchObject({ statusCode: 400 })
      runtime.coordinator.ownership.release(session.id, owner.owner.token)
      const strict = { presetId: 'strict', presetScope: 'workspace', workspaceSlug: workspace.slug, presetVersion: '1' }
      for (const body of [
        { presetId: 'missing' }, { presetId: '' }, { presetId: null }, { presetReference: null },
        { presetId: 'code', presetReference: strict }, { presetReference: { ...strict, workspaceSlug: 'another' } },
        { presetReference: { ...strict, presetVersion: 'old' } },
      ]) expect((await patch(body)).statusCode).toBe(400)
      expect(runtime.sessions.getMeta(session.id)?.revision).toBeUndefined()
      expect(await patch({ presetReference: strict, expectedRevision: 0 })).toMatchObject({ statusCode: 200, body: { presetId: 'strict', presetReference: strict, permissionMode: 'plan', revision: 1 } })
      expect(await patch({ permissionModeSource: 'user', permissionMode: 'bypassPermissions' })).toMatchObject({ statusCode: 400 })
      expect(await patch({ userPermissionMode: 'bypassPermissions' })).toMatchObject({ statusCode: 400 })
      expect(runtime.sessions.getMeta(session.id)).toMatchObject({ permissionMode: 'plan', permissionModeSource: 'preset', revision: 1 })
      expect(await patch({ presetId: 'code', expectedRevision: 0 })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('REVISION_CONFLICT') } })
      // 换岗采用新预设默认；裸ID由Core解析成稳定引用。
      expect(await patch({ presetId: 'code', expectedRevision: 1 })).toMatchObject({ statusCode: 200, body: { presetId: 'code', presetReference: { presetId: 'code', presetScope: 'builtin-meta' }, permissionMode: 'bypassPermissions', permissionModeSource: 'preset', revision: 2 } })
      await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [preset], disabledWorkspacePresetIds: ['strict'] }))
      expect((await patch({ presetReference: strict })).statusCode).toBe(400)
      runtime.sessions.appendMessages(session.id, [{ type: 'user', uuid: 'fixture-user', session_id: session.id, parent_tool_use_id: null, message: { role: 'user', content: 'history' } }])
      // 显式 claude 引擎改绑被拒绝（单引擎准入），不再是旧行为里的“内核已固定”。
      expect(await patch({ agentRuntime: 'claude' })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('不支持指定的执行引擎') } })
      const native = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'native', runtime: 'pi' })
      runtime.sessions.updateMeta(native.id, { sdkSessionId: 'existing-native' })
      const nativeChange = await requestJson(port, `/sessions/${native.id}`, { method: 'PATCH', apiKey: 'fixture-only', body: { agentRuntime: 'claude' } })
      expect(nativeChange).toMatchObject({ statusCode: 400 })
      const racing = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'racing', runtime: 'pi' })
      // 引擎不可改：显式 claude 在副作用前拒绝（不计 revision），显式 pi 是幂等声名；另一路换岗仍按 revision 竞争。
      const engineRace = await Promise.all(['pi', 'claude'].map(agentRuntime => requestJson(port, `/sessions/${racing.id}`, { method: 'PATCH', apiKey: 'fixture-only', body: { agentRuntime, presetId: 'code', expectedRevision: 0 } })))
      expect(engineRace.map(result => result.statusCode).sort()).toEqual([200, 400])
      expect(engineRace.find(result => result.statusCode === 200)?.body).toMatchObject({ agentRuntime: 'pi', presetId: 'code', revision: 1 })
      expect(engineRace.find(result => result.statusCode === 400)?.body).toMatchObject({ error: expect.stringContaining('不支持指定的执行引擎') })
      await closeCoreServer(server)
      await runtime.shutdown()
      runtime = createCoreAgentRuntime(config)
      expect(runtime.sessions.getMeta(session.id)).toMatchObject({ agentRuntime: 'pi', presetId: 'code', permissionMode: 'bypassPermissions', permissionModeSource: 'preset', revision: 2 })
    } finally { await closeCoreServer(server); await runtime.shutdown(); await rm(configDir, { recursive: true, force: true }) }
  }, 20000)

  test('会话推理设置由Core校验、写入并在重启后保留', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-session-reasoning-'))
    const config = { host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true }
    let runtime = createCoreAgentRuntime(config)
    const server = createCoreServer({ version: 'reasoning-test', runtime, apiKey: 'fixture-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'reasoning' })
    const patch = (body: object) => requestJson(port, `/sessions/${session.id}`, { method: 'PATCH', body, apiKey: 'fixture-only' })
    try {
      expect((await patch({ codexFastMode: 'yes' })).statusCode).toBe(400)
      expect((await patch({ openAIThinkingLevel: 'turbo' })).statusCode).toBe(400)
      expect((await patch({ agentEffort: 'xhigh' })).statusCode).toBe(400)
      expect((await patch({ title: ' ' })).statusCode).toBe(400)
      expect(await patch({ codexFastMode: true, openAIThinkingLevel: 'xhigh', agentEffort: 'max', title: '  Core title  ', expectedRevision: 0 }))
        .toMatchObject({ statusCode: 200, body: { codexFastMode: true, openAIThinkingLevel: 'xhigh', agentEffort: 'max', title: 'Core title', titleLockedAt: expect.any(Number), revision: 1 } })
      expect(await patch({ openAIThinkingLevel: null, agentEffort: null, expectedRevision: 1 }))
        .toMatchObject({ statusCode: 200, body: { openAIThinkingLevel: null, agentEffort: null, revision: 2 } })
      const owner = runtime.coordinator.ownership.claim({ sessionId: session.id, runtime: 'pi' })
      if (!owner.ok) throw new Error('fixture claim failed')
      try {
        for (const body of [{ codexFastMode: false }, { openAIThinkingLevel: 'low' }, { agentEffort: 'low' }]) {
          expect((await patch(body)).statusCode).toBe(400)
        }
        expect(await patch({ title: 'Running title', expectedRevision: 2, titleLockedAt: -1 }))
          .toMatchObject({ statusCode: 200, body: { title: 'Running title', titleLockedAt: expect.any(Number), revision: 3 } })
        expect(runtime.sessions.getMeta(session.id)?.titleLockedAt).toBeGreaterThan(0)
        expect((await patch({ title: 'Stale title', expectedRevision: 2 })).statusCode).toBe(400)
      } finally { runtime.coordinator.ownership.release(session.id, owner.owner.token) }
      await closeCoreServer(server)
      await runtime.shutdown()
      runtime = createCoreAgentRuntime(config)
      expect(runtime.sessions.getMeta(session.id)).toMatchObject({ codexFastMode: true, openAIThinkingLevel: null, agentEffort: null, title: 'Running title', titleLockedAt: expect.any(Number), revision: 3 })
    } finally { await closeCoreServer(server); await runtime.shutdown(); await rm(configDir, { recursive: true, force: true }) }
  }, 20000)

  test('serves health and rejects unknown routes', async () => {
    const server = createCoreServer({ version: 'test-version' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port

    try {
      await expect(requestJson(port, '/health')).resolves.toEqual({
        statusCode: 200,
        body: { status: 'ok', service: 'profer-core', version: 'test-version' },
      })
      await expect(requestJson(port, '/unknown')).resolves.toEqual({ statusCode: 404, body: { error: 'not_found' } })
    } finally {
      await closeCoreServer(server)
    }

    expect(server.listening).toBe(false)
  })

  test('returns an authenticated stable Core identity and declared capabilities', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-identity-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const server = createCoreServer({ version: 'identity-test', runtime, apiKey: 'identity-secret', coreId: 'ubuntu-staging' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      await expect(requestJson(port, '/identity')).resolves.toEqual({ statusCode: 401, body: { error: 'unauthorized' } })
      const response = await requestJson(port, '/identity', { apiKey: 'identity-secret' })
      const osId = readCoreOsId()
      expect(response).toEqual({ statusCode: 200, body: {
        protocolVersion: 1, coreId: 'ubuntu-staging', version: 'identity-test', platform: process.platform,
        ...(osId ? { osId } : {}),
        hostCapabilities: (await import('./host-capabilities')).CORE_HOST_CAPABILITIES,
        capabilities: ['sessions.read', 'sessions.write', 'workspaces.read', 'workspaces.write', 'desktop.host', 'agent.turn-skills.v1', 'agent.work-contract.v1', 'agent.turn-user-mcp.v1', 'agent.session-client.v1', 'agent.pi', 'agent.events', 'agent.stop', 'agent.stop.run.v1', 'agent.rewind.recovery.v1', 'agent.processes.v1', 'planning', 'planning.todo-execution.v1', 'task.execution.v1', 'automation', 'automation.feishu_destinations.v1', 'delegation', 'agent.events.resume', 'resources.manage', 'resources.operations.v1', ...(await import('./resource-operations')).CORE_RESOURCE_OPERATIONS.map(operation => `resource:${operation}`), 'channels.oauth', ...(await import('./domain-operations')).coreDomainCapabilities('owner', { retention: true, managedMove: true, transcriptTransfer: true, chatWorkspaceBinding: true, chatArchive: true, chatMigration: true, handoff: true }), 'chat', 'chat.stop.run.v1', 'chat.tools.v1', 'chat.tools.configure.v1', 'chat.tools.credentials.v1', 'chat.requests.v1'],
      } })
      // 单引擎：身份与宿主能力不再向任何客户端宣告已退役的 Claude Code 执行引擎。
      expect(JSON.stringify(response)).not.toContain('agent.claude')
      expect(JSON.stringify(response)).not.toContain('"claude"')
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('identity capability只声明已装配操作，paired不声明owner资源权限', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-identity-principal-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const owner = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-owner' })
    const paired = createCoreServer({ version: 'fixture', runtime, authorizeRequest: () => true })
    const empty = createCoreServer({ version: 'fixture', apiKey: 'fixture-owner' })
    try {
      for (const server of [owner, paired, empty]) await listenCoreServer(server, '127.0.0.1', 0)
      const capabilities = async (server: typeof owner) => (await requestJson((server.address() as AddressInfo).port, '/identity', { apiKey: 'fixture-owner' })).body as { capabilities: string[] }
      const actual = (await capabilities(owner)).capabilities
      const operations = (await import('./resource-operations')).CORE_RESOURCE_OPERATIONS
      expect(actual.filter(value => value.startsWith('resource:'))).toEqual(operations.map(value => `resource:${value}`))
      expect(actual).toContain('chat')
      expect(actual).toContain('chat.requests.v1')
      expect(actual).toContain('chat.tools.v1')
      expect(actual).toContain('chat.tools.configure.v1')
      expect(actual).toContain('chat.tools.credentials.v1')
      expect(actual).not.toContain('chat.plugins')
      expect(actual).toContain('resources.operations.v1')
      expect(actual).toContain('desktop.host')
      expect(actual).not.toContain('resource:saveMasterSkill')
      // 配对连接同样获得资源管理（预设/Skills/MCP），但工作区改写与桌面宿主仍仅限 owner。
      const pairedCapabilities = (await capabilities(paired)).capabilities
      expect(pairedCapabilities).toContain('resources.manage')
      expect(pairedCapabilities).toContain('resources.operations.v1')
      expect(pairedCapabilities.filter(value => value.startsWith('resource:'))).toEqual(operations.map(value => `resource:${value}`))
      expect(pairedCapabilities).not.toContain('desktop.host')
      expect(pairedCapabilities).toContain('agent.pi')
      // 已退役执行引擎不再对 owner/paired 任何一方宣告。
      expect(pairedCapabilities).not.toContain('agent.claude')
      expect(pairedCapabilities).not.toContain('channels.oauth')
      // 凭据写入/测试仅 owner（/chat/operations 会 403）：能力广告必须同口径，否则设置页出现死按钮。
      expect(pairedCapabilities).toContain('chat.tools.v1')
      expect(pairedCapabilities).toContain('chat.tools.configure.v1')
      expect(pairedCapabilities).not.toContain('chat.tools.credentials.v1')
      // 无运行时的服务端不宣告任何会话/Agent 或资源能力。
      const emptyCapabilities = (await capabilities(empty)).capabilities
      expect(emptyCapabilities).not.toContain('resources.manage')
      expect(emptyCapabilities).not.toContain('resources.operations.v1')
      expect(emptyCapabilities.some(value => value.startsWith('resource:'))).toBe(false)
      // paired 只读工作区；没有运行时的服务端不宣告任何会话/Agent 能力。
      expect(pairedCapabilities).toContain('workspaces.read')
      expect(pairedCapabilities).not.toContain('workspaces.write')
      expect(emptyCapabilities).not.toContain('sessions.write')
      expect(emptyCapabilities).not.toContain('agent.pi')
      expect(emptyCapabilities).not.toContain('agent.claude')
      expect((await requestJson((paired.address() as AddressInfo).port, '/resources/operations', { method: 'POST', body: { operation: 'listGlobalMcpServers', args: [] } })).statusCode).toBe(200)
    } finally {
      for (const server of [owner, paired, empty]) await closeCoreServer(server)
      await runtime.shutdown()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('全局执行偏好按 Core 保存，配对只读，拒绝过期覆盖', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-preferences-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const owner = createCoreServer({ version: 'test', runtime, apiKey: 'test' })
    const paired = createCoreServer({ version: 'test', runtime, authorizeRequest: () => true })
    try {
      await listenCoreServer(owner, '127.0.0.1', 0)
      await listenCoreServer(paired, '127.0.0.1', 0)
      const port = (owner.address() as AddressInfo).port
      const remote = (paired.address() as AddressInfo).port
      const path = '/execution-preferences'
      const preferences = { todoSession: 'fresh' }
      const update = { apiKey: 'test', method: 'PUT', body: { preferences, expectedUpdatedAt: 0 } }
      expect((await requestJson(port, path)).statusCode).toBe(401)
      expect((await requestJson(remote, path, update)).statusCode).toBe(403)
      const saved = await requestJson(port, path, update)
      expect(saved).toMatchObject({ statusCode: 200, body: { preferences, updatedAt: expect.any(Number) } })
      expect((await requestJson(port, path, update)).statusCode).not.toBe(200)
      expect(await requestJson(remote, path)).toEqual(saved)
      expect(saved.body).toEqual((await import('@profer/session-store')).readGlobalExecutionPreferences(configDir))
    } finally {
      for (const server of [owner, paired]) await closeCoreServer(server)
      await runtime.shutdown()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('serves authenticated workspace list and project binding APIs', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-workspace-api-'))
    const workspaceRoot = join(configDir, 'workspaces')
    const projectRoot = join(configDir, 'linux-project')
    await import('node:fs/promises').then(({ mkdir }) => mkdir(projectRoot))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
    const server = createCoreServer({ version: 'workspace-test', runtime, apiKey: 'workspace-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      await expect(requestJson(port, '/workspaces')).resolves.toEqual({ statusCode: 401, body: { error: 'unauthorized' } })
      const created = await requestJson(port, '/workspaces/projects', {
        method: 'POST', apiKey: 'workspace-secret', body: { rootPath: projectRoot, name: 'Remote project' },
      })
      expect(created.statusCode).toBe(201)
      expect(created.body).toMatchObject({ created: true, workspace: { name: 'Remote project', storageMode: 'project', rootPath: realpathSync(projectRoot) } })
      const listed = await requestJson(port, '/workspaces', { apiKey: 'workspace-secret' })
      expect(listed).toMatchObject({ statusCode: 200, body: { workspaces: [expect.objectContaining({ name: 'Remote project' })] } })
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('persists remote channels encrypted and never returns credentials from HTTP', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-channels-'))
    const secret = 'remote-api-key-do-not-return'
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const server = createCoreServer({ version: 'channel-test', runtime, apiKey: 'channel-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      const discover = await requestJson(port, '/channels/discover', { method: 'POST', apiKey: 'channel-secret', body: { provider: 'openai-codex', baseUrl: '', apiKey: '' } })
      expect(discover).toMatchObject({ statusCode: 200, body: { success: false, models: [] } })
      await expect(requestJson(port, '/channels/discover', { method: 'POST', body: { provider: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'ignored' } })).resolves.toMatchObject({ statusCode: 401 })
      const created = await requestJson(port, '/channels', { method: 'POST', apiKey: 'channel-secret', body: {
        id: 'remote-test', name: 'Remote test', provider: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: secret,
        enabled: true, models: [{ id: 'm1', name: 'Model One', enabled: true }],
      } })
      expect(created.statusCode).toBe(201)
      expect(JSON.stringify(created.body)).not.toContain(secret)
      expect(created.body).toMatchObject({ name: 'Remote test', models: [{ id: 'm1' }] })
      const createdId = (created.body as { id: string }).id
      // 当前公开创建契约生成 ID；请求中的 ID 不可用于旧会话渠道交接。
      expect(createdId).toBeTruthy()
      expect(createdId).not.toBe('remote-test')
      const files = await import('node:fs/promises').then(({ readdir, readFile }) => readdir(configDir, { withFileTypes: true }).then(async entries => Promise.all(entries.filter(entry => entry.isFile()).map(entry => readFile(join(configDir, entry.name))))))
      expect(Buffer.concat(files).includes(Buffer.from(secret))).toBe(false)
      const persisted = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
      expect(persisted.listChannelConfigs()).toMatchObject([{ id: createdId, apiKey: secret, name: 'Remote test' }])
      persisted.dispose()
      const updated = await requestJson(port, `/channels/${createdId}`, { method: 'PATCH', apiKey: 'channel-secret', body: { name: 'Updated' } })
      expect(updated.body).toMatchObject({ id: createdId, name: 'Updated' })
      expect(await requestJson(port, `/channels/${createdId}`, { method: 'DELETE', apiKey: 'channel-secret' })).toMatchObject({ statusCode: 204 })
      expect((await requestJson(port, '/channels', { apiKey: 'channel-secret' })).body).toEqual({ channels: [] })
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('ensures one authenticated workspace session and reuses it on repeated requests', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-workspace-session-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const server = createCoreServer({ version: 'workspace-session-test', runtime, apiKey: 'workspace-session-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      const workspace = await requestJson(port, '/workspaces', { method: 'POST', apiKey: 'workspace-session-secret', body: { name: 'Remote workspace' } })
      const workspaceId = (workspace.body as { id: string }).id
      const input = { workspaceId, channelId: 'deepseek', modelId: 'deepseek-chat' }
      const [first, concurrent] = await Promise.all([
        requestJson(port, '/workspace-sessions', { method: 'POST', apiKey: 'workspace-session-secret', body: input }),
        requestJson(port, '/workspace-sessions', { method: 'POST', apiKey: 'workspace-session-secret', body: input }),
      ])
      expect(first.statusCode).toBe(200)
      expect(concurrent.statusCode).toBe(200)
      expect(first.body).toMatchObject({ agentRuntime: 'pi', workspaceId, channelId: 'deepseek', modelId: 'deepseek-chat' })
      expect((first.body as { id: string }).id).toBe((concurrent.body as { id: string }).id)
      const ordinary = await requestJson(port, '/sessions', { method: 'POST', apiKey: 'workspace-session-secret', body: { title: 'Another session', ...input } })
      expect(ordinary.statusCode).toBe(201)
      expect(ordinary.body).toMatchObject({ title: 'Another session', workspaceId })
      expect((first.body as { id: string }).id).not.toBe((ordinary.body as { id: string }).id)
      expect((await requestJson(port, '/sessions', { apiKey: 'workspace-session-secret' })).body).toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining({ id: (first.body as { id: string }).id }), expect.objectContaining({ id: (ordinary.body as { id: string }).id })]) })
      await expect(requestJson(port, '/workspace-sessions', { method: 'POST', apiKey: 'workspace-session-secret', body: { workspaceId: 'missing' } })).resolves.toMatchObject({ statusCode: 404, body: { error: 'workspace_not_found' } })
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('resolves workspace cwd without recreating or falling back from an invalid project root', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-workspace-cwd-'))
    const workspaceRoot = join(configDir, 'workspaces')
    const projectRoot = join(configDir, 'linux-project')
    await import('node:fs/promises').then(({ mkdir }) => mkdir(projectRoot))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
    try {
      const project = runtime.workspaces.bindProject({ rootPath: projectRoot, name: 'Project' }).workspace
      const projectSession = runtime.sessions.create({ title: 'Project session', runtime: 'pi', workspaceId: project.id })
      expect(runtime.createQuery(projectSession, 'hello').cwd).toBe(realpathSync(projectRoot))

      const managed = runtime.workspaces.createManaged('Managed')
      const managedSession = runtime.sessions.create({ title: 'Managed session', runtime: 'pi', workspaceId: managed.id })
      expect(runtime.createQuery(managedSession, 'hello').cwd).toBe(join(workspaceRoot, managed.slug))

      const canonicalProjectRoot = realpathSync(projectRoot)
      await import('node:fs/promises').then(({ rm }) => rm(projectRoot, { recursive: true }))
      expect(() => runtime.createQuery(projectSession, 'hello')).toThrow(`Core 项目工作区根目录不存在：${canonicalProjectRoot}`)
      expect(await import('node:fs/promises').then(({ stat }) => stat(projectRoot).then(() => true, () => false))).toBe(false)

      const nonDirectoryRoot = join(configDir, 'not-a-directory')
      await import('node:fs/promises').then(({ mkdir }) => mkdir(nonDirectoryRoot))
      const nonDirectoryWorkspace = runtime.workspaces.bindProject({ rootPath: nonDirectoryRoot, name: 'Not a directory' }).workspace
      const nonDirectorySession = runtime.sessions.create({ title: 'Invalid project session', runtime: 'pi', workspaceId: nonDirectoryWorkspace.id })
      const canonicalNonDirectoryRoot = realpathSync(nonDirectoryRoot)
      await import('node:fs/promises').then(async ({ rm, writeFile }) => {
        await rm(nonDirectoryRoot, { recursive: true })
        await writeFile(nonDirectoryRoot, 'file')
      })
      expect(() => runtime.createQuery(nonDirectorySession, 'hello')).toThrow(`Core 项目工作区根路径不是目录：${canonicalNonDirectoryRoot}`)

      const orphanedSession = runtime.sessions.create({ title: 'Orphaned session', runtime: 'pi', workspaceId: managed.id })
      runtime.sessions.updateMeta(orphanedSession.id, { workspaceId: 'missing-workspace' })
      expect(() => runtime.createQuery(runtime.sessions.getMeta(orphanedSession.id)!, 'hello')).toThrow('Core 工作区不存在：missing-workspace')
    } finally {
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('桌面索引新工作区立即用于查询，项目根失效不创建目录或回退', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-desktop-cwd-'))
    const workspaceRoot = join(configDir, 'agent-workspaces')
    const desktopWorkspaceIndexPath = join(configDir, 'agent-workspaces.json')
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot, desktopWorkspaceIndexPath })
    const fs = await import('node:fs/promises')
    try {
      const managed = { id: 'desktop-managed', name: 'Desktop', slug: 'desktop', createdAt: 1, updatedAt: 1 }
      const projectRoot = join(configDir, 'project')
      await fs.mkdir(projectRoot)
      const project = { ...managed, id: 'desktop-project', slug: 'project', storageMode: 'project', rootPath: projectRoot }
      const writeIndex = (workspaces: unknown[]) => fs.writeFile(desktopWorkspaceIndexPath, JSON.stringify({ version: 4, workspaces }))
      await writeIndex([managed, project])
      const managedSession = runtime.sessions.create({ title: 'Desktop managed', runtime: 'pi', workspaceId: managed.id })
      expect(runtime.createQuery(managedSession, 'hello').cwd).toBe(join(workspaceRoot, managed.slug))
      const projectSession = runtime.sessions.create({ title: 'Desktop project', runtime: 'pi', workspaceId: project.id })
      expect(runtime.createQuery(projectSession, 'hello').cwd).toBe(projectRoot)
      const added = { ...managed, id: 'new-managed', slug: 'new-managed' }
      await writeIndex([managed, project, added])
      expect(runtime.createQuery(runtime.sessions.create({ title: 'Desktop added', runtime: 'pi', workspaceId: added.id }), 'hello').cwd).toBe(join(workspaceRoot, added.slug))
      await fs.rm(projectRoot, { recursive: true })
      expect(() => runtime.createQuery(projectSession, 'hello')).toThrow('根目录不存在')
      expect(await fs.stat(projectRoot).then(() => true, () => false)).toBe(false)
      await writeIndex([{ ...project, rootPath: 'relative/path' }])
      expect(() => runtime.createQuery(projectSession, 'hello')).toThrow('根目录无效')
      expect(await fs.stat(join(configDir, 'workspaces.json')).then(() => true, () => false)).toBe(false)
    } finally {
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('creates Pi sessions with an explicit channel', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-pi-test-'))
    const runtime = createCoreAgentRuntime({
      host: '127.0.0.1',
      port: 0,
      configDir,
      workspaceRoot: join(configDir, 'workspaces'),
      channels: [{ id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', apiKey: 'test-key' }],
    })
    const server = createCoreServer({ version: 'test-version', runtime, apiKey: 'test-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port

    try {
      const created = await requestJson(port, '/sessions', {
        method: 'POST',
        apiKey: 'test-secret',
        body: { workspaceId: runtime.workspaces.createManaged('测试工作区').id, title: 'Pi session', runtime: 'pi', channelId: 'deepseek', modelId: 'deepseek-chat' },
      })
      expect(created.statusCode).toBe(201)
      expect(created.body).toEqual(expect.objectContaining({ agentRuntime: 'pi', channelId: 'deepseek', modelId: 'deepseek-chat' }))
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('session permission mode is accepted on create and patch and persists across restart', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-session-permission-'))
    const workspaceRoot = join(configDir, 'workspaces')
    let runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
    const server = createCoreServer({ version: 'test-version', runtime, apiKey: 'test-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      const created = await requestJson(port, '/sessions', { method: 'POST', apiKey: 'test-secret', body: { workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'Permission mode', permissionMode: 'auto' } })
      expect(created).toMatchObject({ statusCode: 201, body: { permissionMode: 'auto' } })
      const sessionId = (created.body as { id: string }).id
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: { permissionMode: 'plan', expectedRevision: 0 } })).toMatchObject({ statusCode: 200, body: { permissionMode: 'plan', revision: 1 } })
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: { permissionMode: 'bypassPermissions', expectedRevision: 0 } })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('REVISION_CONFLICT') } })
      expect(runtime.sessions.getMeta(sessionId)).toMatchObject({ permissionMode: 'plan', revision: 1 })
      const racing = await Promise.all(['auto', 'bypassPermissions'].map(permissionMode => requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: { permissionMode, expectedRevision: 1 } })))
      expect(racing.filter(result => result.statusCode === 200)).toHaveLength(1)
      expect(racing.filter(result => result.statusCode === 400)).toHaveLength(1)
      const authoritative = runtime.sessions.getMeta(sessionId)!
      expect(authoritative.revision).toBe(2)
      await closeCoreServer(server)
      runtime.dispose()
      runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
      expect(runtime.sessions.getMeta(sessionId)).toMatchObject({ permissionMode: authoritative.permissionMode, revision: 2 })
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('updates authenticated session model and preset metadata and persists it across restart', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-session-meta-'))
    const workspaceRoot = join(configDir, 'workspaces')
    const channels = [{ id: 'channel-1', name: 'fixture', provider: 'anthropic' as const, apiKey: 'fixture', models: [{ id: 'model-1', name: 'model', enabled: true }] }]
    let runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot, channels })
    const server = createCoreServer({ version: 'test-version', runtime, apiKey: 'test-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    try {
      const created = await requestJson(port, '/sessions', { method: 'POST', apiKey: 'test-secret', body: { workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'Settings test' } })
      const sessionId = (created.body as { id: string }).id
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: { channelId: 'missing', modelId: 'model-1' } })).toMatchObject({ statusCode: 400, body: { error: '渠道不可用或不存在' } })
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: { channelId: 'channel-1', modelId: 'missing' } })).toMatchObject({ statusCode: 400, body: { error: '模型不属于当前渠道或未启用' } })
      const patch = { channelId: 'channel-1', modelId: 'model-1', presetId: 'standard', presetReference: { presetId: 'standard', presetScope: 'builtin-meta' } }
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', body: patch })).toMatchObject({ statusCode: 401 })
      expect(await requestJson(port, `/sessions/${sessionId}`, { method: 'PATCH', apiKey: 'test-secret', body: patch })).toMatchObject({
        statusCode: 200, body: { channelId: 'channel-1', modelId: 'model-1', presetId: 'standard', presetReference: patch.presetReference, revision: 1 },
      })
      await closeCoreServer(server)
      runtime.dispose()
      runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot, channels })
      expect(runtime.sessions.list()).toContainEqual(expect.objectContaining({ id: sessionId, ...patch, revision: 1 }))
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('round-trips Unicode workspace names through authenticated HTTP and persisted storage', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-unicode-workspace-'))
    const workspaceRoot = join(configDir, 'workspaces')
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
    const server = createCoreServer({ version: 'test-version', runtime, apiKey: 'test-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const name = '中文远程工作区-项目'

    try {
      const created = await requestJson(port, '/workspaces', { method: 'POST', apiKey: 'test-secret', body: { name } })
      expect(created).toMatchObject({ statusCode: 201, body: { name } })
      expect(await requestJson(port, '/workspaces', { apiKey: 'test-secret' })).toMatchObject({
        statusCode: 200,
        body: { workspaces: [expect.objectContaining({ name })] },
      })
      runtime.dispose()
      const restartedRuntime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot })
      expect(restartedRuntime.workspaces.list()).toEqual([expect.objectContaining({ name })])
      restartedRuntime.dispose()
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })

  test('requires bearer auth and persists created sessions', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-test-'))
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
    const server = createCoreServer({ version: 'test-version', runtime, apiKey: 'test-secret' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port

    try {
      await expect(requestJson(port, '/sessions')).resolves.toEqual({ statusCode: 401, body: { error: 'unauthorized' } })
      const createdWorkspace = await requestJson(port, '/workspaces', { method: 'POST', apiKey: 'test-secret', body: { name: 'Linux managed' } })
      expect(createdWorkspace.statusCode).toBe(201)
      expect(createdWorkspace.body).toMatchObject({ name: 'Linux managed', storageMode: 'managed' })
      await expect(requestJson(port, '/workspaces', { apiKey: 'test-secret' })).resolves.toMatchObject({
        statusCode: 200,
        body: { workspaces: [expect.objectContaining({ name: 'Linux managed' })] },
      })
      await expect(requestJson(port, '/workspaces')).resolves.toMatchObject({ statusCode: 401, body: { error: 'unauthorized' } })

      const created = await requestJson(port, '/sessions', { method: 'POST', apiKey: 'test-secret', body: { workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'Ubuntu session', cwd: configDir } })
      expect(created.statusCode).toBe(201)
      const session = created.body as { id: string; title: string }
      expect(session.title).toBe('Ubuntu session')
      await expect(requestJson(port, '/sessions', { apiKey: 'test-secret' })).resolves.toEqual({ statusCode: 200, body: { sessions: [expect.objectContaining({ id: session.id })] } })
    } finally {
      await closeCoreServer(server)
      runtime.dispose()
      await rm(configDir, { recursive: true, force: true })
    }
  })
})

test('独立 Core 的持久渠道优先，桌面快照不持久化；内置模式仍整表更新临时快照', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-channel-sources-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'work'), desktopWorkspaceIndexPath: join(root, 'agent-workspaces.json'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config, { independent: true })
  const stored = { id: 'shared', provider: 'anthropic' as const, name: 'Core', apiKey: 'fixture-core' }
  const transient = { ...stored, id: 'desktop', apiKey: 'fixture-desktop' }
  try {
    runtime.createChannel(stored)
    runtime.syncDesktopChannels([{ ...stored, apiKey: 'fixture-conflict' }, transient])
    expect(runtime.listChannelConfigs()).toEqual([stored, transient])
    expect(runtime.channels.map(channel => channel.id)).toEqual(['shared', 'desktop'])
    expect(() => runtime.createChannel(transient)).toThrow('渠道 ID 已存在')
    expect(() => runtime.updateChannel(transient.id, { name: 'wrong' })).toThrow()
    expect(() => runtime.deleteChannel(transient.id)).toThrow()
    runtime.updateChannel(stored.id, { name: 'Updated' })
    expect(readCoreChannelStore(root)).toEqual([{ ...stored, name: 'Updated' }])
    runtime.syncDesktopChannels([])
    expect(runtime.listChannelConfigs()).toEqual([{ ...stored, name: 'Updated' }])
    const embedded = createCoreAgentRuntime(config)
    try {
      embedded.syncDesktopChannels([transient])
      expect(embedded.listChannelConfigs()).toEqual([transient])
      embedded.syncDesktopChannels([])
      expect(embedded.listChannelConfigs()).toEqual([])
    } finally { await embedded.shutdown() }
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('owner 写入渠道 OAuth 凭据：新建与重授权都不回传凭据，paired 被拒', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-core-channel-oauth-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces') })
  const owner = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-owner' })
  const paired = createCoreServer({ version: 'fixture', runtime, authorizeRequest: () => true })
  try {
    for (const server of [owner, paired]) await listenCoreServer(server, '127.0.0.1', 0)
    const ownerPort = (owner.address() as AddressInfo).port
    const pairedPort = (paired.address() as AddressInfo).port
    const expires = Date.now() + 3_600_000
    const created = await requestJson(ownerPort, '/channels/oauth', { apiKey: 'fixture-owner', method: 'POST', body: {
      provider: 'xai',
      channel: { name: 'xAI OAuth', models: [{ id: 'grok-4', name: 'Grok 4', enabled: true }] },
      credentials: { access: 'fixture-access', refresh: 'fixture-refresh', expires },
    } })
    expect(created.statusCode).toBe(201)
    expect(created.body).toMatchObject({ name: 'xAI OAuth', provider: 'xai', credentialMode: 'oauth' })
    const channelId = (created.body as { id: string }).id
    expect(JSON.stringify(created.body)).not.toContain('fixture-access')
    expect(JSON.stringify(created.body)).not.toContain('fixture-refresh')
    expect(runtime.listChannelConfigs().find(item => item.id === channelId)?.xaiOAuthCredentials).toEqual({ access: 'fixture-access', refresh: 'fixture-refresh', expires })

    const reauthorized = await requestJson(ownerPort, '/channels/oauth', { apiKey: 'fixture-owner', method: 'POST', body: {
      provider: 'xai', channelId, credentials: { access: 'fixture-access-2', refresh: 'fixture-refresh-2', expires: expires + 1000 },
    } })
    expect(reauthorized.statusCode).toBe(200)
    expect(runtime.listChannelConfigs().find(item => item.id === channelId)?.xaiOAuthCredentials).toEqual({ access: 'fixture-access-2', refresh: 'fixture-refresh-2', expires: expires + 1000 })

    const mismatch = await requestJson(ownerPort, '/channels/oauth', { apiKey: 'fixture-owner', method: 'POST', body: {
      provider: 'openai-codex', channelId, credentials: { access: 'fixture', refresh: 'fixture-refresh', expires },
    } })
    // 渠道 provider 与被写凭据不一致：当前实现统一按「未保存」拒绝（400）。
    expect(mismatch.statusCode).toBe(400)

    const denied = await requestJson(pairedPort, '/channels/oauth', { method: 'POST', body: {
      provider: 'xai', channelId, credentials: { accessToken: 'fixture' },
    } })
    expect(denied.statusCode).toBe(403)

    const ownerCapabilities = ((await requestJson(ownerPort, '/identity', { apiKey: 'fixture-owner' })).body as { capabilities: string[] }).capabilities
    expect(ownerCapabilities).toContain('channels.oauth')
    const pairedCapabilities = ((await requestJson(pairedPort, '/identity')).body as { capabilities: string[] }).capabilities
    expect(pairedCapabilities).not.toContain('channels.oauth')
  } finally {
    await closeCoreServer(owner)
    await closeCoreServer(paired)
    runtime.dispose()
    await rm(configDir, { recursive: true, force: true })
  }
})

test('会话列表默认只下发活动会话，归档视图按需单独取', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-core-session-filter-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true })
  const server = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-owner' })
  try {
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const workspace = runtime.workspaces.createManaged('session-filter')
    const active = runtime.sessions.create({ title: 'active', runtime: 'pi', workspaceId: workspace.id })
    const archived = runtime.sessions.create({ title: 'archived', runtime: 'pi', workspaceId: workspace.id })
    runtime.sessions.updateMeta(archived.id, { archived: true })
    const ids = (body: unknown): string[] => ((body as { sessions?: Array<{ id: string }> }).sessions ?? []).map(session => session.id)
    expect(ids((await requestJson(port, '/sessions', { apiKey: 'fixture-owner' })).body)).toEqual(expect.arrayContaining([active.id, archived.id]))
    expect(ids((await requestJson(port, '/sessions?includeArchived=0', { apiKey: 'fixture-owner' })).body)).toEqual([active.id])
    expect(ids((await requestJson(port, '/sessions?archived=only', { apiKey: 'fixture-owner' })).body)).toEqual([archived.id])
  } finally {
    await closeCoreServer(server)
    runtime.dispose()
    await rm(configDir, { recursive: true, force: true })
  }
})

test('联网搜索凭据只允许 owner 写入，paired 被拒且不回显明文', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-core-chat-tool-credentials-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces'), mockAgent: true })
  const owner = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-owner' })
  const paired = createCoreServer({ version: 'fixture', runtime, authorizeRequest: () => true })
  try {
    await listenCoreServer(owner, '127.0.0.1', 0)
    await listenCoreServer(paired, '127.0.0.1', 0)
    const ownerPort = (owner.address() as AddressInfo).port
    const pairedPort = (paired.address() as AddressInfo).port
    const body = { operation: 'chat_tools_update_credentials', args: ['web-search', { apiKey: 'tvly-owner-key' }] }

    const denied = await requestJson(pairedPort, '/chat/operations', { method: 'POST', body })
    expect(denied.statusCode).toBe(403)
    expect(existsSync(join(configDir, 'web-search.json'))).toBe(false)

    const saved = await requestJson(ownerPort, '/chat/operations', { method: 'POST', body, apiKey: 'fixture-owner' })
    expect(saved.statusCode).toBe(200)
    expect(JSON.stringify(saved.body)).not.toContain('tvly-owner-key')
    const stored = JSON.parse(await readFile(join(configDir, 'web-search.json'), 'utf8')) as { apiKey?: string }
    expect(stored.apiKey).toBe('tvly-owner-key')

    const listed = await requestJson(ownerPort, '/chat/operations', { method: 'POST', body: { operation: 'chat_tools_list', args: [] }, apiKey: 'fixture-owner' })
    expect(listed.statusCode).toBe(200)
    expect(JSON.stringify(listed.body)).not.toContain('tvly-owner-key')
    expect((listed.body as { result: Array<{ meta: { id: string }; available: boolean }> }).result).toEqual([
      expect.objectContaining({ meta: expect.objectContaining({ id: 'web-search' }), available: true }),
    ])
  } finally {
    await closeCoreServer(owner)
    await closeCoreServer(paired)
    runtime.dispose()
    await rm(configDir, { recursive: true, force: true })
  }
})

describe('单引擎外部入口：旧引擎拒绝且确认地址可显式保存', () => {
  test('HTTP 创建与 PATCH 拒绝显式旧引擎/未知值，历史只读不换引擎，确认地址仅接受与 agentBaseUrl 相等的显式值', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'profer-core-3x-run-'))
    const root = join(configDir, 'workspaces')
    const channel = { id: 'dual', name: 'Dual', provider: 'anthropic' as const, apiKey: 'fixture-key', enabled: true, baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid', models: [{ id: 'fixture-model', name: 'Fixture', enabled: true }] }
    const legacyOnly = { id: 'legacy', name: 'Legacy', provider: 'anthropic' as const, apiKey: 'fixture-key', enabled: true, agentRuntimes: ['claude' as const], models: [{ id: 'claude-model', name: 'Claude', enabled: true }] }
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir, workspaceRoot: root, channels: [channel, legacyOnly] })
    const server = createCoreServer({ version: 'test-3x', runtime, apiKey: 'fixture-only' })
    await listenCoreServer(server, '127.0.0.1', 0)
    const port = (server.address() as AddressInfo).port
    const post = (path: string, body: unknown) => requestJson(port, path, { method: 'POST', apiKey: 'fixture-only', body })
    const patch = (path: string, body: unknown) => requestJson(port, path, { method: 'PATCH', apiKey: 'fixture-only', body })
    try {
      const workspace = runtime.workspaces.createManaged('3X 外部入口')
      for (const runtimeValue of ['claude', 'unknown', null, '', 42]) {
        expect(await post('/sessions', { workspaceId: workspace.id, runtime: runtimeValue, channelId: 'dual', modelId: 'fixture-model' })).toMatchObject({ statusCode: 400 })
        expect(await post('/sessions/configured', { workspaceId: workspace.id, runtime: runtimeValue })).toMatchObject({ statusCode: 400 })
      }
      // 旧 Claude-only 勾选的启用渠道配置即用于 Pi Agent。
      expect(await post('/sessions/configured', { workspaceId: workspace.id, channelId: 'legacy' })).toMatchObject({ statusCode: 201, body: { agentRuntime: 'pi', channelId: 'legacy', modelId: 'claude-model' } })
      expect(runtime.sessions.list()).toHaveLength(1)
      // 省略 engine 的新建回退到全新 Pi 会话，不套用旧设置。
      const created = await post('/sessions', { workspaceId: workspace.id, channelId: 'dual', modelId: 'fixture-model' })
      expect(created).toMatchObject({ statusCode: 201, body: { agentRuntime: 'pi' } })
      const sessionId = (created.body as { id: string }).id
      // 显式 pi 是幂等声明；显式 claude/未知拒绝；历史只读不换引擎、不改任何字段。
      expect(await patch(`/sessions/${sessionId}`, { agentRuntime: 'pi' })).toMatchObject({ statusCode: 200, body: { agentRuntime: 'pi' } })
      expect(await patch(`/sessions/${sessionId}`, { agentRuntime: 'claude' })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('不支持指定的执行引擎') } })
      expect(await patch(`/sessions/${sessionId}`, { agentRuntime: 'unknown' })).toMatchObject({ statusCode: 400 })
      const before = runtime.sessions.getMeta(sessionId)!
      runtime.sessions.updateMeta(sessionId, { agentRuntime: 'claude' })
      expect(await patch(`/sessions/${sessionId}`, { agentRuntime: 'pi', title: '被拒绝的标题' })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('仅可查看或导出') } })
      expect(runtime.sessions.getMeta(sessionId)).toMatchObject({ agentRuntime: 'claude', title: before.title })
      runtime.sessions.updateMeta(sessionId, { agentRuntime: undefined })
      expect(await patch(`/sessions/${sessionId}`, { agentRuntime: 'pi' })).toMatchObject({ statusCode: 400, body: { error: expect.stringContaining('仅可查看或导出') } })
      expect(runtime.sessions.getMeta(sessionId)?.agentRuntime).toBeUndefined()
      // 渠道确认：只接受与 agentBaseUrl 完全相等的显式值；不符/旧值/清空拒绝，数据不被修改。
      expect(await patch('/channels/dual', { confirmedPiAgentBaseUrl: 'https://agent.invalid' })).toMatchObject({ statusCode: 200, body: { confirmedPiAgentBaseUrl: 'https://agent.invalid' } })
      const storedAfterConfirm = runtime.listChannelConfigs().find(item => item.id === 'dual')!
      expect(storedAfterConfirm.confirmedPiAgentBaseUrl).toBe('https://agent.invalid')
      for (const bad of [{ confirmedPiAgentBaseUrl: 'https://other.invalid' }, { confirmedPiAgentBaseUrl: null }, { confirmedPiAgentBaseUrl: '' }, { confirmedPiAgentBaseUrl: 'https://agent.invalid', agentBaseUrl: 'https://changed.invalid' }, { confirmedPiAgentBaseUrl: 'https://legacy.invalid', apiKey: 'should-not-write' }]) {
        expect((await patch('/channels/dual', bad)).statusCode).toBe(400)
      }
      expect(runtime.listChannelConfigs().find(item => item.id === 'dual')).toEqual(storedAfterConfirm)
      expect(await patch('/channels/dual', { agentBaseUrl: 'https://changed.invalid' })).toMatchObject({ statusCode: 200 })
      expect(runtime.listChannelConfigs().find(item => item.id === 'dual')?.confirmedPiAgentBaseUrl).toBeUndefined()
      expect(await patch('/channels/dual', { agentBaseUrl: 'https://changed.invalid', confirmedPiAgentBaseUrl: 'https://changed.invalid' })).toMatchObject({ statusCode: 200, body: { confirmedPiAgentBaseUrl: 'https://changed.invalid' } })
      expect(runtime.listChannelConfigs().find(item => item.id === 'dual')?.confirmedPiAgentBaseUrl).toBe('https://changed.invalid')
      // POST /channels 同样保存显式且与 agentBaseUrl 完全相等的确认值，并拒绝不匹配/空值/清空（不创建渠道、不改已确认数据）。
      const newChannel = { name: 'Created', provider: 'anthropic', apiKey: 'fixture-key', enabled: true, baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid', models: [{ id: 'fixture-model', name: 'Fixture', enabled: true }] }
      const countBeforeCreate = runtime.listChannelConfigs().length
      for (const bad of [
        { confirmedPiAgentBaseUrl: 'https://other.invalid' },
        { confirmedPiAgentBaseUrl: '' },
        { confirmedPiAgentBaseUrl: null },
        { agentBaseUrl: undefined, confirmedPiAgentBaseUrl: 'https://agent.invalid' },
      ]) expect((await post('/channels', { ...newChannel, ...bad })).statusCode).toBe(400)
      expect(runtime.listChannelConfigs()).toHaveLength(countBeforeCreate)
      const createdChannel = await post('/channels', { ...newChannel, confirmedPiAgentBaseUrl: 'https://agent.invalid' })
      expect(createdChannel).toMatchObject({ statusCode: 201, body: { agentBaseUrl: 'https://agent.invalid', confirmedPiAgentBaseUrl: 'https://agent.invalid' } })
      const createdChannelId = (createdChannel.body as { id: string }).id
      expect(runtime.listChannelConfigs().find(item => item.id === createdChannelId)?.confirmedPiAgentBaseUrl).toBe('https://agent.invalid')
      // POST→GET：已保存的确认经 GET /channels 可读到（不因创建后丢失）。
      const listed = await requestJson(port, '/channels', { apiKey: 'fixture-only' })
      expect((listed.body as { channels: Array<{ id: string; confirmedPiAgentBaseUrl?: string }> }).channels.find(item => item.id === createdChannelId)?.confirmedPiAgentBaseUrl).toBe('https://agent.invalid')
      // 省略确认时新建渠道不写确认值（未被确认的独立地址不自动获得授权）。
      const plain = await post('/channels', newChannel)
      expect(plain).toMatchObject({ statusCode: 201 })
      expect((plain.body as { confirmedPiAgentBaseUrl?: string }).confirmedPiAgentBaseUrl).toBeUndefined()
    } finally { await closeCoreServer(server); await runtime.shutdown(); await rm(configDir, { recursive: true, force: true }) }
  }, 20000)
})
