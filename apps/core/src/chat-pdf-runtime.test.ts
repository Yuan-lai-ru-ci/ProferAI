import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { createTextPdf } from './pdf-fixture'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

interface Attachment { localPath: string }

function fixture(overrides: { pdfTextExecutable?: string } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'core-chat-pdf-'))
  roots.push(configDir)
  const bodies: string[] = []
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('data: {"choices":[{"delta":{"content":"已读取 PDF"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof globalThis.fetch
  const runtime = createCoreAgentRuntime({
    host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'workspaces'),
    channels: [{ id: 'mock', name: 'Mock', provider: 'openai', baseUrl: 'https://mock.invalid/v1', apiKey: 'test', enabled: true, models: [{ id: 'test-model', name: 'Test', enabled: true }] }],
    ...overrides,
  }, { chatFetch: fetch })
  return { runtime, bodies }
}

type Runtime = ReturnType<typeof fixture>['runtime']

async function sendPdf(runtime: Runtime, text: string): Promise<string> {
  const conversation = await runtime.chat.operation(C.CREATE_CONVERSATION, ['PDF 对话', 'test-model', 'mock']) as { id: string }
  const saved = await runtime.chat.operation(C.SAVE_ATTACHMENT, [{
    conversationId: conversation.id, filename: 'fixture.pdf', mediaType: 'application/pdf', data: createTextPdf(text).toString('base64'),
  }]) as { attachment: Attachment }
  await runtime.chat.operation(C.SEND_MESSAGE, [{
    conversationId: conversation.id, runId: 'run-pdf', userMessage: '请解读这个 PDF', messageHistory: [],
    channelId: 'mock', modelId: 'test-model', attachments: [saved.attachment],
  }])
  for (let i = 0; i < 400 && runtime.chat.snapshot().activeRuns.length; i++) await Bun.sleep(5)
  expect(runtime.chat.snapshot().activeRuns).toHaveLength(0)
  return runtime.chat.requestStatus(conversation.id, 'run-pdf')?.phase ?? ''
}

describe('Core Chat PDF 附件默认可用', () => {
  test('未配置外部解析器时，内置 PDF.js 把正文送进模型上下文', async () => {
    const { runtime, bodies } = fixture()
    try {
      expect(await sendPdf(runtime, 'Runtime PDF fixture text')).toBe('terminal')
      const body = bodies.join('\n')
      expect(body).toContain('Runtime PDF fixture text')
      expect(body).not.toContain('文件内容提取失败')
    } finally { await runtime.shutdown() }
  }, 30000)

  test('外部解析器配置无效时回退内置 PDF.js，而不是禁用解析', async () => {
    const { runtime, bodies } = fixture({ pdfTextExecutable: 'relative/pdftotext' })
    try {
      expect(await sendPdf(runtime, 'Fallback PDF fixture text')).toBe('terminal')
      const body = bodies.join('\n')
      expect(body).toContain('Fallback PDF fixture text')
      expect(body).not.toContain('文件内容提取失败')
    } finally { await runtime.shutdown() }
  }, 30000)
})