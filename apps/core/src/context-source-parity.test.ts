import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'
import { resolveCoreProjectContext } from './project-context'
import { importClaudeHistory } from './pi-query-fixture'
import { ModelRuntime, createScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'

test('context source manifest is explicit for Pi; a Claude-tagged history no longer runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-source-'))
  const project = join(root, 'project')
  await mkdir(project)
  await writeFile(join(project, 'AGENTS.md'), 'PI_ROOT_INTENT')
  await writeFile(join(project, 'CLAUDE.md'), 'CLAUDE_ROOT_INTENT')
  const config = { coreId: 'owner', configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0 }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.bindProject({ rootPath: project }).workspace
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'source', runtime: 'pi' })
    const pi = resolveCoreProjectContext({ config, workspaces: runtime.workspaces, session, cwd: project })
    expect(pi.sourceManifest.projectRules).toMatchObject({ loader: 'pi-explicit', candidatePriority: ['AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] })
    expect(pi.sourceManifest.projectRules.files[0]).toMatchObject({ path: realpathSync(join(project, 'AGENTS.md')), kind: 'agents' })
    // 存量 Claude 会话的上下文清单仍可读（历史保真），但执行入口拒绝，不再进入 Claude SDK 发现。
    const claude = resolveCoreProjectContext({ config, workspaces: runtime.workspaces, session: { ...session, agentRuntime: 'claude' }, cwd: project })
    expect(claude.sourceManifest.projectRules).toMatchObject({ loader: 'claude-sdk', settingSources: ['project'], files: [] })
    const claudeSession = await importClaudeHistory(runtime, workspace.id, { title: 'claude history' })
    expect(claudeSession.agentRuntime).toBe('claude')
    expect(() => runtime.createQuery(claudeSession, 'must not run')).toThrow('请新建 Pi 会话')
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('real Pi adapter receives project intent through its native loader; usage reaches Core events and survives restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-parity-'))
  const project = join(root, 'project')
  await mkdir(project)
  await writeFile(join(project, 'CLAUDE.md'), 'EQUIVALENT_PROJECT_INTENT: keep fixture offline')
  const config = { coreId: 'owner', configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0,
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic' as const, apiKey: 'fixture-not-real', baseUrl: 'https://api.anthropic.com' }] }
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['offline done'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  let runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.bindProject({ rootPath: project }).workspace
    const pi = runtime.sessions.create({ workspaceId: workspace.id, title: 'pi', runtime: 'pi', channelId: 'offline', modelId: 'claude-sonnet-4-5' })
    const events: any[] = []
    runtime.subscribe(event => events.push(event))
    const piHandle = runtime.coordinator.run(runtime.createQuery(pi, 'inspect fixture', { startedAt: 777 }))
    expect(await piHandle.promise).toEqual({ status: 'completed' })
    expect(transport.calls[0]?.systemPrompt).toContain('EQUIVALENT_PROJECT_INTENT')
    const reading = await runtime.nativeOperations.operation(pi.id, 'context_usage') as Record<string, unknown>
    expect(reading).toMatchObject({ coreId: 'owner', sessionId: pi.id, inputTokens: 10, startedAt: 777 })
    expect(typeof reading.runId).toBe('string')
    const manifest = JSON.parse(await readFile(join(root, 'session-workspaces', pi.id, '.context', 'context-sources.json'), 'utf8'))
    expect(manifest).toMatchObject({ coreId: 'owner', sessionId: pi.id, runId: reading.runId, runtime: 'pi', projectRules: { loader: 'pi-explicit', files: [expect.objectContaining({ kind: 'claude', path: realpathSync(join(project, 'CLAUDE.md')) })] } })
    expect(events.some(event => event.payload?.kind === 'sdk_message' && event.payload?.contextUsage?.inputTokens === 10 && event.payload.runId === reading.runId && event.payload.startedAt === 777)).toBe(true)
    // 反例：显式 Claude 历史会话不执行，也不产生 context-sources 清单。
    const claude = await importClaudeHistory(runtime, workspace.id, { title: 'claude history' })
    expect(claude.agentRuntime).toBe('claude')
    expect(() => runtime.createQuery(claude, 'inspect fixture')).toThrow('请新建 Pi 会话')
    await expect(readFile(join(root, 'session-workspaces', claude.id, '.context', 'context-sources.json'), 'utf8')).rejects.toThrow()
    await runtime.shutdown()
    runtime = createCoreAgentRuntime(config)
    expect(await runtime.nativeOperations.operation(pi.id, 'context_usage')).toEqual(reading)
  } finally {
    await runtime.shutdown(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
})

test('explicit Core compact reaches the Pi manual compaction branch, not a normal model prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-compact-adapter-'))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['must not run'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const config = { coreId: 'owner', configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0,
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic' as const, apiKey: 'fixture-not-real', baseUrl: 'https://api.anthropic.com' }] }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('compact')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'compact', runtime: 'pi', channelId: 'offline', modelId: 'claude-sonnet-4-5' })
    const messages: any[] = []
    runtime.subscribe(event => { if ((event.payload as any)?.kind === 'sdk_message') messages.push((event.payload as any).message) })
    expect(await runtime.coordinator.run(runtime.createQuery(session, '/compact', { compactRequest: true })).promise).toEqual({ status: 'completed' })
    expect(transport.calls).toHaveLength(0)
    expect(messages.some(message => message.type === 'system' && ['compact_skipped', 'compact_noop'].includes(message.subtype))).toBe(true)
    expect(await runtime.nativeOperations.operation(session.id, 'context_usage')).toBeNull()
  } finally {
    await runtime.shutdown(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
})
