import { afterEach, expect, test } from 'bun:test'
import { connect, createServer, type Server } from 'node:net'
import { startRelayServer, type RelayEvent, type RelayServerHandle } from '../../../tools/relay/relay-server'
import { startCoreRelayAgent, type CoreRelayAgentHandle } from './relay-agent'

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()) })
  const address = server.address()
  return typeof address === 'object' && address ? address.port : 0
}

async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!check() && Date.now() < until) await Bun.sleep(20)
  expect(check()).toBe(true)
}

let relay: RelayServerHandle | undefined
let agent: CoreRelayAgentHandle | undefined
let echo: Server | undefined
const clients: Array<ReturnType<typeof connect>> = []
afterEach(async () => {
  agent?.stop(); agent = undefined
  for (const client of clients.splice(0)) client.destroy()
  await relay?.close(); relay = undefined
  await new Promise<void>(resolve => echo ? echo.close(() => resolve()) : resolve()); echo = undefined
})

test('Core 代理维持连接池并经受中继双向转发', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['core-token', publicPort]]), onEvent: event => events.push(event) })
  echo = createServer(socket => { socket.on('data', chunk => socket.write(chunk)) })
  const localPort = await listen(echo)
  agent = startCoreRelayAgent({ relayHost: '127.0.0.1', relayPort: relay.dataPort, token: 'core-token', localPort, poolSize: 2 })
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 2)

  const first = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(first)
  await new Promise<void>((resolve, reject) => { first.once('connect', resolve); first.once('error', reject) })
  const received: Buffer[] = []
  first.on('data', chunk => received.push(chunk))
  first.write('hello-through-core-relay')
  await waitFor(() => Buffer.concat(received).toString() === 'hello-through-core-relay')
  first.destroy()

  // 池被消费一个后自动补充：第二个公网连接仍可配对。
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 3)
  const second = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(second)
  await new Promise<void>((resolve, reject) => { second.once('connect', resolve); second.once('error', reject) })
  const again: Buffer[] = []
  second.on('data', chunk => again.push(chunk))
  second.write('second-connection')
  await waitFor(() => Buffer.concat(again).toString() === 'second-connection')
})

test('stop 后不再补充连接', async () => {
  const events: RelayEvent[] = []
  relay = await startRelayServer({ publicPorts: new Map([['core-token', await freePort()]]), onEvent: event => events.push(event) })
  echo = createServer(socket => socket.on('data', chunk => socket.write(chunk)))
  const localPort = await listen(echo)
  agent = startCoreRelayAgent({ relayHost: '127.0.0.1', relayPort: relay.dataPort, token: 'core-token', localPort, poolSize: 1 })
  await waitFor(() => events.some(event => event.type === 'agent_registered'))
  agent.stop()
  const before = events.filter(event => event.type === 'agent_closed').length
  await Bun.sleep(800)
  const after = events.filter(event => event.type === 'agent_closed').length
  expect(after).toBeGreaterThan(before)
  await Bun.sleep(300)
  expect(events.filter(event => event.type === 'agent_registered')).toHaveLength(1)
})

test('空闲隧道不连接本机 TLS 端口，配对并收到首个字节后才建立', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['core-token', publicPort]]), onEvent: event => events.push(event) })
  let echoConnections = 0
  echo = createServer(socket => { echoConnections += 1; socket.on('data', chunk => socket.write(chunk)) })
  const localPort = await listen(echo)
  agent = startCoreRelayAgent({ relayHost: '127.0.0.1', relayPort: relay.dataPort, token: 'core-token', localPort, poolSize: 2 })
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 2)
  // 池已注册但还没有公网配对：不能提前连本地端口（否则会被 TLS 握手超时周期性回收）。
  await Bun.sleep(200)
  expect(echoConnections).toBe(0)

  const client = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(client)
  await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
  // 配对只登记了隧道；没有字节前仍不应建立本地连接。
  await Bun.sleep(150)
  expect(echoConnections).toBe(0)

  const received: Buffer[] = []
  client.on('data', chunk => received.push(chunk))
  client.write('pair-after-idle')
  await waitFor(() => echoConnections === 1)
  await waitFor(() => Buffer.concat(received).toString() === 'pair-after-idle')
})

test('隧道配对后立即补位：池满时第二个客户端仍能配对', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['core-token', publicPort]]), onEvent: event => events.push(event) })
  echo = createServer(socket => { socket.on('data', chunk => socket.write(chunk)) })
  const localPort = await listen(echo)
  agent = startCoreRelayAgent({ relayHost: '127.0.0.1', relayPort: relay.dataPort, token: 'core-token', localPort, poolSize: 1 })
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 1)

  const first = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(first)
  await new Promise<void>((resolve, reject) => { first.once('connect', resolve); first.once('error', reject) })
  first.write('first-client')
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 2)

  // 第二条隧道在第一条仍开着时就绪：第二个公网客户端不会收到 no_agent。
  const second = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(second)
  await new Promise<void>((resolve, reject) => { second.once('connect', resolve); second.once('error', reject) })
  const received: Buffer[] = []
  second.on('data', chunk => received.push(chunk))
  second.write('second-client')
  await waitFor(() => Buffer.concat(received).toString() === 'second-client')
})

test('静默客户端占住的隧道会在首字节超时后被回收并补位', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['core-token', publicPort]]), onEvent: event => events.push(event) })
  let echoConnections = 0
  echo = createServer(socket => { echoConnections += 1; socket.on('data', chunk => socket.write(chunk)) })
  const localPort = await listen(echo)
  agent = startCoreRelayAgent({
    relayHost: '127.0.0.1', relayPort: relay.dataPort, token: 'core-token', localPort, poolSize: 1, firstByteTimeoutMs: 200,
  })
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 1)

  // 只建 TCP、不发任何字节：Core 侧不能让它永久占住唯一的池位。
  const silent = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(silent)
  await new Promise<void>((resolve, reject) => { silent.once('connect', resolve); silent.once('error', reject) })
  // 首字节超时销毁隧道后，Core 会重新注册一条（已消费的空闲池连接不会触发 agent_closed 事件）。
  await waitFor(() => events.filter(event => event.type === 'agent_registered').length >= 2, 3_000)
  expect(echoConnections).toBe(0)

  // 补位后的新隧道仍能正常转发。
  const client = connect({ host: '127.0.0.1', port: publicPort })
  clients.push(client)
  await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
  const received: Buffer[] = []
  client.on('data', chunk => received.push(chunk))
  client.write('after-reclaim')
  await waitFor(() => Buffer.concat(received).toString() === 'after-reclaim')
})