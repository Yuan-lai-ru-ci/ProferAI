/**
 * Core 侧盲中继代理（P6）：维持到中继 dataPort 的连接池，每个连接注册 token 后
 * 与中继分配的公网端口配对，字节直接转发到本机共享 TLS 端口。
 *
 * 中继只见密文：客户端仍按 Core 证书/SPKI 建立端到端 TLS。
 * 池大小默认 4；连接被消费或断开后自动补充（退避 500ms），stop() 全部释放。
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
  return { relayHost: host, relayPort: port, token, ...(publicUrl ? { publicUrl } : {}) }
}

export function startCoreRelayAgent(options: CoreRelayAgentOptions): CoreRelayAgentHandle {
  const poolSize = Math.max(1, Math.min(32, options.poolSize ?? 4))
  const localHost = options.localHost ?? '127.0.0.1'
  const sockets = new Set<Socket>()
  let stopped = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const log = (message: string): void => { try { options.onLog?.(message) } catch { /* 观测失败不影响转发 */ } }

  const schedule = (): void => {
    if (stopped || retryTimer) return
    retryTimer = setTimeout(() => { retryTimer = undefined; maintain() }, 500)
    ;(retryTimer as { unref?: () => void }).unref?.()
  }

  const openTunnel = (): void => {
    if (stopped) return
    const socket = connect({ host: options.relayHost, port: options.relayPort })
    sockets.add(socket)
    let paired = false
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ type: 'register', token: options.token })}\n`)
      const local = connect({ host: localHost, port: options.localPort })
      let localReady = false
      const destroyBoth = (): void => { socket.destroy(); local.destroy() }
      local.once('connect', () => {
        localReady = true
        socket.pipe(local)
        local.pipe(socket)
        socket.resume()
      })
      local.once('error', () => { if (!localReady) { log(`[Core][Relay] 本机 TLS 端口连接失败: ${options.localPort}`); destroyBoth() } })
      local.once('close', () => { if (!stopped) destroyBoth() })
      socket.once('close', () => { local.destroy() })
      socket.once('error', () => local.destroy())
      // 标记：socket 一旦收到隧道数据即视为被配对（用于日志）。
      socket.once('data', () => { if (!paired) { paired = true; log('[Core][Relay] 隧道已配对') } })
    })
    socket.once('error', () => { /* close 会处理清理 */ })
    socket.once('close', () => {
      sockets.delete(socket)
      if (!stopped) schedule()
    })
  }

  const maintain = (): void => {
    if (stopped) return
    while (sockets.size < poolSize) openTunnel()
  }

  maintain()
  return {
    stop: () => {
      stopped = true
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    },
  }
}