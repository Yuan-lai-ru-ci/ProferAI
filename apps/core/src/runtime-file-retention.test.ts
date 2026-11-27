import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import type { RetentionPin } from '../../../packages/session-store/src/retention-coordinator'

test('runtime upload, session file and Chat attachment stay pending across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-upload-record-'))
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
  let runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('uploads')
    const meta = runtime.sessions.create({ workspaceId: workspace.id, title: 'fixture' })
    const body = Buffer.from('file bytes').toString('base64')
    const saved = runtime.saveAttachment(meta.id, 'fixture.txt', body)
    const imported = runtime.importSessionFile(meta.id, 'data.csv', body)
    const conversation = await runtime.chat.operation(C.CREATE_CONVERSATION, ['fixture']) as { id: string }
    await runtime.chat.operation(C.SAVE_ATTACHMENT, [{ conversationId: conversation.id, data: body, mediaType: 'text/plain', filename: 'fixture.txt' }])
    const readPins = async (): Promise<RetentionPin[]> => JSON.parse(await readFile(join(root, 'retention', 'retention-pins.json'), 'utf8')).pins
    const pins = await readPins()
    expect(pins.map(pin => [pin.writerId, pin.state, pin.owner.id])).toEqual([
      ['core-agent-upload', 'pending', meta.id], ['core-agent-session-file', 'pending', meta.id], ['core-chat-attachment', 'pending', conversation.id],
    ])
    expect(pins[0]!.objects[0]!.path).toBe(saved.path)
    expect(pins[0]!.objects).toHaveLength(2)
    expect(pins[1]!.objects[0]!.path).toBe(imported.path)
    expect(imported.path).toBe(join(root, 'session-workspaces', meta.id, 'data.csv'))
    expect(pins[1]!.objects[1]!.path).toContain(join('agent-attachment-backups', meta.id, 'import-'))
    expect(pins[1]!.objects).toHaveLength(2)
    for (const pin of pins) for (const object of pin.objects) expect(await readFile(object.path, 'utf8')).toBe('file bytes')
    await runtime.shutdown()
    runtime = createCoreAgentRuntime(config)
    expect(await readPins()).toEqual(pins)
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})
