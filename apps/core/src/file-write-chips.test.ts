import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeAgentAdapter } from '@profer/agent-provider-claude'
import { PiAgentAdapter, type PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { AgentQueryInput, SDKMessage } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

for (const provider of ['pi', 'claude'] as const) {
  test(`Core ${provider} 写入与观察按工具挂载，回放保留且不跨轮串用`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'profer-core-chips-'))
    const file = join(root, 'session-workspaces', 'fixture', 'report.md')
    let turn = 0
    let roots: string[] | undefined
    async function* query(input: AgentQueryInput): AsyncIterable<SDKMessage> {
      const options = input as PiAgentQueryOptions
      roots = options.additionalDirectories
      if (++turn === 1) {
        const write = provider === 'pi' ? options.onFileWrite : options.onFileChangeObserved
        write?.('one', { path: file, source: 'write' })
        write?.('two', { path: file, source: 'edit' })
        write?.('internal', { path: join(root, 'session-workspaces', 'fixture', '.context', 'plan.md'), source: 'write' })
        if (provider === 'pi') options.onFileChangeObserved?.('one', { path: `${file}.log`, source: 'bash' })
      }
      yield { type: 'user', session_id: input.sessionId, uuid: crypto.randomUUID(), parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: turn === 1 ? 'one' : 'two', content: 'ok' }] } } as SDKMessage
      yield { type: 'result', subtype: 'success', session_id: input.sessionId, uuid: crypto.randomUUID(), usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 } as SDKMessage
    }
    const spy = provider === 'pi' ? spyOn(PiAgentAdapter.prototype, 'query').mockImplementation(query)
      : spyOn(ClaudeAgentAdapter.prototype, 'query').mockImplementation(query)
    const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
      channels: [{ id: 'offline', name: 'offline', provider: provider === 'pi' ? 'openai-codex' : 'anthropic', apiKey: 'unused' }] })
    try {
      const workspace = runtime.workspaces.list()[0] ?? runtime.workspaces.createManaged('测试工作区')
      const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'chips', runtime: provider, channelId: 'offline' })
      for (const prompt of ['first', 'second']) {
        expect(await runtime.coordinator.run(runtime.createQuery(runtime.sessions.getMeta(session.id)!, prompt)).promise).toEqual({ status: 'completed' })
      }
      const results = runtime.sessions.readMessages(session.id).flatMap(message => {
        const blocks = message.type === 'user' ? (message as { message: { content?: unknown } }).message.content : undefined
        return Array.isArray(blocks) ? blocks.filter(block => block.type === 'tool_result') : []
      })
      expect(results).toHaveLength(2)
      expect(results[0]).toMatchObject({ proferFileChanges: [{ path: file, source: 'write' },
        ...(provider === 'pi' ? [{ path: `${file}.log`, source: 'bash' }] : [])] })
      expect(results[1]).not.toHaveProperty('proferFileChanges')
      if (provider === 'pi') expect(roots?.length).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
      await runtime.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  }, 20000)
}
