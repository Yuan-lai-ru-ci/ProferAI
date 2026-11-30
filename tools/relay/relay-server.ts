/**
 * Profer 盲转发中继参考实现（P6）。
 *
 * 拓扑：
 *   Core（出站）──register(token)──▶ 中继 dataPort（连接池）
 *   远端客户端 ──TCP──▶ 中继 publicPort（按 token 预分配）──配对──▶ Core 连接 ──▶ Core 共享 TLS 端口
 *
 * 中继只转发字节：Core 的 TLS 端到端保留，中继无明文、不存 transcript。
 * token → publicPort 由部署方配置；未注册 token 的公网端口无人配对时直接断开。
 * 参考实现不包含鉴权限流与公网部署细节（由实际中继服务承载）。
 */
import { createServer, type Server, type Socket } from 'node:net'

export interface RelayServerOptions {
  /** 中继 control/data 监听地址。 */
  host?: string
  /** dataPort=0 时由系统分配；用于 Core 出站连接池。 */
  dataPort?: number
  /** token → 公网监听端口（部署方分配）。 */
  publicPorts: Map<string, number>
  /** 每个 token 允许的排队空闲连接上限（默认 16）。 */
  maxIdlePerToken?: number
  onEvent?: (event: RelayEvent) => void
}

export type RelayEvent =
  | { type: 'agent_registered'; token: string }
  | { type: 'pair'; token: string }
  | { type: 'no_agent'; token: string }
  | { type: 'agent_closed'; token: string }

export interface RelayServerHandle {
  dataPort: number
  publicPorts: Map<string, number>
  close(): Promise<void>
}

const MAX_HANDSHAKE_BYTES = 1_024
/** 握手超时：慢连接/半开连接不能长期占用中继端口。 */
const HANDSHAKE_TIMEOUT_MS = 10_000
/** 配对后等待首批 TLS 字节的上限：静默客户端不能永久占住一条 Core 隧道。 */
const PAIR_FIRST_BYTE_TIMEOUT_MS = 30_000

/** 读取首行握手；超时、超过上限或对端提前关闭返回 undefined。 */
function readHandshake(socket: Socket): Promise<string | undefined> {
  return new Promise(resolve => {
    let buffer = ''
    let settled = false
    const cleanup = (): void => { socket.off('data', onData); socket.off('close', onClose); socket.off('error', onClose); clearTimeout(timer) }
    const settle = (value: string | undefined): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onClose = (): void => settle(undefined)
    const timer = setTimeout(() => settle(undefined), HANDSHAKE_TIMEOUT_MS)
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) {
        if (buffer.length > MAX_HANDSHAKE_BYTES) { settle(undefined); return }
        return
      }
      const line = buffer.slice(0, newline)
      // 已出现换行也要校验行长度：单 chunk 可以有几十 KB，超限行不应交给 JSON.parse。
      if (newline > MAX_HANDSHAKE_BYTES) { settle(undefined); return }
      const rest = buffer.slice(newline + 1)
      // 握手后紧邻的字节属于隧道数据：暂停可读流并把剩余放回，等配对后再恢复。
      socket.pause()
      if (rest.length > 0) socket.unshift(Buffer.from(rest))
      settle(line)
    }
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.once('error', onClose)
  })
}

export async function startRelayServer(options: RelayServerOptions): Promise<RelayServerHandle> {
  const host = options.host ?? '127.0.0.1'
  const maxIdle = options.maxIdlePerToken ?? 16
  const idle = new Map<string, Socket[]>()
  const dataSockets = new Set<Socket>()
  const publicServers: Server[] = []

  const emit = (event: RelayEvent): void => { try { options.onEvent?.(event) } catch { /* 观测失败不影响转发 */ } }
  const queueIdle = (token: string, socket: Socket): void => {
    const list = idle.get(token) ?? []
    if (list.length >= maxIdle) { socket.destroy(); return }
    list.push(socket)
    idle.set(token, list)
    emit({ type: 'agent_registered', token })
    // 空闲池里的 socket 只有 close 监听时，对端 RST 会以未处理的 'error' 事件打崩进程。
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      dataSockets.delete(socket)
      const current = idle.get(token)
      if (!current) return
      const index = current.indexOf(socket)
      if (index >= 0) current.splice(index, 1)
      if (current.length === 0) idle.delete(token)
      emit({ type: 'agent_closed', token })
    })
  }
  const takeIdle = (token: string): Socket | undefined => {
    const list = idle.get(token)
    if (!list || list.length === 0) return undefined
    const socket = list.shift()!
    if (list.length === 0) idle.delete(token)
    return socket
  }

  const dataServer = createServer(socket => {
    void (async () => {
      const line = await readHandshake(socket)
      if (!line) { socket.destroy(); return }
      let handshake: { type?: string; token?: string }
      try { handshake = JSON.parse(line) as { type?: string; token?: string } } catch { socket.destroy(); return }
      if (handshake.type !== 'register' || typeof handshake.token !== 'string' || !options.publicPorts.has(handshake.token)) {
        socket.destroy(); return
      }
      socket.setNoDelay(true)
      dataSockets.add(socket)
      queueIdle(handshake.token, socket)
    })()
  })

  for (const [token, publicPort] of options.publicPorts) {
    const publicServer = createServer(publicSocket => {
      const agentSocket = takeIdle(token)
      if (!agentSocket) { emit({ type: 'no_agent', token }); publicSocket.destroy(); return }
      emit({ type: 'pair', token })
      publicSocket.setNoDelay(true)
      agentSocket.setNoDelay(true)
      let firstByteSeen = false
      const teardown = (): void => {
        clearTimeout(firstByteTimer)
        publicSocket.destroy(); agentSocket.destroy()
      }
      // 只建 TCP 不发字节的客户端会一直占着这条 agent 隧道（Core 侧池容量有限）。
      // 配对后必须尽快看到 TLS ClientHello，否则双向销毁、让 Core 补新隧道。
      const firstByteTimer = setTimeout(teardown, PAIR_FIRST_BYTE_TIMEOUT_MS)
      publicSocket.once('data', () => { if (!firstByteSeen) { firstByteSeen = true; clearTimeout(firstByteTimer) } })
      publicSocket.once('error', teardown)
      agentSocket.once('error', teardown)
      publicSocket.pipe(agentSocket)
      agentSocket.pipe(publicSocket)
      // 握手阶段曾显式 pause，配对后恢复流动。
      agentSocket.resume()
      publicSocket.resume()
      publicSocket.once('close', teardown)
      agentSocket.once('close', teardown)
    })
    await new Promise<void>((resolve, reject) => {
      publicServer.once('error', reject)
      publicServer.listen(publicPort, host, () => resolve())
    }).catch(error => {
      // 启动失败必须回收本 server，否则端口/句柄泄漏且外部无句柄可关。
      try { publicServer.close() } catch { /* 未监听时 close 会报 ERR_SERVER_NOT_RUNNING */ }
      throw error
    })
    publicServers.push(publicServer)
  }
  await new Promise<void>((resolve, reject) => {
    dataServer.once('error', reject)
    dataServer.listen(options.dataPort ?? 0, host, () => resolve())
  }).catch(error => {
    // 已创建成功的 public server 也要随启动失败一并回收。
    for (const server of publicServers) { try { server.close() } catch { /* 已关闭 */ } }
    throw error
  })
  const address = dataServer.address()
  const dataPort = typeof address === 'object' && address ? address.port : 0

  return {
    dataPort,
    publicPorts: options.publicPorts,
    close: async () => {
      for (const socket of dataSockets) socket.destroy()
      dataSockets.clear()
      for (const list of idle.values()) for (const socket of list) socket.destroy()
      idle.clear()
      await Promise.all([
        new Promise<void>(resolve => dataServer.close(() => resolve())),
        ...publicServers.map(server => new Promise<void>(resolve => server.close(() => resolve()))),
      ])
    },
  }
}