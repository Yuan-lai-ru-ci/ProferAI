import { closeCoreServer, createCoreServer, listenCoreServer } from './server'
import { acquireCoreExecutionLock, acquireLocalCoreOwner, requireLocalCoreOwnerPlatform } from '@profer/session-store/execution-lock'
import { CoreConnectionHost } from './connection-host'
import { parseCoreConfig } from './config'
import { bindProgrammaticHost } from './programmatic-host'
import { createCoreAgentRuntime } from './runtime'
import { seedCoreBuiltinGlobalSkills } from './default-skills'
import { corePerfMetrics } from './perf-metrics'
import { runPiExecutor } from './pi-executor-child'
import { relayConfigFromEnv, startCoreRelayAgent, type CoreRelayAgentHandle } from './relay-agent'
import { CORE_EXECUTOR_ENV_FLAG } from '@profer/shared'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export { runPiExecutor }

const VERSION = '0.1.34'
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
  const coreId = stableCoreId(config.configDir, config.coreId)
  if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1' && !config.apiKey) {
    throw new Error('PROFER_CORE_API_KEY is required when listening on a non-loopback address')
  }
  const metrics = corePerfMetrics()
  metrics.startSampling()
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
    connection = await CoreConnectionHost.open(config.configDir, coreId, { version: VERSION, runtime, apiKey: config.apiKey, coreId },
      independent ? () => finishShutdown('owner request') : undefined, syncRelayAgent)
  } catch (error) { await runtime.shutdown(); throw error }
  // 启动时共享已开启会由 open() 恢复并触发回调；这里兜底同步一次（关闭态为 no-op）。
  syncRelayAgent(connection.service.state())
  const server = createCoreServer({
    connectionHandler: connection.handleOwner,
    openTerminal: independent ? () => bindProgrammaticHost(runtime, config, { configDir: config.configDir, interactive: true }) : undefined,
    version: VERSION, runtime, apiKey: config.apiKey, coreId,
    ...(config.debug ? { debug: { configDir: config.configDir, workspaceRoot: config.workspaceRoot, mockAgent: config.mockAgent === true, startedAt, profile: config.profile } } : {}),
  })

  let shutdownPromise: Promise<void> | undefined
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise
    process.stdout.write(`[Core] 收到 ${signal}，正在关闭\n`)
    shutdownPromise = (async () => {
      metrics.stopSampling()
      relayAgent?.stop()
      try { await owner?.remove() } catch (error) { console.error('[Core] 无法撤下本机连接文件', error) }
      await connection.close()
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
      // 共享监听可能仍持有底层句柄；关闭完成即显式退出，避免“已停服但进程不退”。
      process.exit(0)
    }).catch((error: unknown) => {
      console.error('[Core] 关闭失败', error)
      process.exit(1)
    })
  }

  process.on('SIGINT', finishShutdown)
  process.on('SIGTERM', finishShutdown)
  let boundPort = config.port
  try {
    await listenCoreServer(server, config.host, config.port)
    const address = server.address()
    if (address && typeof address !== 'string') boundPort = address.port
    if (independent && !shutdownPromise) await owner!.publish({ version: 1, pid: process.pid, port: boundPort, coreId, token: config.apiKey! })
  } catch (error) {
    metrics.stopSampling()
    relayAgent?.stop()
    process.removeListener('SIGINT', finishShutdown)
    process.removeListener('SIGTERM', finishShutdown)
    await connection.close()
    await closeCoreServer(server)
    await runtime.shutdown()
    throw error
  }

  process.stdout.write(`[Core] listening on http://${config.host}:${boundPort}\n`)
  process.stdout.write(`[Core] config directory: ${config.configDir}\n`)
  if (config.debug) {
    process.stdout.write('[Core] debug routes enabled: GET /debug/state, GET /debug/metrics, POST /debug/reset\n')
    if (config.mockAgent) process.stdout.write('[Core] mock agent enabled: replies are synthetic, no provider call\n')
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
