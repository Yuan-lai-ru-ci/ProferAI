import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

const mockFetch = (async () => new Response(
  'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
)) as unknown as typeof globalThis.fetch

// Chat → Agent 迁移由 Core 自己复制展示历史；桌面与远程 Core 共用同一条领域操作。
test('Core 领域操作把 Chat 文本历史复制到 Agent 会话', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-chat-migration-'))
  const runtime = createCoreAgentRuntime({
    host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'),
    channels: [{ id: 'mock', name: 'Mock', provider: 'openai', baseUrl: 'https://mock.invalid/v1', apiKey: 'test', enabled: true, models: [{ id: 'test-model', name: 'Test', enabled: true }] }],
  }, { chatFetch: mockFetch })
  try {
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.migrateChatToSession.v1')
    expect(runtime.domainOperation.capabilities('paired')).not.toContain('domain.migrateChatToSession.v1')

    const workspace = runtime.workspaces.createManaged('迁移目标')
    const conversation = await runtime.chat.operation(C.CREATE_CONVERSATION, ['迁移对话', 'test-model', 'mock']) as { id: string }
    await runtime.chat.operation(C.SEND_MESSAGE, [{ conversationId: conversation.id, runId: 'run-1', userMessage: 'hello', messageHistory: [], channelId: 'mock', modelId: 'test-model', thinkingEnabled: true }])
    for (let i = 0; i < 200 && runtime.chat.snapshot().activeRuns.length; i++) await Bun.sleep(5)

    const target = runtime.sessions.create({ workspaceId: workspace.id, title: '迁移目标会话', runtime: 'claude' })
    const moved = await runtime.domainOperation('migrateChatToSession', [conversation.id, target.id]) as number
    expect(moved).toBe(2)
    const messages = runtime.sessions.readMessages(target.id)
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } })
    expect(messages[1]).toMatchObject({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '你好' }] } })

    await expect(runtime.domainOperation('migrateChatToSession', ['missing', target.id])).rejects.toThrow('CHAT_NOT_FOUND')
    await expect(runtime.domainOperation('migrateChatToSession', [conversation.id, 'missing'])).rejects.toThrow('SESSION_NOT_FOUND')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
