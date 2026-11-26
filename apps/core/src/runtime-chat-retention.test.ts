import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CHAT_IPC_CHANNELS as C, CORE_CHAT_REQUEST_OPERATIONS as R, readSessionBlobRefs, type FileAttachment } from '@profer/shared'
import { blobPath } from '../../../packages/session-store/src/blob-store'
import type { RetentionPin } from '../../../packages/session-store/src/retention-coordinator'
import { createCoreAgentRuntime } from './runtime'

// The WAL is durable before conversation serialization. A bad existing blob makes that
// serialization fail after pin creation, without substituting a test writer or pin store.
test('runtime fails closed when a prepared Chat WAL has no durable conversation evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-chat-wal-'))
  const channel = { id: 'fixture', name: 'Fixture', provider: 'openai' as const, apiKey: 'fixture', baseUrl: 'https://fixture.invalid', models: [{ id: 'model', name: 'Model', enabled: true }] }
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, host: '127.0.0.1', port: 0, channels: [channel] }
  let fetchCount = 0
  const start = () => createCoreAgentRuntime(config, { chatFetch: (async () => { fetchCount++; throw new Error('unexpected dispatch') }) as unknown as typeof fetch })
  let runtime = start()
  try {
    const { id } = await runtime.chat.operation(C.CREATE_CONVERSATION, ['fixture', 'model', channel.id]) as { id: string }
    const { attachment } = await runtime.chat.operation(C.SAVE_ATTACHMENT, [{ conversationId: id, mediaType: 'text/plain', filename: 'file.txt', data: 'aGk=' }]) as { attachment: FileAttachment }
    const userMessage = '测'.repeat(95_000)
    const hash = `sha256:${createHash('sha256').update(userMessage).digest('hex')}`
    const file = blobPath({ blobsDir: join(root, 'blobs') }, hash)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'invalid fixture bytes')
    const input = { conversationId: id, userMessage, runId: 'fixture-recovery', messageHistory: [], channelId: channel.id, modelId: 'model', attachments: [attachment] }
    const pins = (): RetentionPin[] => JSON.parse(readFileSync(join(root, 'retention', 'retention-pins.json'), 'utf8')).pins
    await expect(runtime.chat.operation(R.SUBMIT, [input])).rejects.toThrow('BLOB_CORRUPT')
    const prepared = runtime.chat.requestStatus(id, input.runId)!
    expect(prepared.phase).toBe('prepared')
    expect(prepared.admission?.userMessage.content === userMessage).toBe(true)
    const attachmentEvidence = [{ localPath: attachment.localPath, sha256: createHash('sha256').update('hi').digest('hex') }]
    expect(prepared.admission?.attachmentDigests).toEqual(attachmentEvidence)
    expect(pins().filter(pin => pin.writerId === 'core-chat-payload')).toMatchObject([{ state: 'pending', owner: { kind: 'chat', id }, objects: [{ objectId: hash, path: file }] }])
    const attachmentPins = pins().filter(pin => pin.writerId === 'core-chat-attachment')
    expect(attachmentPins).toHaveLength(1)
    await runtime.shutdown()
    rmSync(file)
    await expect(Promise.resolve().then(() => { runtime = start() })).rejects.toThrow('PIN_BLOCKED')
    expect(fetchCount).toBe(0)
  } finally { await runtime.shutdown(); rmSync(root, { recursive: true, force: true }) }
})
