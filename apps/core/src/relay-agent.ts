/**
 * Core 侧盲中继代理（P6）：维持到中继 dataPort 的连接池，每个连接注册 token 后
 * 与中继分配的公网端口配对，字节直接转发到本机共享 TLS 端口。
 *
 * 中继只见密文：客户端仍按 Core 证书/SPKI 建立端到端 TLS。
 * 空闲池默认 4；隧道被消费或断开后自动补充（退避 500ms），stop() 全部释放。
 */
import { connect, type Socket } from 'node:net'

export interface CoreRelayAgentOptions {
  relayHost: string
  relayPort: number
  token: string
  /** 本机共享 TLS 端口（CoreConnectionHost state().port）。 */
  localPort: number
  localHost?: string
  poolSize?: number
  /** 建连超时（SYN 黑洞防护）。 */
  connectTimeoutMs?: number
  /** 隧道被中继配对后等待首批 TLS 字节的上限；超时销毁，避免静默连接永久占住池。 */
  firstByteTimeoutMs?: number
  onLog?: (message: string) => void
}

export interface CoreRelayAgentHandle {
  stop(): void
}

export interface CoreRelayEnvConfig {
  relayHost: string
  relayPort: number
  token: string
  /** 公网入口（https://host:port），邀请时附加为中继线路。 */
  publicUrl?: string
}

/** 读取中继环境配置；三项缺一或非法时整体忽略（Core 仍正常启动）。 */
export function relayConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CoreRelayEnvConfig | undefined {
  const host = env.PROFER_CORE_RELAY_HOST?.trim()
  const portText = env.PROFER_CORE_RELAY_PORT?.trim()
  const token = env.PROFER_CORE_RELAY_TOKEN?.trim()
  if (!host && !portText && !token) return undefined
  const port = Number(portText)
  if (!host || !token || !Number.isInteger(port) || port < 1 || port > 65_535) {
    console.warn('[Core][Relay] 中继配置不完整或无效，已忽略（需要 HOST/PORT/TOKEN）')
    return undefined
  }
  const publicUrl = env.PROFER_CORE_RELAY_PUBLIC_URL?.trim()
  // 邀请里会原样附带该地址；非法会让每次创建邀请都失败，所以启动时就校验，非法只告警忽略。
  if (publicUrl) {
    try {
      const url = new URL(publicUrl)
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('not a bare https origin')
    } catch {
      console.warn('[Core][Relay] PROFER_CORE_RELAY_PUBLIC_URL 不是合法的 HTTPS origin，已忽略')
      return { relayHost: host, relayPort: port, token }
    }
  }
  return { relayHost: host, relayPort: port, token, ...(publicUrl ? { publicUrl } : {}) }
}

export function startCoreRelayAgent(options: CoreRelayAgentOptions): CoreRelayAgentHandle {
  const poolSize = Math.max(1, Math.min(32, options.poolSize ?? 4))
  const localHost = options.localHost ?? '127.0.0.1'
  /** 当前仍未配对的空闲隧道（计入池容量）。 */
  const idleSockets = new Set<Socket>()
  /** 全部活跃 socket（含已配对隧道），stop() 时统一释放。 */
  const sockets = new Set<Socket>()
  let stopped = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  // 连续失败退避：令牌错误/中继不可达时 500ms 固定重连会变成每秒 2 次 × 池大小的连接风暴。
  let retryDelayMs = 500
  const MAX_RETRY_DELAY_MS = 10_000

  const log = (message: string): void => { try { options.onLog?.(message) } catch { /* 观测失败不影响转发 */ } }

  const schedule = (): void => {
    if (stopped || retryTimer) return
    const delay = retryDelayMs
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS)
    retryTimer = setTimeout(() => { retryTimer = undefined; maintain() }, delay)
    ;(retryTimer as { unref?: () => void }).unref?.()
  }

  const resetRetryDelay = (): void => { retryDelayMs = 500 }

  const openTunnel = (): void => {
    if (stopped) return
    const socket = connect({ host: options.relayHost, port: options.relayPort })
    idleSockets.add(socket)
    sockets.add(socket)
    let local: Socket | undefined
    // 建连超时：SYN 黑洞（半开网络/中间设备静默丢包）时既不 error 也不 close，
    // 会让 socket 永久占着池容量，整个中继停摆到 OS 超时。
    const connectTimer = setTimeout(() => socket.destroy(), options.connectTimeoutMs ?? 10_000)
    ;(connectTimer as { unref?: () => void }).unref?.()
    socket.once('connect', () => {
      clearTimeout(connectTimer)
      socket.write(`${JSON.stringify({ type: 'register', token: options.token })}\n`)
      // 中继只在公网客户端配对后才会回送隧道字节。等到首个字节再连本机 TLS 端口：
      // 空闲池里的本地连接没有任何 TLS ClientHello，会被共享 TLS 端口的握手超时回收。
      // 但静默客户端可以借此永久占住隧道（不发字节就不会 close），所以这里补首字节上限。
      const firstByteTimer = setTimeout(() => socket.destroy(), options.firstByteTimeoutMs ?? 30_000)
      ;(firstByteTimer as { unref?: () => void }).unref?.()
      socket.once('data', firstChunk => {
        clearTimeout(firstByteTimer)
        socket.pause()
        resetRetryDelay()
        log('[Core][Relay] 隧道已配对')
        // 隧道一旦被消费就移出空闲池并立即补一条：否则第 poolSize+1 个远程客户端
        // 会收到 no_agent，即使线路完全健康。
        idleSockets.delete(socket)
        if (!stopped) maintain()
        const next = connect({ host: localHost, port: options.localPort })
        local = next
        let localReady = false
        const destroyBoth = (): void => { socket.destroy(); next.destroy() }
        next.once('connect', () => {
          localReady = true
          next.write(firstChunk)
          socket.pipe(next)
          next.pipe(socket)
          socket.resume()
        })
        next.once('error', () => { if (!localReady) { log(`[Core][Relay] 本机 TLS 端口连接失败: ${options.localPort}`); destroyBoth() } })
        next.once('close', () => { if (!stopped) destroyBoth() })
        socket.once('error', () => next.destroy())
        socket.once('close', () => next.destroy())
      })
      socket.once('close', () => clearTimeout(firstByteTimer))
    })
    socket.once('error', () => { /* close 会处理清理 */ })
    socket.once('close', () => {
      clearTimeout(connectTimer)
      local?.destroy()
      idleSockets.delete(socket)
      sockets.delete(socket)
      if (!stopped) schedule()
    })
  }

  const maintain = (): void => {
    if (stopped) return
    while (idleSockets.size < poolSize) openTunnel()
  }

  maintain()
  return {
    stop: () => {
      stopped = true
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      idleSockets.clear()
    },
  }
}