import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { CorePipeFrameDecoder, encodeCorePipeFrame, type CorePipeMessage } from '@profer/shared'
import { createCorePipeClient } from './core-pipe-transport'

function fixture() {
  const toCore = new PassThrough()
  const fromCore = new PassThrough()
  const decoder = new CorePipeFrameDecoder()
  const received: CorePipeMessage[] = []
  toCore.on('data', (chunk: Buffer) => { received.push(...decoder.push(chunk)) })
  const client = createCorePipeClient({ input: toCore, output: fromCore })
  const reply = (message: CorePipeMessage): void => { fromCore.write(encodeCorePipeFrame(message)) }
  return { client, received, reply, toCore, fromCore }
}

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

test('管道 fetch 复用请求/响应帧并按 JSON 返回', async () => {
  const f = fixture()
  const pending = f.client.fetchImpl('http://core.pipe.local/health')
  await tick()
  const request = f.received[0]
  expect(request && 'method' in request && request.method === 'core.request').toBe(true)
  if (request && 'method' in request && request.method === 'core.request') {
    expect(request.params).toMatchObject({ method: 'GET', path: '/health' })
    f.reply({ jsonrpc: '2.0', id: request.id, result: { kind: 'response', status: 200, body: { status: 'ok' } } })
  }
  const response = await pending
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ status: 'ok' })
})

test('204/304 与 HEAD 丢弃响应体，不触发 Response 构造器 TypeError', async () => {
  for (const [status, method] of [[204, 'DELETE'], [304, 'GET'], [200, 'HEAD']] as const) {
    const f = fixture()
    const pending = f.client.fetchImpl('http://core.pipe.local/workspaces/w1', { method })
    await tick()
    const request = f.received[0]
    expect(request && 'method' in request && request.method === 'core.request').toBe(true)
    if (request && 'method' in request && request.method === 'core.request') {
      // Core 侧 sendJson(204, {}) 会带回空对象；客户端必须丢弃，不能当成 body。
      f.reply({ jsonrpc: '2.0', id: request.id, result: { kind: 'response', status, body: {} } })
    }
    const response = await pending
    expect(response.status).toBe(status)
    expect(await response.text()).toBe('')
  }
})

test('命令与事件按 WS 帧形状互通，关闭后拒绝在途请求', async () => {
  const f = fixture()
  const socket = f.client.webSocketFactory('ws://core.pipe.local/ws', { headers: {}, protocols: [] })
  const frames: unknown[] = []
  socket.onmessage = event => { frames.push(JSON.parse(String(event.data))) }
  await tick()
  expect(socket.readyState).toBe(1)

  socket.send(JSON.stringify({ type: 'core_snapshot', _cmdId: 'c1' }))
  await tick()
  const command = f.received.find(message => 'method' in message && message.method === 'core.command')
  expect(command && 'params' in command ? command.params.command : null).toMatchObject({ type: 'core_snapshot', _cmdId: 'c1' })
  f.reply({ jsonrpc: '2.0', method: 'core.event', params: { frame: { kind: 'command_result', requestId: 'c1', ok: true, data: { ok: true } } } })
  await tick()
  expect(frames).toContainEqual({ kind: 'command_result', requestId: 'c1', ok: true, data: { ok: true } })
  f.reply({ jsonrpc: '2.0', method: 'core.event', params: { frame: { kind: 'pong', serverTime: 1 } } })
  await tick()
  expect(frames).toContainEqual({ kind: 'pong', serverTime: 1 })

  const pending = f.client.fetchImpl('http://core.pipe.local/sessions')
  await tick()
  f.client.close()
  await expect(pending).rejects.toThrow('管道已关闭')
  expect(socket.readyState).toBe(3)
})

test('请求超时与 AbortSignal 会清理等待项', async () => {
  const f = fixture()
  const controller = new AbortController()
  const pending = f.client.fetchImpl('http://core.pipe.local/health', { signal: controller.signal })
  await tick()
  controller.abort()
  await expect(pending).rejects.toThrow('已中止')
  f.client.close()
})