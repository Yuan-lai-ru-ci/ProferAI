import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgentAdapter, type PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { AgentThinkingLevel, SDKMessage } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

// 捕获 Core 交给 provider 的真实准备参数；外部模型/进程用替身，禁止联网。
test('Core Pi 下一轮应用会话覆盖、预设与所属Core默认推理设置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-reasoning-pi-'))
  const calls: PiAgentQueryOptions[] = []
  const query = spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(async function* (input) {
    calls.push(input)
    yield { type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(), usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 } as SDKMessage
  })
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'offline', name: 'offline', provider: 'openai-codex', apiKey: 'unused' }],
  })
  try {
    await writeFile(join(root, 'settings.json'), JSON.stringify({ agentThinking: { type: 'enabled' }, agentEffort: 'medium' }))
    await writeFile(join(root, 'agent-presets.json'), JSON.stringify({ presets: [
      { id: 'reasoning', name: 'reasoning', description: '离线推理夹具', createdAt: 0, updatedAt: 0, effort: 'low', promptSections: [], skillSlugs: [], mcpServerNames: [] },
    ] }))
    const session = runtime.sessions.create({ workspaceId: (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id, title: 'reasoning', runtime: 'pi', channelId: 'offline',
      presetReference: { presetId: 'reasoning', presetScope: 'user-global' } })
    const run = async () => {
      const outcome = await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'offline reasoning fixture')).promise
      expect(outcome).toEqual({ status: 'completed' })
      return calls.at(-1)!
    }
    expect(await run()).toMatchObject({ thinkingLevel: 'low', codexFastMode: false })
    await runtime.updateSessionMeta(session.id, { agentEffort: 'max', codexFastMode: true })
    expect(await run()).toMatchObject({ thinkingLevel: 'xhigh', codexFastMode: true })
    await runtime.updateSessionMeta(session.id, { openAIThinkingLevel: 'off' })
    expect(await run()).toMatchObject({ thinkingLevel: 'off', openAIThinkingLevel: 'off', codexFastMode: true })
    await runtime.updateSessionMeta(session.id, { agentEffort: null, openAIThinkingLevel: null, codexFastMode: false })
    const cleared = await run()
    expect(cleared).toMatchObject({ thinkingLevel: 'low', codexFastMode: false })
    expect(cleared.openAIThinkingLevel).toBeUndefined()
    await writeFile(join(root, 'agent-presets.json'), JSON.stringify({ presets: [
      { id: 'reasoning', name: 'reasoning', description: '离线推理夹具', createdAt: 0, updatedAt: 0, promptSections: [], skillSlugs: [], mcpServerNames: [] },
    ] }))
    expect(await run()).toMatchObject({ thinkingLevel: 'medium' })
    await writeFile(join(root, 'settings.json'), JSON.stringify({ agentThinking: { type: 'disabled' }, agentEffort: 'high' }))
    expect(await run()).toMatchObject({ thinkingLevel: 'off' })
  } finally {
    await runtime.shutdown()
    query.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('Core Pi 会话effort覆盖预设，清空覆盖后下一轮恢复预设默认；显式 Claude 会话在 provider 前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-reasoning-pi-override-'))
  const { capturePiQueries, importClaudeHistory } = await import('./pi-query-fixture')
  const capture = capturePiQueries()
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'offline', name: 'offline', provider: 'openai-codex', apiKey: 'unused' }],
  })
  try {
    await writeFile(join(root, 'agent-presets.json'), JSON.stringify({ presets: [
      { id: 'reasoning', name: 'reasoning', description: '离线推理夹具', createdAt: 0, updatedAt: 0, effort: 'low', promptSections: [], skillSlugs: [], mcpServerNames: [] },
    ] }))
    // 工作区身份必须由真实创建结果提供（新建 run 的 workspaceId 来自已创建的会话，不用可空字段）。
    const workspaceId = (runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')).id
    const session = runtime.sessions.create({ workspaceId, title: 'reasoning', runtime: 'pi', channelId: 'offline',
      presetReference: { presetId: 'reasoning', presetScope: 'user-global' } })
    const run = async (expected: AgentThinkingLevel) => {
      const before = capture.calls.length
      expect(await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, 'offline effort fixture')).promise).toEqual({ status: 'completed' })
      expect(capture.calls.length).toBe(before + 1)
      expect(capture.calls.at(-1)?.thinkingLevel).toBe(expected)
    }
    await runtime.updateSessionMeta(session.id, { agentEffort: 'max' })
    await run('xhigh')
    await runtime.updateSessionMeta(session.id, { agentEffort: null })
    await run('low')
    // 反例：存量显式 Claude 历史会话不得再进入 provider 执行，也不产生任何 Pi 查询。
    const claudeHistory = await importClaudeHistory(runtime, workspaceId, {
      title: 'claude history',
      messages: [{ type: 'user', uuid: 'u1', session_id: 'claude-history', parent_tool_use_id: null, message: { role: 'user', content: 'old' } } as never],
    })
    expect(claudeHistory.agentRuntime).toBe('claude')
    const queriesBefore = capture.calls.length
    expect(() => runtime.createQuery(claudeHistory, 'must not run')).toThrow('请新建 Pi 会话')
    expect(capture.calls.length).toBe(queriesBefore)
  } finally { await runtime.shutdown(); capture.restore(); await rm(root, { recursive: true, force: true }) }
}, 20000)
