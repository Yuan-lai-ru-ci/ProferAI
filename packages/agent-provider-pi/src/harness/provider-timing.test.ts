import { expect, test } from 'bun:test'
import { Agent } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import { Type } from 'typebox'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPiProviderTiming } from './provider-timing'

test('真实 SDK：重试、空帧、工具执行及下一轮 transport 分别归属正确请求', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-timing-'))
  const path = join(dir, 'timing.jsonl')
  let calls = 0
  const server = createServer((_req, res) => {
    if (++calls === 1) { res.writeHead(503, { 'retry-after-ms': '1' }); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    function chunk(delta: object, finish_reason: string | null = null) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    chunk({ role: 'assistant', content: '' })
    if (calls === 2) {
      chunk({ tool_calls: [{ index: 0, id: 'private-call', type: 'function', function: { name: 'privateTool', arguments: '{}' } }] })
      chunk({}, 'tool_calls')
    } else { chunk({ content: 'private-response' }); chunk({}, 'stop') }
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const timing = createPiProviderTiming(path)
    const port = (server.address() as { port: number }).port
    let forwards = 0
    const customFetch = ((...args: Parameters<typeof fetch>) => { forwards++; return fetch(...args) }) as typeof fetch
    let executions = 0
    const agent = new Agent({
      initialState: { model: { api: 'openai-completions', provider: 'deepseek', id: 'fixture', name: 'fixture',
        reasoning: false, input: ['text'], baseUrl: `http://127.0.0.1:${port}/v1`, contextWindow: 8192, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, tools: [{ name: 'privateTool', label: 'fixture', description: 'fixture', parameters: Type.Object({}),
          execute: async () => { executions++; return { content: [{ type: 'text', text: 'private-result' }], details: undefined } } }] },
      streamFn: (model, ctx, opts) => timing.wrap(streamSimple)(model, ctx, { ...opts, fetch: customFetch, apiKey: 'fixture-only', maxRetries: 1 }),
    })
    agent.subscribe(timing.toolEvent)
    await agent.prompt('private-prompt')
    expect(executions).toBe(1)
    expect(forwards).toBe(3)
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toMatch(/private|fixture/)
    const rows = raw.trim().split('\n').map(line => JSON.parse(line))
    expect(rows.map(r => r.kind)).toEqual(['fetch','fetch','tool-name','tool-args-ready','tool-start','tool-end','fetch','text'])
    expect(rows.map(r => r.attempt)).toEqual([1,2,2,2,2,2,1,1])
    expect(new Set(rows.slice(0,6).map(r => r.requestId)).size).toBe(1)
    expect(rows[6].requestId).not.toBe(rows[5].requestId)
    expect(new Set(rows.slice(3,6).map(r => r.toolId)).size).toBe(1)
  } finally { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true }) }
})

test('并发流独立归属：thinking、无名称的参数片段、空流取消', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-timing-'))
  const path = join(dir, 'timing.jsonl')
  const timing = createPiProviderTiming(path)
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta: object) => res.write(`data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`)
    chunk({ role: 'assistant', content: '' })
    if (req.url?.includes('/cancel/')) return
    if (req.url?.includes('/think/')) chunk({ reasoning_content: 'secret' })
    else {
      chunk({ tool_calls: [{ index: 0, id: 'opaque', function: { arguments: '{' } }] })
      chunk({ tool_calls: [{ index: 0, function: { arguments: '}' } }] })
    }
    res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    await Promise.all(['think', 'args', 'cancel'].map(async mode => {
      const controller = new AbortController()
      const agent = new Agent({ initialState: { model: { api: 'openai-completions', provider: 'deepseek', id: mode, name: mode,
        reasoning: true, input: ['text'], baseUrl: `http://127.0.0.1:${port}/${mode}`, contextWindow: 8192, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }, shouldStopAfterTurn: () => true,
        streamFn: (m,c,o) => timing.wrap(streamSimple)(m,c,{ ...o, apiKey: 'fixture', signal: controller.signal,
          onResponse: () => { if (mode === 'cancel') controller.abort() } }),
      })
      await agent.prompt('private')
    }))
    const rows = readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s))
    const phases = rows.filter(r => r.kind !== 'fetch' && r.kind !== 'tool-args-ready')
    expect(phases.map(r => r.kind).sort()).toEqual(['aborted','thinking','tool-argument'])
    for (const r of phases) {
      expect(rows.filter(x => x.requestId === r.requestId).map(x => x.kind)).toEqual(r.kind === 'tool-argument' ? ['fetch', r.kind, 'tool-args-ready'] : ['fetch', r.kind])
    }
  } finally { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true }) }
})
