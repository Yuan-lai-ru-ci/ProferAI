import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import WebSocket, { type RawData } from 'ws'
import { createCoreTestFixture } from './core-test-fixture'
import { attachCoreWebSocketGateway } from './gateway'
import { MOCK_AGENT_NOTICE } from './mock-agent'
import { createCoreAgentRuntime } from './runtime'
import { listenCoreServer } from './server'

// Ignore streamed frames while waiting for this command's matching result.
function command(socket: WebSocket, body: Record<string, unknown>): Promise<unknown> {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const onFrame = (raw: RawData): void => {
      const frame = JSON.parse(raw.toString())
      if (frame.kind !== 'command_result' || frame.requestId !== requestId) return
      cleanup()
      if (frame.ok) resolve(frame.data)
      else reject(new Error(String(frame.error)))
    }
    const cleanup = (): void => { clearTimeout(timeout); socket.off('message', onFrame) }
    const timeout = setTimeout(() => { cleanup(); reject(new Error(`no response to ${body.type}`)) }, 3000)
    socket.on('message', onFrame)
    socket.send(JSON.stringify({ ...body, requestId }))
  })
}

test('paired client reconnect replays the completed original run without cancelling or resubmitting it', async () => {
  const fixture = createCoreTestFixture('core-paired-run-reconnect-')
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: fixture.root, workspaceRoot: join(fixture.root, 'workspaces'), mockAgent: true })
  // Use the same authenticated paired gateway as the TLS listener, on a fixture-only loopback port.
  const server = createServer()
  const gateway = attachCoreWebSocketGateway({ server, runtime, token: '', authenticate: token => token === 'fixture-binding' })
  const sockets: WebSocket[] = []
  const connect = async (): Promise<WebSocket> => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws?token=fixture-binding`)
    sockets.push(ws)
    await once(ws, 'open', { signal: AbortSignal.timeout(3000) })
    return ws
  }
  try {
    const workspace = runtime.workspaces.createManaged('reconnect')
    const sessionId = runtime.sessions.create({ workspaceId: workspace.id, runtime: 'pi', title: 'single turn' }).id
    const runs = () => runtime.listRuns().filter(run => run.sessionRef === sessionId)
    await listenCoreServer(server, '127.0.0.1', 0)
    const first = await connect()
    const { latestEventId: cursor } = await command(first, { type: 'resume_agent_events' }) as { latestEventId: string }
    const uuid = crypto.randomUUID()
    expect(await command(first, { type: 'send_message', sessionId, uuid, prompt: 'one offline turn' })).toEqual({ accepted: true, sessionId })
    expect(runs()).toMatchObject([{ status: 'running' }])
    const runId = runs()[0]!.id
    const closed = once(first, 'close', { signal: AbortSignal.timeout(3000) })
    first.terminate()
    await closed
    // No clients are connected while this mock provider finishes; do not resend the turn.
    const deadline = Date.now() + 8000
    while (runs()[0]?.status === 'running' && Date.now() < deadline) await Bun.sleep(25)
    expect(runs()).toMatchObject([{ id: runId, status: 'completed' }])

    const second = await connect()
    const frames: unknown[] = []
    second.on('message', raw => frames.push(JSON.parse(raw.toString())))
    expect(await command(second, { type: 'resume_agent_events', cursor })).toMatchObject({ requiresSnapshot: false, complete: true })
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'agent_event', replay: true, sessionId, payload: expect.objectContaining({ kind: 'sdk_message', runId, message: expect.objectContaining({ type: 'result', subtype: 'success' }) }) }))
    const detail = await command(second, { type: 'session_detail', sessionId }) as { meta: { id: string }; messages: { type: string; uuid?: string }[] }
    expect(detail.meta.id).toBe(sessionId)
    expect(detail.messages.filter(message => message.type === 'user')).toMatchObject([{ uuid }])
    expect(JSON.stringify(detail.messages)).toContain(MOCK_AGENT_NOTICE)
    expect(runs()).toMatchObject([{ id: runId, status: 'completed' }])
  } finally {
    for (const socket of sockets) socket.terminate()
    await new Promise<void>(resolve => gateway.close(() => resolve()))
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await runtime.shutdown()
    fixture.cleanup()
  }
}, 15_000)
