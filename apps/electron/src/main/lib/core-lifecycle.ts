import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { ensureIndependentOwner, pickLocalCoreEnvironment, shutdownIndependentCore, type LocalCoreOwnerEndpoint } from '@profer/session-store/execution-lock'
import { awaitQuitCleanup } from './quit-cleanup'
import { CoreClient } from './core-client'
import { createCorePipeClient, type CorePipeClient } from './core-pipe-transport'
import type { ProviderType } from '@profer/shared'
import { CORE_MIN_COMPATIBLE_VERSION, isCoreVersionCompatible } from '@profer/shared'

const LOCAL_CORE_PROTOCOL_VERSION = 1

export interface CoreLaunchSpec {
  command: string
  args: string[]
  cwd?: string
}

export interface CoreLifecycleOptions {
  independent?: boolean
  configDir: string
  workspaceRoot: string
  coreBinary?: string
  coreEntry?: string
  bunCommand?: string
  resourcesPath?: string
  packaged?: boolean
  env?: NodeJS.ProcessEnv
  /** 明文凭据只在启动子进程时短暂放入环境，不写入 Core 配置文件。 */
  channels?: Array<{
    id: string
    name: string
    provider: ProviderType
    apiKey: string
    baseUrl?: string
    agentBaseUrl?: string
    credentialMode?: 'api-key' | 'oauth'
    apiProtocol?: 'responses' | 'chat-completions'
    codexOAuthCredentials?: Record<string, unknown>
    xaiOAuthCredentials?: Record<string, unknown>
  }>
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  healthTimeoutMs?: number
  /** 内嵌本机 Core 的桌面通道；缺省由 PROFER_CORE_LOCAL_TRANSPORT 决定。 */
  localTransport?: 'pipe' | 'http'
  onStatus?: (status: 'starting' | 'ready' | 'error' | 'stopped', error?: string) => void
  onOutput?: (line: string) => void
}

export interface StartedCore {
  baseUrl: string
  client: CoreClient
}

/**
 * 内嵌 Core 的桌面通道：macOS/Linux 默认管道直连，Windows 在打包冒烟通过前保持 HTTP。
 * PROFER_CORE_LOCAL_TRANSPORT=http 可回退；独立本机 Core 与远程 Core 不走这里。
 */
export function resolveLocalCoreTransport(explicit?: 'pipe' | 'http'): 'pipe' | 'http' {
  if (explicit) return explicit
  const env = process.env.PROFER_CORE_LOCAL_TRANSPORT
  if (env === 'pipe' || env === 'http') return env
  return process.platform === 'win32' ? 'http' : 'pipe'
}

function isExecutableFile(path: string | undefined): path is string {
  return Boolean(path && existsSync(path))
}

export function resolveCoreLaunchSpec(options: Pick<CoreLifecycleOptions, 'coreBinary' | 'coreEntry' | 'bunCommand' | 'resourcesPath' | 'packaged' | 'env'>): CoreLaunchSpec {
  const env = options.env ?? process.env
  const configuredBinary = options.coreBinary ?? env.PROFER_CORE_BIN
  if (configuredBinary) return { command: configuredBinary, args: [] }

  if (options.packaged) {
    const bundled = join(options.resourcesPath ?? '', 'bin', process.platform === 'win32' ? 'profer-core.exe' : 'profer-core')
    if (isExecutableFile(bundled)) return { command: bundled, args: [] }
    throw new Error('打包应用缺少 Profer Core 二进制，请设置 PROFER_CORE_BIN')
  }

  const configuredEntry = options.coreEntry
  const entryCandidates = configuredEntry
    ? [configuredEntry]
    : [resolve(process.cwd(), 'apps/core/src/index.ts'), resolve(process.cwd(), '../core/src/index.ts')]
  const entry = entryCandidates.find(candidate => existsSync(candidate))
  if (!entry) throw new Error('开发环境未找到 apps/core/src/index.ts，请从 Profer 仓库启动 Electron')
  // Windows 的 npm 全局安装常只把 bun.cmd 放进 PATH；spawn 不经 shell，必须定位真正的 exe。
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  const pathBun = process.platform === 'win32'
    ? pathValue.split(delimiter).filter(Boolean)
      .flatMap(directory => [join(directory, 'bun.exe'), join(directory, 'node_modules', 'bun', 'bin', 'bun.exe')])
      .find(candidate => isExecutableFile(candidate))
    : undefined
  return { command: options.bunCommand ?? env.PROFER_BUN_PATH ?? pathBun ?? 'bun', args: [entry] }
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolvePromise())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>(resolvePromise => server.close(() => resolvePromise()))
  if (!port) throw new Error('无法分配 Core 端口')
  return port
}

export class LocalCoreLifecycle {
  private readonly options: CoreLifecycleOptions
  private readonly spawnImpl: NonNullable<CoreLifecycleOptions['spawnImpl']>
  private child: ChildProcess | null = null
  private attaching: CoreClient | null = null
  private started: StartedCore | null = null
  private pipeClient: CorePipeClient | null = null
  private token: string | null = null
  private startupError: Error | null = null
  private starting: Promise<StartedCore> | null = null
  private stopping = false
  private shuttingDown = false
  private independentOwner: Promise<LocalCoreOwnerEndpoint> | undefined

  constructor(options: CoreLifecycleOptions) {
    this.options = options
    this.spawnImpl = options.spawnImpl ?? spawn
  }

  async start(): Promise<StartedCore> {
    if (this.started) return this.started
    if (this.starting) return this.starting
    this.options.onStatus?.('starting')
    this.starting = this.startOnce().catch(error => {
      this.options.onStatus?.('error', error instanceof Error ? error.message : String(error))
      throw error
    }).finally(() => { this.starting = null })
    return this.starting
  }

  private async startOnce(): Promise<StartedCore> {
    this.stopping = false
    if (this.options.independent) return this.attachIndependent()
    if (resolveLocalCoreTransport(this.options.localTransport) === 'pipe') return this.startPipeOnce()
    const port = await reserveLoopbackPort()
    if (this.stopping) throw new Error('本机 Core 启动已取消')
    const token = randomUUID()
    const spec = resolveCoreLaunchSpec(this.options)
    const env = {
      ...pickLocalCoreEnvironment(this.options.env ?? process.env, process.platform, true),
      PROFER_CORE_PROFILE: 'embedded',
      PROFER_CORE_DESKTOP_PARENT_PIPE: '1',
      PROFER_CORE_LISTEN: `127.0.0.1:${port}`,
      PROFER_CORE_API_KEY: token,
      PROFER_CONFIG_DIR: resolve(this.options.configDir),
      PROFER_CORE_WORKSPACE_ROOT: resolve(this.options.workspaceRoot),
      PROFER_CORE_DESKTOP_WORKSPACE_INDEX: join(resolve(this.options.configDir), 'agent-workspaces.json'),
      PROFER_CORE_DESKTOP_WORKSPACE_INDEX_WRITABLE: '1',
      PROFER_CORE_DESKTOP_AUTOMATION_TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(this.options.channels && this.options.channels.length > 0 ? { PROFER_CORE_CHANNELS_JSON: JSON.stringify(this.options.channels) } : {}),
    }
    const child = this.spawnImpl(spec.command, spec.args, {
      cwd: spec.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.startupError = null
    child.on('error', error => { this.startupError = error })
    child.once('exit', (code, signal) => {
      if (this.child !== child || this.stopping) return
      this.started?.client.close()
      this.pipeClient?.close()
      this.pipeClient = null
      this.started = null
      this.token = null
      this.options.onStatus?.('error', `Profer Core 已退出（${signal ?? code ?? 'unknown'}）`)
    })
    child.stdout?.on('data', chunk => this.options.onOutput?.(String(chunk).trim()))
    let startupStderr = ''
    child.stderr?.on('data', chunk => {
      startupStderr = (startupStderr + String(chunk)).slice(-4096)
      this.options.onOutput?.(String(chunk).trim())
    })
    const baseUrl = `http://127.0.0.1:${port}`
    const client = new CoreClient({ baseUrl, token, fetchImpl: this.options.fetchImpl, recoverEvents: true })
    try {
      await this.waitForHealth(client)
      await client.connect()
    } catch (error) {
      client.close()
      await this.stop()
      if (startupStderr.trim()) {
        // 只保留明确的错误行，不将完整stderr（可能含业务参数）回显到界面。
        const cause = startupStderr.split(/\r?\n/).map(line => line.trim()).find(line => /^(?:error:|Error:|\[Core\] failed to start)/.test(line) && !/\d+ \|/.test(line))
        if (cause && error instanceof Error) throw new Error(`${error.message}：${cause.slice(0, 300)}`)
      }
      throw error
    }
    this.token = token
    this.started = { baseUrl, client }
    this.options.onStatus?.('ready')
    return this.started
  }

  /** 桌面与内嵌 Core 的 fd 3/4 管道：不分配端口、不生成 API Token、不走 HTTP/WS。 */
  private async startPipeOnce(): Promise<StartedCore> {
    const spec = resolveCoreLaunchSpec(this.options)
    const env = {
      ...pickLocalCoreEnvironment(this.options.env ?? process.env, process.platform, true),
      PROFER_CORE_PROFILE: 'embedded',
      PROFER_CORE_DESKTOP_PARENT_PIPE: '1',
      PROFER_CORE_DESKTOP_PIPE: '1',
      PROFER_CONFIG_DIR: resolve(this.options.configDir),
      PROFER_CORE_WORKSPACE_ROOT: resolve(this.options.workspaceRoot),
      PROFER_CORE_DESKTOP_WORKSPACE_INDEX: join(resolve(this.options.configDir), 'agent-workspaces.json'),
      PROFER_CORE_DESKTOP_WORKSPACE_INDEX_WRITABLE: '1',
      PROFER_CORE_DESKTOP_AUTOMATION_TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(this.options.channels && this.options.channels.length > 0 ? { PROFER_CORE_CHANNELS_JSON: JSON.stringify(this.options.channels) } : {}),
    }
    const child = this.spawnImpl(spec.command, spec.args, {
      cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    this.child = child
    this.startupError = null
    child.on('error', error => { this.startupError = error })
    child.once('exit', (code, signal) => {
      if (this.child !== child || this.stopping) return
      this.started?.client.close()
      this.pipeClient?.close()
      this.pipeClient = null
      this.started = null
      this.options.onStatus?.('error', `Profer Core 已退出（${signal ?? code ?? 'unknown'}）`)
    })
    // stdout 是 RPC 帧，不能当日志转发；日志只走 stderr。
    let startupStderr = ''
    child.stderr?.on('data', chunk => {
      startupStderr = (startupStderr + String(chunk)).slice(-4096)
      this.options.onOutput?.(String(chunk).trim())
    })
    const input = child.stdin, output = child.stdout
    if (!input || !output) throw new Error('本机 Core 管道 stdin/stdout 不可用')
    const pipeClient = createCorePipeClient({ input: input as import('node:stream').Writable, output: output as import('node:stream').Readable })
    this.pipeClient = pipeClient
    const client = new CoreClient({
      baseUrl: 'http://core.pipe.local', token: 'pipe',
      fetchImpl: pipeClient.fetchImpl, webSocketFactory: pipeClient.webSocketFactory,
      recoverEvents: true, reconnect: false,
    })
    try {
      await this.waitForHealth(client)
      await client.connect()
    } catch (error) {
      client.close()
      pipeClient.close()
      this.pipeClient = null
      await this.stop()
      if (startupStderr.trim()) {
        const cause = startupStderr.split(/\r?\n/).map(line => line.trim()).find(line => /^(?:error:|Error:|\[Core\] failed to start)/.test(line) && !/\d+ \|/.test(line))
        if (cause && error instanceof Error) throw new Error(`${error.message}：${cause.slice(0, 300)}`)
      }
      throw error
    }
    this.started = { baseUrl: 'http://core.pipe.local', client }
    this.options.onStatus?.('ready')
    return this.started
  }

  private async attachIndependent(): Promise<StartedCore> {
    const runtimeDir = process.platform === 'win32' ? this.windowsRuntimeDir() : undefined
    const configDir = resolve(this.options.configDir)
    const discovery = this.independentOwner = ensureIndependentOwner(this.options.configDir, {
      runtimeDir,
      launch: () => ({ ...resolveCoreLaunchSpec(this.options), ...(runtimeDir ? { runtimeDir } : {}) }),
      // 独立 Core 与桌面共用同一个数据根：工作区目录、桌面 v4 工作区索引和自动化时区都必须显式传入，
      // 否则 Core 会退到 <configDir>/workspaces 自建一套工作区，桌面里的工作区看起来像丢了。
      env: {
        ...(this.options.env ?? process.env),
        PROFER_CORE_PROFILE: 'independent',
        PROFER_CORE_WORKSPACE_ROOT: resolve(this.options.workspaceRoot),
        PROFER_CORE_DESKTOP_WORKSPACE_INDEX: join(configDir, 'agent-workspaces.json'),
        PROFER_CORE_DESKTOP_WORKSPACE_INDEX_WRITABLE: '1',
        PROFER_CORE_DESKTOP_AUTOMATION_TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      timeoutMs: this.options.healthTimeoutMs,
      cancelled: () => this.stopping && !this.shuttingDown,
      spawnImpl: this.spawnImpl,
    })
    const endpoint = await discovery.finally(() => {
      if (this.independentOwner === discovery) this.independentOwner = undefined
    })
    if (this.stopping) throw new Error('本机 Core 接入已取消')
    const baseUrl = `http://127.0.0.1:${endpoint.port}`
    const fetchImpl = this.options.fetchImpl ?? fetch
    const client = new CoreClient({ baseUrl, token: endpoint.token, recoverEvents: true,
      fetchImpl: (input, init) => fetchImpl(input, { ...init, redirect: 'error' }),
    })
    this.attaching = client
    try {
      const identity = await client.identity(5_000)
      if (identity.coreId !== endpoint.coreId) throw new Error('本机 Core 身份与连接文件不一致')
      if (identity.protocolVersion !== LOCAL_CORE_PROTOCOL_VERSION) throw new Error(`本机 Core 协议版本不兼容: ${String(identity.protocolVersion)}`)
      if (!isCoreVersionCompatible(identity.version)) throw new Error(`本机独立 Core 版本 ${identity.version ?? '(未知)'} 低于最低要求 ${CORE_MIN_COMPATIBLE_VERSION}，请先升级或停止旧 Core`)
      if (this.stopping) throw new Error('本机 Core 接入已取消')
      await client.connect()
      if (this.stopping) throw new Error('本机 Core 接入已取消')
      this.started = { baseUrl, client }
      this.options.onStatus?.('ready')
      return this.started
    } catch (error) {
      client.close()
      throw error
    } finally { this.attaching = null }
  }

  private windowsRuntimeDir(): string {
    const spec = resolveCoreLaunchSpec(this.options)
    if (spec.args.length || !isAbsolute(spec.command)) throw new Error('Windows 独立 Core 需要明确选择已构建的 Core 安装目录')
    return dirname(spec.command)
  }

  /** 用户完全退出桌面时显式停止本机 Core。重试、接入失败仍只断开独立连接。 */
  async quit(timeoutMs: number): Promise<void> {
    if (!this.options.independent) return this.stop()
    const deadline = Date.now() + timeoutMs
    this.shuttingDown = true
    const pending = this.independentOwner
    try {
      await this.stop()
      // 退出可能赶在冷启动发布入口之前。先等本次启动给出入口，再请求关机。
      if (pending) {
        const result = await awaitQuitCleanup(pending, Math.max(1, deadline - Date.now()))
        if (result.outcome !== 'completed') throw new Error(result.error ?? '等待本机 Core 启动以完成退出时超时')
      }
      await shutdownIndependentCore(this.options.configDir, {
        ...(process.platform === 'win32' ? { runtimeDir: this.windowsRuntimeDir() } : {}),
        fetchImpl: this.options.fetchImpl,
        timeoutMs: Math.max(1, deadline - Date.now()),
      })
    } finally {
      this.shuttingDown = false
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.options.onStatus?.('stopped')
    this.attaching?.close()
    const child = this.child
    this.child = null
    this.started?.client.close()
    this.pipeClient?.close()
    this.pipeClient = null
    this.started = null
    this.token = null
    if (!child || child.exitCode !== null || this.startupError) return
    await new Promise<void>(resolvePromise => {
      let settled = false
      const finish = (): void => { if (!settled) { settled = true; resolvePromise() } }
      child.once('exit', finish)
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
        killer.once('exit', finish)
        killer.once('error', finish)
      } else {
        try { child.kill('SIGTERM') } catch { finish() }
        setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; finish() }, 2_000).unref()
      }
    })
  }

  private async waitForHealth(client: CoreClient): Promise<void> {
    const deadline = Date.now() + (this.options.healthTimeoutMs ?? 15_000)
    let lastError: unknown
    while (Date.now() < deadline) {
      if (this.startupError) throw this.startupError
      if (this.child?.exitCode !== null) throw new Error('Profer Core 在健康检查前退出')
      try {
        const health = await client.health()
        if (health.status === 'ok') return
      } catch (error) { lastError = error }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    }
    throw new Error(`Profer Core 健康检查超时${lastError instanceof Error ? `: ${lastError.message}` : ''}`)
  }
}
