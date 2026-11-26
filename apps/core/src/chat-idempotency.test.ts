import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCoreChat } from './chat'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
const roots: string[] = []
const chats: ReturnType<typeof createCoreChat>[] = []
afterEach(async () => { for (const chat of chats.splice(0)) await chat.shutdown(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const channel = { id: 'mock', name: 'Mock', provider: 'openai' as const, baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', enabled: true, models: [{ id: 'model', name: 'Model', enabled: true }] }
async function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), 's2-chat-readonly-')); roots.push(configDir)
  let fetches = 0
  const events: unknown[] = []
  const options = { configDir, listChannels: () => [channel], emit: (...args: unknown[]) => { events.push(args) }, fetch: (async () => { fetches++; return new Response('data: {"choices":[{"delta":{"content":"fixture reply"}}]}\n\ndata: [DONE]\n\n') }) as unknown as typeof fetch }
  const create = () => { const chat = createCoreChat(options); chats.push(chat); return chat }
  const chat = create()
  const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture', 'model', 'mock']) as { id: string }
  const input = { conversationId: meta.id, runId: 'stable-request', userMessage: 'question', messageHistory: [], channelId: 'mock', modelId: 'model' }
  return { chat, create, meta, input, fetches: () => fetches }
}
async function settle(chat: ReturnType<typeof createCoreChat>) { for (let n = 0; n < 100 && chat.snapshot().activeRuns.length; n++) await Bun.sleep(2); expect(chat.snapshot().activeRuns).toHaveLength(0) }
test('S2 contract counterexample: completed same request ID must not execute twice', async () => {
  const f = await fixture(); await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  const before = f.fetches(); await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  expect(f.fetches()).toBe(before)
})
test('S2 contract counterexample: restart same request ID must not execute twice', async () => {
  const f = await fixture(); await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat); await f.chat.shutdown()
  const before = f.fetches(); const restored = f.create(); await restored.operation(C.SEND_MESSAGE, [f.input]); await settle(restored)
  expect(f.fetches()).toBe(before)
})
test('S2 contract counterexample: active same request ID returns original admission', async () => {
  const f = await fixture(); const first = await f.chat.operation(C.SEND_MESSAGE, [f.input])
  await expect(f.chat.operation(C.SEND_MESSAGE, [f.input])).resolves.toEqual(first)
})
test('S2 contract counterexample: pending user must be unique active tail, not historical user', async () => {
  const f = await fixture(); await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  const branch = await f.chat.operation(C.GET_BRANCH, [f.meta.id]) as Array<{ id: string; role: string }>
  expect(branch.at(-1)?.role).toBe('assistant')
  await expect(f.chat.operation(C.SEND_MESSAGE, [{ ...f.input, runId: 'other-request', pendingUserMessageId: branch[0]!.id }])).rejects.toThrow()
})
test('S2 contract counterexample: pending attachment descriptor must match persisted tail', async () => {
  const f = await fixture()
  const save = async (name: string) => (await f.chat.operation(C.SAVE_ATTACHMENT, [{ conversationId: f.meta.id, filename: name, mediaType: 'text/plain', data: Buffer.from(name).toString('base64') }]) as { attachment: unknown }).attachment
  const a = await save('first.txt'), b = await save('changed.txt')
  await f.chat.operation(C.SEND_MESSAGE, [f.input]); await settle(f.chat)
  const branch = await f.chat.operation(C.GET_BRANCH, [f.meta.id]) as Array<{ id: string }>
  const tail = await f.chat.operation(C.FORK_BRANCH_AT, [f.meta.id, branch[0]!.id, { role: 'user', content: 'question', attachments: [a] }]) as { id: string }
  await expect(f.chat.operation(C.SEND_MESSAGE, [{ ...f.input, runId: 'fork-request', pendingUserMessageId: tail.id, attachments: [b] }])).rejects.toThrow()
})
