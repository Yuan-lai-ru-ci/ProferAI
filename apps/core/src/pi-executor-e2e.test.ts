/**
 * Pi 执行器真实端到端（回环 OpenAI-compatible SSE 假模型，无联网）。
 *
 * 验证：执行器子进程内真实 PiAgentAdapter 的模型流 → 工具调用经 RPC 回宿主执行 →
 * 工具结果回子进程继续模型轮次 → 最终文本经帧回到宿主；onSessionId 事件桥生效。
 */
import { afterAll, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentErrorHelpers, SDKMessage } from '@profer/shared'
import type { PiAgentQueryOptions } from '@profer/agent-provider-pi'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { PiExecutorAdapter } from './pi-executor-host'

interface ChatBody {
  messages?: Array<{ role?: string; content?: unknown }>
  [key: string]: unknown
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

async function startFakeModel(): Promise<{ server: Server; baseUrl: string; calls: ChatBody[] }> {
  const calls: ChatBody[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', part => { body += String(part) })
    request.on('end', () => {
      let parsed: ChatBody = {}
      try { parsed = JSON.parse(body) as ChatBody } catch { /* fixture 容忍空体 */ }
      calls.push(parsed)
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const hasToolResult = (parsed.messages ?? []).some(message => message.role === 'tool')
      if (!hasToolResult) {
        response.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture_1', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ msg: 'hi' }) } }] }))
        response.write(chunk({}, 'tool_calls'))
      } else {
        response.write(chunk({ role: 'assistant', content: 'TOOL_RESULT_OK' }))
        response.write(chunk({}, 'stop'))
      }
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('假模型端口不可用')
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, calls }
}

const dir = mkdtempSync(join(tmpdir(), 'pi-executor-e2e-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

const echoTool: ToolDefinition = {
  name: 'echo', label: 'Echo', description: 'echo back the input',
  parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
  execute: async (_toolCallId: string, params: unknown) => ({
    content: [{ type: 'text' as const, text: `echo:${JSON.stringify(params)}` }], details: {},
  }),
} as unknown as ToolDefinition

test('执行器子进程跑通真实模型轮次与宿主工具 RPC', async () => {
  const fake = await startFakeModel()
  const sessionEvents: string[] = []
  const adapter = new PiExecutorAdapter({
    fallback: { async *query() {}, abort() {}, dispose() {}, errorHelpers: {} as unknown as AgentErrorHelpers },
    launch: { command: process.execPath, args: [join(import.meta.dir, 'index.ts')] },
  })
  const input: PiAgentQueryOptions = {
    sessionId: 'executor-e2e',
    prompt: 'Call the echo tool, then report.',
    model: 'mock-model',
    provider: 'openai',
    apiKey: 'fixture-key',
    baseUrl: fake.baseUrl,
    permissionMode: 'bypassPermissions',
    systemPrompt: 'You are a fixture agent.',
    cwd: join(dir, 'workspace'),
    piAgentDir: join(dir, 'pi-agent'),
    piSessionDir: join(dir, 'pi-sessions'),
    transport: 'sse',
    customTools: [echoTool],
    onSessionId: (sdkSessionId: string) => { sessionEvents.push(sdkSessionId) },
  } as unknown as PiAgentQueryOptions

  const messages: SDKMessage[] = []
  try {
    for await (const message of adapter.query(input)) messages.push(message)
  } finally {
    adapter.dispose()
    await new Promise<void>(resolve => fake.server.close(() => resolve()))
  }

  const transcript = JSON.stringify(messages)
  expect(transcript).toContain('TOOL_RESULT_OK')
  // JSON.stringify 会转义引号；直接从 tool_result 块取文本比对。
  const toolResultTexts: string[] = []
  for (const message of messages) {
    const content = (message as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object' || (block as { type?: string }).type !== 'tool_result') continue
      const inner = (block as { content?: unknown }).content
      if (!Array.isArray(inner)) continue
      for (const item of inner) {
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') toolResultTexts.push((item as { text: string }).text)
      }
    }
  }
  expect(toolResultTexts).toContain('echo:{"msg":"hi"}')
  expect(fake.calls.length).toBeGreaterThanOrEqual(2)
  expect(sessionEvents.length).toBeGreaterThan(0)
}, 60_000)