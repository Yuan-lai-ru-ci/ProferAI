import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentSessionUiProjection } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { createCoreNativeSessionPorts } from './native-session-store'
import { resolveCorePreset } from './preset-resources'
import { importClaudeHistory } from './pi-query-fixture'

for (const sourceKind of ['user', 'legacy', 'delegated-user', 'delegated-preset', 'delegated-missing'] as const) {
  test(`Core fork ${sourceKind} 的持久权限、来源、UI 与实际执行一致`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-fork-permission-'))
    const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
    let runtime = createCoreAgentRuntime(config)
    try {
      const workspace = runtime.workspaces.createManaged('fork permission')
      const delegated = sourceKind.startsWith('delegated-')
      await writeFile(join(config.workspaceRoot, workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [{
        id: 'fork-fixture', name: 'Fork fixture', description: 'permission fixture', version: '1', createdAt: 0, updatedAt: 0,
        permissionMode: delegated ? 'bypassPermissions' : 'plan',
      }] }))
      const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'source', runtime: 'pi', presetId: 'fork-fixture' })
      if (sourceKind === 'user') await runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' })
      else runtime.sessions.updateMeta(session.id, {
        permissionMode: 'bypassPermissions', permissionModeSource: sourceKind === 'delegated-user' ? 'user' : sourceKind === 'legacy' ? undefined : 'preset',
      })
      if (delegated && sourceKind !== 'delegated-missing') {
        const policy = resolveCorePreset(config, runtime.sessions.getMeta(session.id)!, workspace).policy
        await writeFile(join(root, 'core-delegations.json'), JSON.stringify({ version: 1, operations: [], records: [{
          schemaVersion: 1, delegationId: 'fork-delegation', parentSessionId: 'fixture-parent', childSessionId: session.id,
          status: 'completed', blockedEvents: [], parentPolicy: { ...policy, permissionMode: 'auto' },
        }] }))
      }
      if (delegated) runtime.sessions.updateMeta(session.id, { sourceDelegationId: 'fork-delegation' })
      const source = runtime.sessions.getMeta(session.id)!
      const expectedMode = sourceKind === 'user' ? 'bypassPermissions' : delegated ? 'auto' : 'plan'
      const expectedSource = sourceKind === 'user' ? 'user' : 'preset'
      const ports = createCoreNativeSessionPorts({ config, sessions: runtime.sessions, workspaces: runtime.workspaces, busy: () => false })
      if (sourceKind === 'delegated-missing') {
        const before = runtime.sessions.list()
        expect(() => ports.createFork(source, [], {})).toThrow('委派缺少持久化父级能力上限')
        expect(runtime.sessions.list()).toEqual(before)
        return
      }
      // 对方传入的 fork artifact patch 不能覆盖宿主计算的权限来源。
      const fork = ports.createFork(source, [], { permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
      expect(fork).toMatchObject({ permissionMode: expectedMode, permissionModeSource: expectedSource })
      expect(fork.sourceDelegationId).toBeUndefined()
      expect(runtime.sessions.getMeta(source.id)).toEqual(source)
      expect(buildAgentSessionUiProjection(fork)).toMatchObject({ permissionMode: expectedMode, permissionModeSource: expectedSource })
      expect(runtime.permissions.getMode(fork.id)).toBe(expectedMode)
      runtime.dispose()
      runtime = createCoreAgentRuntime(config)
      expect(runtime.sessions.getMeta(fork.id)).toMatchObject({ permissionMode: expectedMode, permissionModeSource: expectedSource })
      expect(runtime.permissions.getMode(fork.id)).toBe(expectedMode)
    } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
  })
}

test('旧 Claude 历史只读：原生生分叉与回退拒绝且不改源消息/原生文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-legacy-readonly-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('legacy-readonly')
    // 单引擎后不再能直接建 claude 会话：先创建一个空 Pi 会话并移除，让权威索引先落盘
    // （导入入口要求权威索引已存在，否则索引缺失但历史数据仍在会被判为损坏）。
    const probe = runtime.sessions.create({ title: 'probe', runtime: 'pi', workspaceId: workspace.id })
    runtime.sessions.remove(probe.id)
    // 再经正式归档导入入口构造存量 claude 历史与四条消息，并挂旧原生会话身份。
    const session = await importClaudeHistory(runtime, workspace.id, { title: 'legacy', messages: [
      { type: 'user', uuid: 'u1', session_id: 'native-legacy-fork', parent_tool_use_id: null, message: { role: 'user', content: 'old' } },
      { type: 'assistant', uuid: 'a1', session_id: 'native-legacy-fork', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
      { type: 'user', uuid: 'u2', session_id: 'native-legacy-fork', parent_tool_use_id: null, message: { role: 'user', content: 'second' } },
      { type: 'assistant', uuid: 'a2', session_id: 'native-legacy-fork', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] } },
    ] })
    runtime.sessions.updateMeta(session.id, { sdkSessionId: 'native-legacy-fork' })
    const nativeDir = join(root, 'sdk-config', 'projects', 'cwd-fixture')
    mkdirSync(nativeDir, { recursive: true })
    const nativeFile = join(nativeDir, 'native-legacy-fork.jsonl')
    const nativeBytes = ['u1', 'a1', 'u2', 'a2'].map(uuid => JSON.stringify({ uuid, type: uuid.startsWith('u') ? 'user' : 'assistant', cwd: root })).join('\n') + '\n'
    writeFileSync(nativeFile, nativeBytes)
    const beforeMessages = runtime.sessions.readMessages(session.id)
    const call = (op: string, input: Record<string, unknown> = {}) => runtime.nativeOperations.operation(session.id, op, input)
    const revision = runtime.nativeSessions.snapshot(session.id).revision

    // 旧 Claude 原生分叉：拒绝，不新增会话，不动源消息。
    await expect(call('fork', { upToMessageUuid: 'a1', revision })).rejects.toThrow('只读')
    expect(runtime.sessions.list().filter(item => item.id !== session.id)).toHaveLength(0)
    expect(runtime.sessions.readMessages(session.id)).toEqual(beforeMessages)

    // 旧 Claude 原生回退：计划即不可用，执行不会截断历史。
    await expect(call('rewind', { assistantMessageUuid: 'a1' })).rejects.toThrow('只读')
    await expect(call('rewind_prepare', { target: { kind: 'message', messageUuid: 'a1' }, mode: 'conversation' })).rejects.toThrow('Claude 历史只读')
    expect(runtime.sessions.readMessages(session.id)).toEqual(beforeMessages)

    // 原生文件与身份保持原样。
    expect(readFileSync(nativeFile, 'utf8')).toBe(nativeBytes)
    expect(runtime.sessions.getMeta(session.id)).toMatchObject({ agentRuntime: 'claude', sdkSessionId: 'native-legacy-fork' })
  } finally { runtime.dispose(); await rm(root, { recursive: true, force: true }) }
})
