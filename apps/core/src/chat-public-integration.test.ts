import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CHAT_IPC_CHANNELS as C, CORE_CHAT_REQUEST_OPERATIONS as R, type CoreChatAdmissionV1, type CoreChatRequestStatusV1, type FileAttachment } from '@profer/shared'
import { createCoreChat } from './chat'

const roots: string[] = []
const chats: ReturnType<typeof createCoreChat>[] = []
afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.shutdown()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), 'chat-public-')); roots.push(configDir)
  let fetches = 0, blocked = false, checkpoint = '', deleted = false, failProvider = false
  let finish: (() => void) | undefined
  const channels = [{ id: 'mock', name: 'Mock', provider: 'openai' as const, baseUrl: 'https://fixture.invalid', apiKey: 'PRIVATE_CREDENTIAL', models: [{ id: 'model', name: 'Model', enabled: true }] }]
  const create = () => {
    const chat = createCoreChat({ configDir, listChannels: () => channels, emit() {},
      conversationHooks: { isConversationDeleted: () => deleted },
      requestCheckpoint(phase) { if (phase === checkpoint) throw new Error('fixture crash') },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        fetches++
        if (failProvider) return new Response('{"error":{"message":"PRIVATE_PROVIDER_PATH"}}', { status: 400 })
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"reply"}}]}\n\n'))
          finish = () => { controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close() }
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
          if (!blocked) finish()
        } }))
      }) as typeof fetch,
    }); chats.push(chat); return chat
  }
  return { configDir, channels, create, fetches: () => fetches, block: () => { blocked = true }, finish: () => finish?.(), crash: (phase: string) => { checkpoint = phase }, delete: () => { deleted = true }, failProvider: () => { failProvider = true } }
}
async function setup() {
  const f = fixture(), chat = f.create()
  const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture', 'model', 'mock']) as { id: string }
  const input = { conversationId: meta.id, runId: 'historical-non-uuid', userMessage: 'PRIVATE_BODY', messageHistory: [], channelId: 'mock', modelId: 'model' }
  return { ...f, chat, meta, input }
}
async function settle(chat: ReturnType<typeof createCoreChat>) {
  for (let n = 0; n < 200 && chat.snapshot().activeRuns.length; n++) await Bun.sleep(2)
  expect(chat.snapshot().activeRuns).toHaveLength(0)
}
function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {}
  function walk(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const key = prefix + entry.name
      if (entry.isDirectory()) { entries[`${key}/`] = '<directory>'; walk(join(dir, entry.name), `${key}/`) }
      else entries[key] = readFileSync(join(dir, entry.name)).toString('base64')
    }
  }
  walk(root, ''); return entries
}
async function status(chat: ReturnType<typeof createCoreChat>, input: { conversationId: string; runId: string }): Promise<CoreChatRequestStatusV1> {
  return await chat.operation(R.STATUS, [{ conversationId: input.conversationId, runId: input.runId }]) as CoreChatRequestStatusV1
}
function walPath(f: Awaited<ReturnType<typeof setup>>) {
  const dir = join(f.configDir, 'chat-requests', f.meta.id)
  return join(dir, readdirSync(dir).find(name => name.endsWith('.json'))!)
}

test('typed SUBMIT shares durable admission with exact legacy SEND, dedups and remains stable after retirement/restart', async () => {
  const f = await setup()
  const admission = await f.chat.operation(R.SUBMIT, [f.input]) as CoreChatAdmissionV1
  expect(admission).toEqual({ version: 1, accepted: true, conversationId: f.meta.id, runId: f.input.runId, acceptedAt: expect.any(Number), userMessageId: expect.any(String) })
  expect(await f.chat.operation(C.SEND_MESSAGE, [f.input])).toEqual({ accepted: true, runId: f.input.runId })
  await settle(f.chat)
  expect(f.fetches()).toBe(1)
  const complete = await status(f.chat, f.input)
  expect(complete).toMatchObject({ found: true, state: 'completed', live: false, userMessageId: admission.userMessageId })
  const disk = snapshot(f.configDir)
  expect(await status(f.chat, f.input)).toEqual(complete)
  expect(snapshot(f.configDir)).toEqual(disk)
  f.channels.length = 0
  expect(await f.chat.operation(R.SUBMIT, [f.input])).toEqual(admission)
  await expect(f.chat.operation(R.SUBMIT, [{ ...f.input, userMessage: 'changed' }])).rejects.toThrow('chat_request_conflict')
  f.chat.retireRequestAdmission(f.meta.id, f.input.runId)
  expect(await status(f.chat, f.input)).toEqual(complete)
  expect(await f.chat.operation(R.SUBMIT, [f.input])).toEqual(admission)
  await f.chat.shutdown()
  const restored = f.create()
  expect(await restored.operation(R.SUBMIT, [f.input])).toEqual(admission)
  expect(await status(restored, f.input)).toEqual(complete)
  expect(f.fetches()).toBe(1)
  const messages = await restored.operation(C.GET_MESSAGES, [f.meta.id]) as { role: string }[]
  expect(messages.filter(message => message.role === 'user')).toHaveLength(1)
  expect(JSON.stringify([admission, complete])).not.toMatch(/PRIVATE_|fingerprint|admission|attachmentDigests|acceptedAttachmentHashes|beforeActivePath/)
})

test('STATUS pending/live is exact same run, not another active run; missing query has no writes', async () => {
  const f = await setup()
  await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  f.block()
  const next = { ...f.input, runId: 'next' }
  const admission = await f.chat.operation(R.SUBMIT, [next]) as CoreChatAdmissionV1
  expect(await f.chat.operation(R.SUBMIT, [next])).toEqual(admission)
  expect(await status(f.chat, next)).toMatchObject({ found: true, state: 'pending', live: true })
  expect(await status(f.chat, f.input)).toMatchObject({ found: true, state: 'completed', live: false })
  const before = snapshot(f.configDir)
  expect(await status(f.chat, { ...next, runId: 'missing' })).toEqual({ version: 1, found: false, conversationId: f.meta.id, runId: 'missing' })
  expect(snapshot(f.configDir)).toEqual(before)
  for (let n = 0; n < 100 && f.fetches() < 2; n++) await Bun.sleep(1)
  f.finish(); await settle(f.chat)
  expect(f.fetches()).toBe(2)
})

for (const phase of ['prepared', 'branch_committed', 'running']) test(`STATUS ${phase} is read-only pending without implying provider started; restart interrupts, never replays`, async () => {
  const f = await setup(); f.crash(phase)
  await expect(f.chat.operation(R.SUBMIT, [f.input])).rejects.toThrow('fixture crash')
  const before = snapshot(f.configDir)
  expect(await status(f.chat, f.input)).toMatchObject({ found: true, state: 'pending', live: false })
  expect(snapshot(f.configDir)).toEqual(before)
  expect(f.fetches()).toBe(0)
  await f.chat.shutdown(); f.crash('')
  const restored = f.create()
  expect(await status(restored, f.input)).toMatchObject({ found: true, state: 'interrupted', live: false, errorCode: 'chat_request_interrupted' })
  const afterStartup = snapshot(f.configDir)
  await status(restored, f.input)
  expect(snapshot(f.configDir)).toEqual(afterStartup)
  await restored.operation(R.SUBMIT, [f.input])
  expect(f.fetches()).toBe(0)
})

test('STATUS rejects malformed args before storage lookup, and owner/deletion/corrupt records fail safely without writes', async () => {
  const f = await setup()
  const query = { conversationId: f.meta.id, runId: 'missing' }
  const inherited = Object.create(query) as object
  const symbol = { ...query, [Symbol('unknown')]: 'value' }
  let getters = 0
  const accessor = { get conversationId() { getters++; return f.meta.id }, runId: 'missing' }
  const invalid = [[], [null], [[]], [inherited], [symbol], [accessor], [{ ...query, extra: true }], [query, null], [{ ...query, runId: '' }], [{ ...query, runId: 'x'.repeat(201) }], [{ ...query, conversationId: '../PRIVATE_PATH' }]]
  const before = snapshot(f.configDir)
  for (const args of invalid) await expect(f.chat.operation(R.STATUS, args)).rejects.toThrow('chat_request_status_invalid')
  expect(snapshot(f.configDir)).toEqual(before)
  expect(getters).toBe(0)
  expect(await f.chat.operation(R.STATUS, [Object.assign(Object.create(null), query)])).toMatchObject({ found: false })
  expect(await status(f.chat, { ...query, runId: 'x'.repeat(200) })).toMatchObject({ found: false })
  await expect(status(f.chat, { ...query, conversationId: '00000000-0000-0000-0000-000000000000' })).rejects.toThrow('chat_request_status_unavailable')
  await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  const file = walPath(f), valid = readFileSync(file)
  writeFileSync(file, 'PRIVATE_PATH broken WAL')
  const corrupt = snapshot(f.configDir)
  await expect(status(f.chat, f.input)).rejects.toThrow(/^chat_request_status_unavailable$/)
  expect(snapshot(f.configDir)).toEqual(corrupt)
  // Invalid input still rejects before reading corrupt WAL.
  await expect(f.chat.operation(R.STATUS, [{ ...query, extra: true }])).rejects.toThrow('chat_request_status_invalid')
  writeFileSync(file, valid)
  f.delete()
  const deleted = snapshot(f.configDir)
  await expect(status(f.chat, f.input)).rejects.toThrow(/^chat_request_status_unavailable$/)
  expect(snapshot(f.configDir)).toEqual(deleted)
  expect(f.fetches()).toBe(1)
})

test('STATUS never migrates raw legacy history and does not enumerate a different corrupt request', async () => {
  const f = await setup()
  const history = join(f.configDir, 'conversations', `${f.meta.id}.jsonl`)
  writeFileSync(history, JSON.stringify({ id: 'legacy', role: 'user', content: 'PRIVATE_BODY', createdAt: 1 }) + '\n')
  const before = snapshot(f.configDir)
  expect(await status(f.chat, f.input)).toMatchObject({ found: false })
  expect(snapshot(f.configDir)).toEqual(before)
  rmSync(history)
  await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  writeFileSync(walPath(f), 'PRIVATE_CORRUPT')
  const corrupt = snapshot(f.configDir)
  expect(await status(f.chat, { ...f.input, runId: 'other' })).toMatchObject({ found: false })
  expect(snapshot(f.configDir)).toEqual(corrupt)
})

test('typed duplicate lookup precedes live attachment bytes/model validation and semantic descriptor changes conflict', async () => {
  const f = await setup()
  const saved = await f.chat.operation(C.SAVE_ATTACHMENT, [{ conversationId: f.meta.id, filename: 'fixture.txt', mediaType: 'text/plain', data: 'aGk=' }]) as { attachment: FileAttachment }
  const input = { ...f.input, attachments: [saved.attachment] }
  const admission = await f.chat.operation(R.SUBMIT, [input])
  await settle(f.chat)
  rmSync(join(f.configDir, 'attachments', saved.attachment.localPath))
  f.channels.length = 0
  expect(await f.chat.operation(R.SUBMIT, [input])).toEqual(admission)
  await expect(f.chat.operation(R.SUBMIT, [{ ...input, modelId: 'changed' }])).rejects.toThrow('chat_request_conflict')
  await expect(f.chat.operation(R.SUBMIT, [{ ...input, attachments: [] }])).rejects.toThrow('chat_request_conflict')
  expect(f.fetches()).toBe(1)
})

test('legacy SEND result stays exact independently of the typed entry; unknown operations remain unsupported', async () => {
  const f = await setup()
  expect(await f.chat.operation(C.SEND_MESSAGE, [f.input])).toEqual({ accepted: true, runId: f.input.runId })
  await settle(f.chat)
  expect(await f.chat.operation(C.SEND_MESSAGE, [f.input])).toEqual({ accepted: true, runId: f.input.runId })
  await expect(f.chat.operation('chat:retire-request', [f.input])).rejects.toThrow('未装配')
  expect(f.fetches()).toBe(1)
})

test('actual terminal WAL public equality ignores private changes and filters every terminal/error outcome', async () => {
  const f = await setup()
  const admission = await f.chat.operation(R.SUBMIT, [f.input])
  await settle(f.chat)
  const file = walPath(f)
  const record = JSON.parse(readFileSync(file, 'utf8'))
  const original = structuredClone(record)
  const initial = await status(f.chat, f.input)
  record.updatedAt += 1000; record.fingerprint = 'a'.repeat(64)
  writeFileSync(file, JSON.stringify(record))
  expect(await status(f.chat, f.input)).toEqual(initial)
  writeFileSync(file, JSON.stringify(original))
  expect(await f.chat.operation(R.SUBMIT, [f.input])).toEqual(admission)
  for (const state of ['completed', 'stopped', 'failed', 'interrupted']) {
    for (const errorCode of ['chat_request_interrupted', 'chat_conversation_deleted', 'chat_request_storage_failed', 'insufficient_credits', 'PRIVATE_PATH_ERROR']) {
      const changed = { ...original, terminal: { ...original.terminal, status: state, errorCode } }
      writeFileSync(file, JSON.stringify(changed))
      const before = snapshot(f.configDir)
      const projected = await status(f.chat, f.input)
      expect(projected).toMatchObject({ found: true, state, live: false, errorCode: errorCode === 'PRIVATE_PATH_ERROR' ? 'chat_request_failed' : errorCode })
      expect(JSON.stringify(projected)).not.toMatch(/PRIVATE_|fingerprint|attachmentDigests/)
      expect(snapshot(f.configDir)).toEqual(before)
    }
  }
  expect(f.fetches()).toBe(1)
})


test('unreadable/unknown-schema/unsafe optional WAL and corrupt index never masquerade as missing or leak details', async () => {
  const f = await setup()
  await f.chat.operation(R.SUBMIT, [f.input]); await settle(f.chat)
  const file = walPath(f), bytes = readFileSync(file), record = JSON.parse(bytes.toString())
  rmSync(file); mkdirSync(file)
  const unreadable = snapshot(f.configDir)
  await expect(status(f.chat, f.input)).rejects.toThrow(/^chat_request_status_unavailable$/)
  expect(snapshot(f.configDir)).toEqual(unreadable)
  rmSync(file, { recursive: true })
  for (const broken of [
    { ...record, version: 99 },
    { ...record, admission: undefined, userMessageId: { secret: 'PRIVATE_BODY' } },
    { ...record, terminal: { ...record.terminal, messageId: { secret: 'PRIVATE_PATH' } } },
  ]) {
    writeFileSync(file, JSON.stringify(broken))
    const before = snapshot(f.configDir)
    await expect(status(f.chat, f.input)).rejects.toThrow(/^chat_request_status_unavailable$/)
    expect(snapshot(f.configDir)).toEqual(before)
  }
  writeFileSync(file, bytes)
  const index = join(f.configDir, 'conversations.json')
  for (const raw of ['PRIVATE_INDEX_CORRUPT', JSON.stringify({ version: 99, conversations: [] })]) {
    writeFileSync(index, raw)
    const before = snapshot(f.configDir)
    await expect(status(f.chat, f.input)).rejects.toThrow(/^chat_request_status_unavailable$/)
    expect(snapshot(f.configDir)).toEqual(before)
    await expect(f.chat.operation(R.STATUS, [{ ...f.input }])).rejects.toThrow('chat_request_status_invalid')
  }
  expect(f.fetches()).toBe(1)
})

test('actual stopped run becomes stopped only after provider drain, and status never redispatches', async () => {
  const f = await setup(); f.block()
  await f.chat.operation(R.SUBMIT, [f.input])
  for (let n = 0; n < 100 && f.fetches() < 1; n++) await Bun.sleep(1)
  expect(f.fetches()).toBe(1)
  await f.chat.operation(C.STOP_GENERATION, [f.meta.id]); await settle(f.chat)
  const before = snapshot(f.configDir)
  expect(await status(f.chat, f.input)).toMatchObject({ found: true, state: 'stopped', live: false })
  expect(snapshot(f.configDir)).toEqual(before)
  await f.chat.operation(R.SUBMIT, [f.input])
  expect(f.fetches()).toBe(1)
})


test('provider failure publishes failed durable status with no raw error leak or duplicate dispatch', async () => {
  const f = await setup(); f.failProvider()
  const admission = await f.chat.operation(R.SUBMIT, [f.input])
  await settle(f.chat)
  const before = snapshot(f.configDir)
  const result = await status(f.chat, f.input)
  expect(result).toMatchObject({ found: true, state: 'failed', live: false })
  expect(JSON.stringify(result)).not.toContain('PRIVATE_')
  expect(snapshot(f.configDir)).toEqual(before)
  expect(await f.chat.operation(R.SUBMIT, [f.input])).toEqual(admission)
  expect(f.fetches()).toBe(1)
})

test('real C tombstone takes precedence over stale metadata and even a corrupt exact WAL, without query writes', async () => {
  const { createChatDeletionService } = await import('./chat-deletion-service')
  const { createRetentionCoordinator } = await import('../../../packages/session-store/src/retention-coordinator')
  const configDir = mkdtempSync(join(tmpdir(), 'chat-public-delete-')); roots.push(configDir)
  const coordinator = createRetentionCoordinator(['delete']); coordinator.registerWriter('delete')
  const deletion = createChatDeletionService({ configDir, coordinator, writerId: 'delete' })
  const chat = createCoreChat({ configDir, listChannels: () => [], emit() {}, conversationHooks: { isConversationDeleted: deletion.isDeleted } }); chats.push(chat)
  const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture']) as { id: string }
  const { createHash } = await import('node:crypto')
  const dir = join(configDir, 'chat-requests', meta.id); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${createHash('sha256').update('deleted-run').digest('hex')}.json`), 'PRIVATE_CORRUPT_WAL')
  deletion.request({ conversationId: meta.id, operationId: 'public-delete' }, { hideConversation() { /* Simulate stale visible index surviving intent. */ } })
  const before = snapshot(configDir)
  await expect(status(chat, { conversationId: meta.id, runId: 'deleted-run' })).rejects.toThrow(/^chat_request_status_unavailable$/)
  expect(snapshot(configDir)).toEqual(before)
  expect(coordinator.snapshot().activeWriters).toBe(0)
})
