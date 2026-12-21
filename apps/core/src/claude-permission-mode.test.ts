import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRunLedger } from '@profer/agent-runtime'
import { createFileRunLedgerPort } from '@profer/session-store'
import { capturePiQueries, importClaudeHistory } from './pi-query-fixture'
import { writeCoreChannelStore } from './channel-store'
import { createCoreAgentRuntime } from './runtime'

// Pi 真实装配 + 脚本化 provider 入口（capturePiQueries 只替换 PiAgentAdapter.prototype.query）。
// 真实 Core、Coordinator、provider bridge、权限端口与文件账本；无 SDK double、无网络、无真实模型。
test('Core 权限模式修改成功才保存；运行中的 Pi 会话按权威模式读取并在创建前获得 canUseTool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-permission-mode-'))
  const apiKey = 'fixture-core-owned-key'
  writeCoreChannelStore(root, [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey, agentRuntimes: ['pi'],
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude', enabled: true }] }])
  const capture = capturePiQueries()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') }, { independent: true })
  const workspace = runtime.workspaces.createManaged('测试工作区')
  await writeFile(join(root, 'workspaces', workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [{ id: 'plan-only', name: 'Plan', description: 'strict fixture', version: '1', permissionMode: 'plan', createdAt: 0, updatedAt: 0 }] }))
  const session = runtime.createConfiguredSession({ workspaceId: workspace.id,
    title: 'Pi permission mode fixture', runtime: 'pi', channelId: 'offline', presetId: 'plan-only' })
  try {
    const { promise: release, resolve: releaseProvider } = Promise.withResolvers<void>()
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
    capture.onCall = async () => { markEntered(); await release }
    let handle
    try {
      handle = runtime.coordinator.run(runtime.createQuery(session, 'offline fixture', { permissionModeOverride: 'bypassPermissions', userPermissionMode: 'bypassPermissions', permissionModeSource: 'user' } as never))
      await entered
      // 1M 组合与凭据都按真实 Pi 装配下发（会话预设/用户覆盖不得改变端点与凭据）。
      expect(capture.calls.at(-1)).toMatchObject({ model: 'claude-sonnet-4-5', agentRuntime: 'pi', apiKey, permissionMode: 'plan' })
      expect(typeof capture.calls.at(-1)?.getPermissionMode).toBe('function')
      // 预设权威模式：plan 下 canUseTool 必须拒绝写工具与未注册的 planning 包装名。
      const preparedCanUseTool = (capture.calls.at(-1) as { prepared?: { canUseTool?: (name: string, input: Record<string, unknown>, options: { signal: AbortSignal; toolUseID?: string }) => Promise<{ behavior: string; message?: string }> } } | undefined)?.prepared?.canUseTool
      expect(typeof preparedCanUseTool).toBe('function')
      const canUseTool = (name: string, input: Record<string, unknown>, options: { signal: AbortSignal; toolUseID?: string }) => preparedCanUseTool!(name, input, options)
      expect((await canUseTool!('Write', {}, { signal: new AbortController().signal, toolUseID: 't1' })).behavior).toBe('deny')
      expect((await canUseTool!('mcp__planning__update_todo', {}, { signal: new AbortController().signal, toolUseID: 't2' })).behavior).toBe('deny')
      // Pi 语义：plan 模式下 EnterPlanMode 允许（已是计划），写工具与未注册的 planning 包装名拒绝。
      expect((await canUseTool!('EnterPlanMode', {}, { signal: new AbortController().signal, toolUseID: 't3' })).behavior).toBe('allow')
      expect(runtime.sessions.getMeta(session.id)?.permissionModeSource).toBe('preset')
      const revision = runtime.sessions.getMeta(session.id)?.revision ?? 0
      const raised = await runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' }, revision)
      expect(raised).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
      expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
      // 运行中收紧：canUseTool 实时读取 getPermissionMode，下一工具按新权威模式拒绝。
      const changed = await runtime.updateSessionMeta(session.id, { permissionMode: 'plan' }, raised.revision)
      expect(changed.permissionMode).toBe('plan')
      expect(capture.calls.at(-1)?.getPermissionMode?.()).toBe('plan')
      expect((await canUseTool!('Write', {}, { signal: new AbortController().signal, toolUseID: 't4' })).behavior).toBe('deny')
      // 失败模式修改：无效值在写盘前拒绝，权威模式与运行状态不变。
      await expect(runtime.updateSessionMeta(session.id, { permissionMode: 'not-a-mode' as never }, changed.revision)).rejects.toThrow('无效的权限模式')
      expect(runtime.sessions.getMeta(session.id)?.permissionMode).toBe('plan')
      expect(runtime.coordinator.isRunning(session.id)).toBe(true)
      releaseProvider()
      expect((await handle.promise).status).toBe('completed')
    } finally { releaseProvider() }
  } finally {
    if (runtime.coordinator.isRunning(session.id)) await runtime.coordinator.stopAndWait(session.id)
    runtime.dispose()
    capture.restore()
    await rm(root, { recursive: true, force: true })
  }
})

test('显式 Claude 会话不获得权限同步与执行；Pi 同会话新 Run 独立完成', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-permission-mode-race-'))
  const capture = capturePiQueries()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'unused' }],
  })
  const workspaceId = (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id
  const session = runtime.sessions.create({ workspaceId, title: 'mode race', runtime: 'pi', channelId: 'offline', permissionMode: 'auto' })
  try {
    // 反例：存量 Claude 历史会话，权限修改与执行都不得产生 provider 调用。
    const claudeHistory = await importClaudeHistory(runtime, workspaceId, { title: 'claude history' })
    expect(claudeHistory.agentRuntime).toBe('claude')
    const queriesBefore = capture.calls.length
    // 执行拒绝：不产生 run、不写账本。
    expect(() => runtime.createQuery(claudeHistory, 'must not run')).toThrow('请新建 Pi 会话')
    expect(capture.calls.length).toBe(queriesBefore)
    expect(runtime.coordinator.isRunning(claudeHistory.id)).toBe(false)
    expect(runtime.sessions.readMessages(claudeHistory.id)).toHaveLength(0)
    // 旧 Claude 会话的权限元数据修改也被拒绝（不写非 title 元数据），且不触发任何执行。
    await expect(runtime.updateSessionMeta(claudeHistory.id, { permissionMode: 'plan' })).rejects.toThrow('仅可查看或导出')
    expect(runtime.sessions.getMeta(claudeHistory.id)).toMatchObject({ agentRuntime: 'claude' })
    expect(capture.calls.length).toBe(queriesBefore)
    // Pi 会话：两个连续 Run 都完整完成并各自入账。
    const first = runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'first'))
    expect(await first.promise).toEqual({ status: 'completed' })
    const second = runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'second'))
    expect(await second.promise).toEqual({ status: 'completed' })
    expect(capture.calls).toHaveLength(2)
    const ledger = new AgentRunLedger(createFileRunLedgerPort(join(root, 'core-agent-runs.json')))
    expect(ledger.list().map(run => run.status)).toEqual(['completed', 'completed'])
  } finally {
    if (runtime.coordinator.isRunning(session.id)) await runtime.coordinator.stopAndWait(session.id)
    runtime.dispose()
    capture.restore()
    await rm(root, { recursive: true, force: true })
  }
})
