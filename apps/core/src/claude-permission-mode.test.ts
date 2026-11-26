import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRunLedger } from '@profer/agent-runtime'
import { createFileRunLedgerPort } from '@profer/session-store'
import { writeCoreChannelStore } from './channel-store'
import { createCoreAgentRuntime } from './runtime'
import type { ClaudeAgentQueryOptions } from '@profer/agent-provider-claude'
import { createClaudeSdkDouble } from '../../../packages/agent-provider-claude/test-hosts/claude-sdk-double'

// 外部SDK和进程替身；真实Core、Coordinator、adapter和文件账本。无网络/真实模型。
test('Core Claude 模式同步成功才保存，失败停止原Run并保留权威模式', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-claude-mode-'))
  const sdk = createClaudeSdkDouble()
  const apiKey = 'fixture-core-owned-key'
  writeCoreChannelStore(root, [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey, agentRuntimes: ['claude'],
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude', enabled: true }] }])
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') },
    { independent: true, claude: { sdkLoader: async () => sdk.module, spawnProcess: sdk.spawnProcess } })
  const workspace = runtime.workspaces.createManaged('测试工作区')
  await writeFile(join(root, 'workspaces', workspace.slug, 'agent-presets.json'), JSON.stringify({ presets: [{ id: 'plan-only', name: 'Plan', description: 'strict fixture', version: '1', permissionMode: 'plan', createdAt: 0, updatedAt: 0 }] }))
  const session = runtime.createConfiguredSession({ workspaceId: workspace.id,
    title: 'Claude mode fixture', runtime: 'claude', channelId: 'offline', presetId: 'plan-only' })
  try {
    const handle = runtime.coordinator.run(runtime.createQuery(session, 'offline fixture', { permissionModeOverride: 'bypassPermissions', userPermissionMode: 'bypassPermissions', permissionModeSource: 'user' } as never))
    const deadline = Date.now() + 3000
    while (!sdk.state.options && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    // 官方 anthropic 渠道 + claude-sonnet-4 代际属于已验证 1M 组合：Core 与桌面一样下发 `[1m]` 变体和 beta。
    expect(sdk.state.options).toMatchObject({ model: 'claude-sonnet-4-5[1m]', betas: ['context-1m-2025-08-07'], env: { ANTHROPIC_API_KEY: apiKey } })
    expect(sdk.state.options!.permissionMode).toBe('plan')
    expect(sdk.state.options!.allowedTools).not.toContain('Write')
    expect(sdk.state.options!.allowedTools).not.toContain('mcp__planning__*')
    const canUseTool = sdk.state.options!.canUseTool as NonNullable<ClaudeAgentQueryOptions['canUseTool']>
    expect((await canUseTool('EnterPlanMode', {}, { signal: new AbortController().signal })).behavior).toBe('allow')
    expect(runtime.sessions.getMeta(session.id)?.permissionModeSource).toBe('preset')
    const revision = runtime.sessions.getMeta(session.id)?.revision ?? 0
    const raised = await runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' }, revision)
    expect(raised).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
    expect(runtime.permissions.getMode(session.id)).toBe('bypassPermissions')
    const changed = await runtime.updateSessionMeta(session.id, { permissionMode: 'plan' }, raised.revision)
    expect(changed.permissionMode).toBe('plan')
    expect(sdk.state.permissionModeCalls).toEqual(['plan', 'bypassPermissions', 'plan'])
    sdk.state.permissionModeError = new Error('fixture SDK mode rejected')
    await expect(runtime.updateSessionMeta(session.id, { permissionMode: 'bypassPermissions' }, changed.revision)).rejects.toThrow('fixture SDK mode rejected')
    expect(runtime.sessions.getMeta(session.id)?.permissionMode).toBe('plan')
    expect(runtime.coordinator.isRunning(session.id)).toBe(false)
    expect((await handle.promise).status).toBe('stopped')
    expect(sdk.state.closeCalls).toBeGreaterThan(0)
  } finally {
    if (runtime.coordinator.isRunning(session.id)) await runtime.coordinator.stopAndWait(session.id)
    runtime.dispose()
    sdk.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('Claude 模式同步迟到失败不停止同会话的新Run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-claude-mode-race-'))
  const sdk = createClaudeSdkDouble()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'unused' }],
  }, { claude: { sdkLoader: async () => sdk.module, spawnProcess: sdk.spawnProcess } })
  const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'mode race', runtime: 'claude', channelId: 'offline', permissionMode: 'auto' })
  let release = () => {}
  try {
    const first = runtime.coordinator.run(runtime.createQuery(session, 'first'))
    const waitFor = async (check: () => boolean) => {
      const deadline = Date.now() + 2500
      while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      expect(check()).toBe(true)
    }
    await waitFor(() => sdk.state.options !== undefined)
    sdk.state.permissionModeWait = new Promise<void>(resolve => { release = resolve })
    const updating = runtime.updateSessionMeta(session.id, { permissionMode: 'plan' }, runtime.sessions.getMeta(session.id)?.revision)
    const outcome = updating.then(() => 'unexpected success', error => String(error))
    await waitFor(() => sdk.state.permissionModeCalls.length === 1)
    sdk.push({ type: 'result', subtype: 'success', session_id: 'first-sdk', terminal_reason: 'completed' })
    expect(await first.promise).toEqual({ status: 'completed' })
    const oldOptions = sdk.state.options
    const second = runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'second'))
    await waitFor(() => sdk.state.options !== oldOptions)
    release()
    expect(await outcome).toContain('已结束或被替换')
    expect(runtime.coordinator.isRunning(session.id)).toBe(true)
    expect(runtime.sessions.getMeta(session.id)?.permissionMode).toBe('auto')
    sdk.push({ type: 'result', subtype: 'success', session_id: 'second-sdk', terminal_reason: 'completed' })
    expect(await second.promise).toEqual({ status: 'completed' })
    const ledger = new AgentRunLedger(createFileRunLedgerPort(join(root, 'core-agent-runs.json')))
    expect(ledger.list().map(run => run.status)).toEqual(['completed', 'completed'])
  } finally {
    release()
    if (runtime.coordinator.isRunning(session.id)) await runtime.coordinator.stopAndWait(session.id)
    runtime.dispose()
    sdk.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
