import { afterEach, expect, test } from 'bun:test'
import { connect, createServer, type Server } from 'node:net'
import { startRelayServer, type RelayEvent, type RelayServerHandle } from './relay-server'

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

async function agentConnect(dataPort: number, token: string): Promise<ReturnType<typeof connect>> {
  const socket = connect({ host: '127.0.0.1', port: dataPort })
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.write(`${JSON.stringify({ type: 'register', token })}\n`)
  return socket
}

function readAll(socket: ReturnType<typeof connect>): { data: Buffer[]; done: Promise<Buffer> } {
  const data: Buffer[] = []
  const done = new Promise<Buffer>(resolve => {
    socket.on('data', chunk => data.push(chunk))
    socket.once('end', () => resolve(Buffer.concat(data)))
    socket.once('close', () => resolve(Buffer.concat(data)))
  })
  return { data, done }
}

let relay: RelayServerHandle | undefined
let echo: Server | undefined
const sockets: Array<ReturnType<typeof connect>> = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await relay?.close(); relay = undefined
  await new Promise<void>(resolve => echo ? echo.close(() => resolve()) : resolve()); echo = undefined
})

test('中继把公网连接盲转发到注册的 Core 数据连接（双向）', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['token-a', publicPort]]), onEvent: event => events.push(event) })
  // 假 Core：把收到的字节原样回写（模拟 TLS 服务）。
  echo = createServer(socket => { socket.on('data', chunk => socket.write(chunk)) })
  await listen(echo)

  const agentSocket = await agentConnect(relay.dataPort, 'token-a')
  sockets.push(agentSocket)
  // 假 Core：agentSocket 上的隧道字节直接连到回环 echo 服务（模拟 Core 的共享 TLS 端口）。
  const upstream = connect({ host: '127.0.0.1', port: (echo.address() as { port: number }).port })
  await new Promise<void>((resolve, reject) => { upstream.once('connect', resolve); upstream.once('error', reject) })
  agentSocket.pipe(upstream).pipe(agentSocket)

  const client = connect({ host: '127.0.0.1', port: publicPort })
  sockets.push(client)
  await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject) })
  const received: Buffer[] = []
  client.on('data', chunk => received.push(chunk))
  client.write('ping-through-relay')
  await Bun.sleep(200)
  expect(Buffer.concat(received).toString()).toBe('ping-through-relay')
  expect(events.filter(event => event.type === 'pair')).toHaveLength(1)
})

test('没有空闲数据连接时公网连接被拒绝', async () => {
  const events: RelayEvent[] = []
  const publicPort = await freePort()
  relay = await startRelayServer({ publicPorts: new Map([['token-b', publicPort]]), onEvent: event => events.push(event) })
  const client = connect({ host: '127.0.0.1', port: publicPort })
  sockets.push(client)
  const closed = new Promise<void>(resolve => { client.once('close', () => resolve()); client.once('error', () => resolve()) })
  await closed
  expect(events.some(event => event.type === 'no_agent')).toBe(true)
})

test('未知 token 的注册连接被立即断开', async () => {
  relay = await startRelayServer({ publicPorts: new Map([['token-c', await freePort()]]) })
  const socket = await agentConnect(relay.dataPort, 'unknown')
  sockets.push(socket)
  const closed = new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.once('error', () => resolve()) })
  const raced = await Promise.race([closed.then(() => 'closed'), Bun.sleep(500).then(() => 'open')])
  expect(raced).toBe('closed')
})