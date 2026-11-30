import { closeCoreServer, createCoreServer, listenCoreServer } from './server'
import { acquireCoreExecutionLock, acquireLocalCoreOwner, requireLocalCoreOwnerPlatform } from '@profer/session-store/execution-lock'
import { CoreConnectionHost } from './connection-host'
import { parseCoreConfig } from './config'
import { createCoreAgentRuntime } from './runtime'
import { seedCoreBuiltinGlobalSkills } from './default-skills'
import { startDesktopPipeServer } from './desktop-pipe'
import { corePerfMetrics } from './perf-metrics'
import { runPiExecutor } from './pi-executor-child'
import { relayConfigFromEnv, startCoreRelayAgent, type CoreRelayAgentHandle } from './relay-agent'
import { CORE_EXECUTOR_ENV_FLAG } from '@profer/shared'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const VERSION = '0.1.25'
const CORE_ID_FILE = 'core-id'

function stableCoreId(configDir: string, configured?: string): string {
  if (configured?.trim()) return configured.trim()
  const path = join(configDir, CORE_ID_FILE)
  try { return readFileSync(path, 'utf8').trim() }
  catch {
    const id = randomUUID()
    mkdirSync(configDir, { recursive: true })
    writeFileSync(path, id, { mode: 0o600 })
    return id
  }
}

export async function startCore(argv = process.argv.slice(2)): Promise<void> {
  const independent = argv.includes('--desktop-independent')
  const config = parseCoreConfig({ argv })
  if (independent) {
    requireLocalCoreOwnerPlatform()
    if (config.host !== '127.0.0.1') throw new Error('独立本机 Core owner 必须监听 127.0.0.1')
    config.workspaceRoot = join(config.configDir, 'agent-workspaces')
    config.desktopWorkspaceIndexPath = join(config.configDir, 'agent-workspaces.json')
    config.desktopWorkspaceIndexWritable = true
    config.desktopAutomationTimeZone ??= Intl.DateTimeFormat().resolvedOptions().timeZone
    config.apiKey ??= randomUUID()
  }
  const owner = independent ? await acquireLocalCoreOwner(config.configDir, {
    runtimeDir: process.env.PROFER_CORE_RUNTIME_DIR,
    onLockLost: () => { console.error('[Core] 原生写锁丢失，立即停止 writer'); process.exit(1) },
  }) : undefined
  const release = owner ? () => owner.release() : acquireCoreExecutionLock(config.configDir)
  try { await startOwnedCore(config, release, independent, owner) }
  catch (error) { await release(); throw error }
}

async function startOwnedCore(config: ReturnType<typeof parseCoreConfig>, release: () => void | Promise<void>, independent: boolean, owner?: Awaited<ReturnType<typeof acquireLocalCoreOwner>>): Promise<void> {
  // 管道模式下 stdout 只承载 RPC 帧；所有日志改走 stderr，避免污染协议流。
  if (config.desktopPipe) {
    const log = (...args: unknown[]): void => { process.stderr.write(args.map(value => typeof value === 'string' ? value : String(value)).join(' ') + '\n') }
    console.log = log
    console.info = log
    console.debug = log
  }
  const coreId = stableCoreId(config.configDir, config.coreId)
  if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1' && !config.apiKey) {
    throw new Error('PROFER_CORE_API_KEY is required when listening on a non-loopback address')
  }
  const metrics = corePerfMetrics()
  metrics.startSampling()
  const ownerToken = config.apiKey ?? (config.desktopPipe ? randomUUID() : undefined)
  const runtime = createCoreAgentRuntime({ ...config, coreId }, { independent })
  // 无头 Core 没有桌面参与播种；随包内置 Skill 必须先于任何 Agent/Skill 读取就位。
  try { seedCoreBuiltinGlobalSkills(config) }
  catch (error) { console.warn('[Core] 内置 Skill 初始化失败:', error instanceof Error ? error.message : error) }
  const startedAt = Date.now()
  // P6：可选盲中继代理——共享开启时维持到中继的连接池，把公网入口字节转发到本机共享 TLS 端口。
  // 共享开关是热状态（PUT /connection/sharing 可随时启停），代理随回调启停/换端口，不要求重启 Core。
  const relayConfig = relayConfigFromEnv()
  let relayAgent: CoreRelayAgentHandle | undefined
  let relayAgentPort: number | undefined
  const syncRelayAgent = (sharing: { sharingEnabled: boolean; port: number }): void => {
    if (!relayConfig) return
    if (!sharing.sharingEnabled || sharing.port <= 0) {
      if (!relayAgent) return
      relayAgent.stop()
      relayAgent = undefined
      relayAgentPort = undefined
      console.info('[Core][Relay] 共享已关闭，中继代理已停止')
      return
    }
    if (relayAgent && relayAgentPort === sharing.port) return
    relayAgent?.stop()
    relayAgent = undefined
    relayAgentPort = sharing.port
    try {
      relayAgent = startCoreRelayAgent({
        relayHost: relayConfig.relayHost, relayPort: relayConfig.relayPort, token: relayConfig.token,
        localPort: sharing.port, onLog: message => console.info(message),
      })
    } catch (error) {
      // 中继是部署增强项：连接参数非法等同步错误不能中断 Core 启动或共享本身。
      relayAgentPort = undefined
      console.warn('[Core][Relay] 中继代理启动失败，已忽略：', error instanceof Error ? error.message : error)
      return
    }
    console.info(`[Core][Relay] 中继代理已启动（${relayConfig.relayHost}:${relayConfig.relayPort} → 本机共享端口 ${sharing.port}）`)
  }
  let connection: CoreConnectionHost
  try {
    connection = await CoreConnectionHost.open(config.configDir, coreId, { version: VERSION, runtime, apiKey: ownerToken, coreId },
      independent ? () => finishShutdown('owner request') : undefined, syncRelayAgent)
  } catch (error) { await runtime.shutdown(); throw error }
  // 启动时共享已开启会由 open() 恢复并触发回调；这里兜底同步一次（关闭态为 no-op）。
  syncRelayAgent(connection.service.state())
  const server = createCoreServer({
    connectionHandler: connection.handleOwner,
    version: VERSION, runtime, apiKey: ownerToken, coreId,
    ...(config.debug ? { debug: { configDir: config.configDir, workspaceRoot: config.workspaceRoot, mockAgent: config.mockAgent === true, startedAt, profile: config.profile } } : {}),
  })

  let shutdownPromise: Promise<void> | undefined
  let pipeServer: { close(): Promise<void> } | undefined
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise
    process.stdout.write(`[Core] 收到 ${signal}，正在关闭\n`)
    if (!independent && process.env.PROFER_CORE_DESKTOP_PARENT_PIPE === '1') process.stdin.pause()
    shutdownPromise = (async () => {
      metrics.stopSampling()
      relayAgent?.stop()
      try { await owner?.remove() } catch (error) { console.error('[Core] 无法撤下本机连接文件', error) }
      await connection.close()
      await pipeServer?.close()
      await closeCoreServer(server)
      await runtime.shutdown()
      await release()
    })()
    return shutdownPromise
  }
  function finishShutdown(signal: string): void {
    void shutdown(signal).then(() => {
      process.removeListener('SIGINT', finishShutdown)
      process.removeListener('SIGTERM', finishShutdown)
      // 管道/共享监听可能仍持有底层句柄；关闭完成即显式退出，避免“已停服但进程不退”。
      process.exit(0)
    }).catch((error: unknown) => {
      console.error('[Core] 关闭失败', error)
      process.exit(1)
    })
  }

  process.on('SIGINT', finishShutdown)
  process.on('SIGTERM', finishShutdown)
  // 随桌面启动的 Core 通过匿名管道感知宿主消失；独立服务不绑定桌面寿命。
  if (!independent && process.env.PROFER_CORE_DESKTOP_PARENT_PIPE === '1') {
    process.stdin.once('end', () => finishShutdown('desktop pipe closed'))
    process.stdin.resume()
    if (process.stdin.readableEnded) finishShutdown('desktop pipe closed')
  }

  let boundPort = config.port
  try {
    if (config.desktopPipe) {
      if (!ownerToken) throw new Error('桌面管道需要内部 owner 凭据')
      pipeServer = startDesktopPipeServer({
        server, ownerToken,
        input: process.stdin,
        output: process.stdout,
        onShutdown: signal => finishShutdown(signal),
      })
    } else {
      await listenCoreServer(server, config.host, config.port)
      const address = server.address()
      if (address && typeof address !== 'string') boundPort = address.port
      if (independent && !shutdownPromise) await owner!.publish({ version: 1, pid: process.pid, port: boundPort, coreId, token: config.apiKey! })
    }
  } catch (error) {
    metrics.stopSampling()
    relayAgent?.stop()
    process.removeListener('SIGINT', finishShutdown)
    process.removeListener('SIGTERM', finishShutdown)
    await pipeServer?.close()
    await connection.close()
    await closeCoreServer(server)
    await runtime.shutdown()
    throw error
  }

  if (!config.desktopPipe) process.stdout.write(`[Core] listening on http://${config.host}:${boundPort}\n`)
  ;(config.desktopPipe ? process.stderr : process.stdout).write(`[Core] config directory: ${config.configDir}\n`)
  if (config.debug) {
    const log = config.desktopPipe ? process.stderr : process.stdout
    log.write('[Core] debug routes enabled: GET /debug/state, GET /debug/metrics, POST /debug/reset\n')
    if (config.mockAgent) log.write('[Core] mock agent enabled: replies are synthetic, no provider call\n')
  }
}

if (import.meta.main) {
  if (process.env[CORE_EXECUTOR_ENV_FLAG] === '1') {
    // P2：宿主为每会话拉起的 Pi 执行器入口；stdout 只承载执行器帧。
    runPiExecutor().then(() => { process.exit(0) }).catch((error: unknown) => {
      console.error('[Core][PiExecutor] failed', error)
      process.exit(1)
    })
  } else {
    startCore().catch((error: unknown) => {
      console.error('[Core] failed to start', error)
      process.exitCode = 1
    })
  }
}
