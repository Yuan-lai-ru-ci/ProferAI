import { expect, test } from 'bun:test'
import { CoreChatHostBindings } from './chat-host-bindings'
import { executeChatHostTool } from './chat-host-tools'
import { replaySafeAutomationPayload } from './automation-notification-host'
import { createCoreChatAttachmentParser } from './chat-attachment-parser'
import { extractPdfText, type PdfJsTextReader } from '../../../packages/core/src/pdf-text'
import { deflateRawSync } from 'node:zlib'

function docx(xml: string, inflatedSize = Buffer.byteLength(xml)) {
  const name = Buffer.from('word/document.xml'), data = deflateRawSync(xml)
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(8, 8)
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(inflatedSize, 24); central.writeUInt16LE(name.length, 28)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + data.length, 16)
  return Buffer.concat([local, name, data, central, name, end])
}

test('bounded ZIP reads only Office display XML, rejects misleading expanded size', async () => {
  const input = docx('<w:document><w:p><w:t>hello &amp; world</w:t></w:p></w:document>')
  const parser = createCoreChatAttachmentParser({ readBase64: () => input.toString('base64') })
  expect(await parser('owned.docx')).toBe('hello & world')
  const invalid = createCoreChatAttachmentParser({ readBase64: () => docx('<w:t>hello</w:t>', 3).toString('base64') })
  await expect(invalid('owned.docx')).rejects.toThrow()
})

test('PDF extraction passes bytes and safe text-only flags to the existing engine seam', async () => {
  let closed = false
  const port: PdfJsTextReader = { getDocument(input) {
    expect(Buffer.from(input.data).toString()).toBe('%PDF-fixture')
    expect(input.isEvalSupported).toBe(false)
    expect(input.useWorkerFetch).toBe(false)
    return { promise: Promise.resolve({ numPages: 1, async getPage() { return { async getTextContent() { return { items: [{ str: 'hello' }] } } } } }), async destroy() { closed = true } }
  } }
  const parser = createCoreChatAttachmentParser({ readBase64: () => Buffer.from('%PDF-fixture').toString('base64') }, bytes => extractPdfText(port, bytes))
  expect(await parser('owned.pdf')).toBe('hello')
  expect(closed).toBe(true)
})

test('Chat host grant is single-use, run-bound and revoked on connection loss', async () => {
  const host = new CoreChatHostBindings(), conversationId = crypto.randomUUID(), runId = 'run-a'
  const ticket = host.issue('socket-a', conversationId, runId), signal = new AbortController().signal
  expect(() => host.enter(ticket, conversationId, 'run-b', signal)).toThrow()
  const run = host.enter(ticket, conversationId, runId, signal)
  expect(() => host.enter(ticket, conversationId, runId, signal)).toThrow()
  let invoked = false
  const ports = { isCurrent: () => host.current(conversationId, runId) === run, readAttachment: () => { throw new Error('should not read') }, request: async () => { invoked = true } }
  const call = { id: 'call', name: 'chat_write_clipboard', arguments: { text: 'fixture' } }
  host.disconnect('socket-a')
  expect((await executeChatHostTool(ports, run, ['chat-clipboard-write'], [], call)).isError).toBe(true)
  expect(invoked).toBe(false)
})

test('replay preserves automation catalog invalidation without relaying terminal side effect', () => {
  expect(replaySafeAutomationPayload({ type: 'changed', desktopTerminal: { runId: 'old' } })).toEqual({ type: 'changed' })
})

test('Chat run stop aborts in-flight host work, and expired ticket cannot bind', () => {
  let now = 1000
  const host = new CoreChatHostBindings(() => now), conversationId = crypto.randomUUID(), controller = new AbortController()
  const ticket = host.issue('socket-a', conversationId, 'run-a')
  const active = host.enter(ticket, conversationId, 'run-a', controller.signal)
  controller.abort()
  expect(active.signal.aborted).toBe(true)
  expect(host.current(conversationId, 'run-a')).toBeUndefined()
  const expired = host.issue('socket-a', conversationId, 'run-b')
  now += 30_000
  expect(() => host.enter(expired, conversationId, 'run-b', new AbortController().signal)).toThrow()
})
