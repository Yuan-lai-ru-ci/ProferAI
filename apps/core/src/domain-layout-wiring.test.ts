import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

// 运行期装配的完整性：五组域端口必须真实可用且能力已宣告，而不只是模块存在。
test('Core 装配存储回收、会话迁移与 Chat 归档域端口', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-layout-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    const capabilities = runtime.domainOperation.capabilities('owner')
    for (const operation of ['storageGcPreview', 'storageGcQuarantine', 'storageGcPurge', 'storageGcPrepareDeletedChats',
      'moveManagedSession', 'exportCoreTranscript', 'importCoreTranscript', 'bindChatWorkspace', 'exportCoreChatArchive', 'importCoreChatArchive']) {
      expect(capabilities).toContain(`domain.${operation}.v1`)
    }

    const source = runtime.workspaces.createManaged('迁移源')
    const target = runtime.workspaces.createManaged('迁移目标')
    const session = runtime.sessions.create({ workspaceId: source.id, title: '待迁移会话', runtime: 'pi' })

    const plan = await runtime.domainOperation('storageGcPreview', []) as { revision: string; complete: boolean }
    expect(plan.revision).toBeString()
    expect(typeof plan.complete).toBe('boolean')

    // transcript：导出为空记录会话，再导入到另一个工作区。
    const archive = await runtime.domainOperation('exportCoreTranscript', [session.id]) as { format: string; title: string; messages: unknown[]; checksum: string }
    expect(archive).toMatchObject({ format: 'profer.core.transcript.v1', title: '待迁移会话', messages: [] })
    expect(archive.checksum).toBeString()
    const imported = await runtime.domainOperation('importCoreTranscript', [archive, target.id, 'fixture-import-1']) as { id: string; workspaceId: string }
    expect(imported.workspaceId).toBe(target.id)
    expect(imported.id).not.toBe(session.id)
    // 导入保留原来源标记 pi，不带原生恢复凭据，且重复导入同一 ID 命中同一会话。
    expect((imported as { agentRuntime?: string }).agentRuntime).toBe('pi')
    expect((imported as { sdkSessionId?: string }).sdkSessionId).toBeUndefined()
    const importedAgain = await runtime.domainOperation('importCoreTranscript', [archive, target.id, 'fixture-import-1']) as { id: string }
    expect(importedAgain.id).toBe(imported.id)

    // 托管→托管整表迁移：一次 CAS 写入并返回新工作区。
    const moved = await runtime.domainOperation('moveManagedSession', [session.id, target.id, 'fixture-move-1']) as { id: string; workspaceId: string }
    expect(moved).toMatchObject({ id: session.id, workspaceId: target.id })

    // Chat 归档：导出空对话、以新身份导入，再把原对话绑定到工作区。
    const conversation = await runtime.chat.operation(C.CREATE_CONVERSATION, []) as { id: string }
    const chatArchive = await runtime.domainOperation('exportCoreChatArchive', [conversation.id]) as { format: string; sourceId: string; messages: unknown[]; checksum: string }
    expect(chatArchive).toMatchObject({ format: 'profer.core.chat-archive.v1', sourceId: conversation.id, messages: [] })
    const chatImported = await runtime.domainOperation('importCoreChatArchive', [chatArchive, null, 'fixture-chat-1']) as { id: string; sourceId?: string }
    expect(chatImported.id).not.toBe(conversation.id)
    const bound = await runtime.domainOperation('bindChatWorkspace', [conversation.id, source.id, null]) as { id: string; workspaceId: string }
    expect(bound).toMatchObject({ id: conversation.id, workspaceId: source.id })
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
