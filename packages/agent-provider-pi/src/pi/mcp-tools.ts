/**
 * Pi Runtime 用户 MCP 工具桥接层
 *
 * Claude runtime 继续使用 Claude Agent SDK 原生 mcpServers；Pi SDK 当前没有等价
 * mcpServers 参数，因此 Profer 在主进程连接用户配置的 MCP server，并把 MCP tools
 * 映射成 Pi customTools。
 *
 * 连接生命周期约定：
 * - 连接 key = `${workspaceSlug ?? '-'}::${serverName}::${configHash(config)}`，
 *   配置变化自然会生成新 key，但用户改的是 stdio server 自己的配置文件（例如 rcf 的
 *   TOML）时配置 hash 不变，必须靠 restartMcpServer 显式重建。
 * - 每次连接记录单调递增的 epoch；重启后代际递增，旧代际的探测结果与工具清单作废。
 * - dispose() 只用于 app quit；重启/断开/回收都不允许置位 disposed。
 */

import { isEffectiveAgentPresetMcpServerAllowed, isEffectiveAgentPresetToolDisabled, type EffectiveAgentPresetPolicy, type McpConnectionSnapshot, type McpServerRestartResult } from '@profer/shared'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { TSchema } from 'typebox'
import { Type } from 'typebox'

const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 30_000
const MCP_CONNECTION_HEALTH_CHECK_INTERVAL_MS = 120_000
/** 健康检查 ping 的短超时（不应阻塞正常调用路径） */
const MCP_CONNECTION_HEALTH_PING_TIMEOUT_MS = 5_000
const MCP_MAX_RETRIES = 2
/** 空闲连接回收阈值：默认 10 分钟 */
const DEFAULT_MCP_CONNECTION_TTL_MS = 10 * 60_000
/** 回收器扫描间隔 */
const MCP_CONNECTION_REAPER_INTERVAL_MS = 60_000

interface PiMcpServerConfig {
  clientScoped?: boolean
  type?: unknown
  command?: unknown
  args?: unknown
  env?: unknown
  url?: unknown
  headers?: unknown
  startup_timeout_sec?: unknown
  timeout?: unknown
}

export type PiMcpServers = Record<string, Record<string, unknown>>

type McpToolInfo = Awaited<ReturnType<Client['listTools']>>['tools'][number]

type McpCallToolResult = Awaited<ReturnType<Client['callTool']>>

/** 桥接层可选上下文：连接归属工作区，以及需要观测的外部配置文件 */
export interface PiMcpBridgeOptions {
  /** Current run preparation waiter only; never retained as a tool execution signal. */
  signal?: AbortSignal
  /** Core严格装配：不忽略无效transport、连接失败或工具名冲突。 */
  strict?: boolean
  /** Core可注入独立连接主管，禁止不同Core共享进程内连接缓存。 */
  manager?: PiMcpClientManager
  workspaceSlug?: string
  /** serverName -> 该 server 在进程内缓存的外部配置文件绝对路径 */
  externalStatePaths?: Record<string, string[]>
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
}

function configHash(config: unknown): string {
  return createHash('sha256').update(stableStringify(config)).digest('hex').slice(0, 16)
}

export function normalizeMcpToolNameSegment(segment: string): string {
  const normalized = segment.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  if (!normalized) return 'unnamed'
  return /^[A-Za-z_]/.test(normalized) ? normalized : `_${normalized}`
}

export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp__${normalizeMcpToolNameSegment(serverName)}__${normalizeMcpToolNameSegment(toolName)}`
}

function getHeaders(config: PiMcpServerConfig): Record<string, string> | undefined {
  if (!config.headers || typeof config.headers !== 'object') return undefined
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.headers as Record<string, unknown>)) {
    if (typeof value === 'string') headers[key] = value
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

function getTimeoutMs(config: PiMcpServerConfig): number {
  const timeoutSec = typeof config.startup_timeout_sec === 'number'
    ? config.startup_timeout_sec
    : typeof config.timeout === 'number'
      ? config.timeout
      : undefined
  if (!timeoutSec || !Number.isFinite(timeoutSec) || timeoutSec <= 0) return DEFAULT_MCP_STARTUP_TIMEOUT_MS
  return timeoutSec * 1000
}

function createTransport(name: string, config: PiMcpServerConfig): Transport | undefined {
  const type = config.type
  if (type === 'stdio') {
    if (typeof config.command !== 'string' || !config.command.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 command，已跳过`)
      return undefined
    }
    const env = typeof config.env === 'object' && config.env
      ? Object.fromEntries(Object.entries(config.env as Record<string, unknown>).filter(([, value]) => typeof value === 'string')) as Record<string, string>
      : undefined
    return new StdioClientTransport({
      command: config.command,
      args: Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === 'string') : undefined,
      env,
      stderr: config.clientScoped ? 'ignore' : 'inherit',
    })
  }

  // 审批只覆盖已展示的目标，不能携带请求头跟随跳转。
  if (config.clientScoped && (type === 'http' || type === 'sse') && typeof config.url === 'string') {
    const target = new URL(config.url)
    const headers = getHeaders(config)
    const options = { requestInit: { headers }, fetch: (url: string | URL, init?: RequestInit) => {
      if (new URL(url).origin !== target.origin) throw new Error('MCP 请求目标发生变化')
      const merged = new Headers(init?.headers)
      for (const [name, value] of Object.entries(headers ?? {})) merged.set(name, value)
      return fetch(url, { ...init, headers: merged, redirect: 'error' })
    } }
    return type === 'http' ? new StreamableHTTPClientTransport(target, options) : new SSEClientTransport(target, options)
  }

  if (type === 'http') {
    if (typeof config.url !== 'string' || !config.url.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 url，已跳过`)
      return undefined
    }
    const headers = getHeaders(config)
    return new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: headers ? { headers } : undefined,
    })
  }

  if (type === 'sse') {
    if (typeof config.url !== 'string' || !config.url.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 url，已跳过`)
      return undefined
    }
    const headers = getHeaders(config)
    return new SSEClientTransport(new URL(config.url), {
      requestInit: headers ? { headers } : undefined,
      eventSourceInit: headers
        ? ({
          fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string> | undefined),
              ...headers,
            },
          }),
        } as any)
        : undefined,
    })
  }

  console.warn(`[Pi MCP] MCP 服务器 ${name} 使用暂不支持的类型 ${String(type)}，已跳过`)
  return undefined
}

function isObjectSchema(schema: unknown): schema is Record<string, unknown> {
  return !!schema && typeof schema === 'object' && !Array.isArray(schema)
}

function toTypeBoxSchema(schema: unknown): TSchema {
  if (!isObjectSchema(schema)) return Type.Object({})
  if (schema.type !== 'object') return Type.Object({})
  return Type.Unsafe(schema)
}

function stringifyForTool(content: unknown): string {
  if (typeof content === 'string') return content
  try {
    return JSON.stringify(content, null, 2)
  } catch {
    return String(content)
  }
}

function convertMcpResult(result: McpCallToolResult): AgentToolResult<unknown> {
  const content: Array<TextContent | ImageContent> = []

  if ('content' in result && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
      } else {
        content.push({ type: 'text', text: stringifyForTool(block) })
      }
    }
  } else if ('toolResult' in result) {
    content.push({ type: 'text', text: stringifyForTool(result.toolResult) })
  }

  if ('structuredContent' in result && result.structuredContent !== undefined) {
    content.push({ type: 'text', text: `structuredContent:\n${stringifyForTool(result.structuredContent)}` })
  }

  if (content.length === 0) {
    content.push({ type: 'text', text: stringifyForTool(result) })
  }

  if ('isError' in result && result.isError) {
    content.unshift({ type: 'text', text: 'MCP tool returned isError=true.' })
  }

  return {
    content,
    details: result,
  } as AgentToolResult<unknown>
}

// ---------------------------------------------------------------------------
// 连接依赖工厂（可注入，供测试替换真实子进程）
// ---------------------------------------------------------------------------

interface McpConnectionDeps {
  client: Client
  transport: Transport
}

type McpConnectionFactory = (serverName: string, config: PiMcpServerConfig, signal?: AbortSignal) => Promise<McpConnectionDeps>

async function defaultConnectionFactory(serverName: string, config: PiMcpServerConfig, signal?: AbortSignal): Promise<McpConnectionDeps> {
  const transport = createTransport(serverName, config)
  if (!transport) throw new Error(`无法创建 MCP transport: ${serverName}`)

  const client = new Client({ name: 'profer-pi-agent-mcp-bridge', version: '0.1.0' }, { capabilities: {} })
  // Own one close path for abort, SDK initialization failure and normal
  // connection retirement. SDK connect only forwards signal to initialize;
  // start and the following initialized notification need transport closure.
  const close = transport.close.bind(transport)
  let closing: Promise<void> | undefined
  const closeOnce = () => closing ??= Promise.resolve().then(close)
  transport.close = closeOnce

  // SDK connect uses `void this.close()` on initialization failure. Observe
  // that derived promise too, not just closeOnce, while returning the original
  // rejecting promise unchanged to callers that explicitly await client.close.
  const closeClient = client.close.bind(client)
  let clientClosing: Promise<void> | undefined
  client.close = () => {
    const result = clientClosing ??= closeClient()
    void result.catch(() => undefined)
    return result
  }

  let rejectStart: ((error: Error) => void) | undefined
  const onAbort = () => {
    // Closing HTTP aborts the initialized POST itself. Closing SSE also stops
    // the EventSource, but its start promise need not settle: reject its
    // wrapper after closure while continuing to observe the original promise.
    void closeOnce().catch(() => undefined).then(() => rejectStart?.(new Error('MCP连接启动已取消')))
  }
  const start = transport.start.bind(transport)
  transport.start = async () => {
    signal?.throwIfAborted()
    if (!signal) return start()
    try {
      await new Promise<void>((resolve, reject) => {
        rejectStart = reject
        void start().then(resolve, reject)
        if (signal.aborted) onAbort()
      })
    } finally { rejectStart = undefined }
    signal.throwIfAborted()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    // Await/drain the actual SDK connect, including notifications/initialized;
    // never return from an outer race while initialization can still publish.
    await client.connect(transport, { timeout: getTimeoutMs(config), signal })
    signal?.throwIfAborted()
    return { client, transport }
  } catch (error) {
    try { await closeOnce() } catch {
      // Keep the original connect error; never log a transport error body.
      console.warn('[Pi MCP] 初始化失败后的 transport 关闭失败（详情已隐藏）')
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

let connectionFactory: McpConnectionFactory = defaultConnectionFactory

/** 仅测试使用：替换 transport/client 创建；传 undefined 恢复默认实现。 */
export function __setMcpConnectionFactoryForTest(factory?: McpConnectionFactory): void {
  connectionFactory = factory ?? defaultConnectionFactory
}

/** 模块级单调代际计数器：新连接的 epoch 一定大于旧连接 */
let connectionEpochCounter = 0

function nextEpoch(): number {
  connectionEpochCounter += 1
  return connectionEpochCounter
}

function connectionKey(serverName: string, config: PiMcpServerConfig, workspaceSlug?: string): string {
  return `${workspaceSlug ?? '-'}::${serverName}::${configHash(config)}`
}

function transportPid(transport: Transport): number | null {
  const pid = (transport as { pid?: number | null }).pid
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * 清理 stdio 子进程树。
 * SDK 的 transport.close() 只结束直接子进程，npx/uvx 拉起的孙进程会残留。
 * win32 用 taskkill /T /F，POSIX 对残留 pid 直接 SIGKILL；全部 best-effort。
 */
function terminateProcessTree(pid: number | null, serverName: string): void {
  if (!pid) return

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {
        // 进程已退出或 taskkill 不可用，忽略
      })
      killer.unref()
      console.warn(`[Pi MCP] 已请求结束 MCP 子进程树: ${serverName} pid=${pid}`)
    } catch {
      // 忽略
    }
    return
  }

  try {
    process.kill(pid, 0)
  } catch {
    return // 进程已退出，无需清理
  }

  try {
    process.kill(pid, 'SIGKILL')
    console.warn(`[Pi MCP] 已强制结束残留 MCP 子进程: ${serverName} pid=${pid}`)
  } catch (error) {
    console.warn(`[Pi MCP] 结束残留 MCP 子进程失败（忽略）: ${serverName} pid=${pid}`, error)
  }
}

// ---------------------------------------------------------------------------
// 连接记录
// ---------------------------------------------------------------------------

interface McpConnection {
  key: string
  serverName: string
  workspaceSlug?: string
  epoch: number
  client: Client
  transport: Transport
  /** listTools 结果缓存；连接关闭时丢弃 */
  tools?: McpToolInfo[]
  connectedAt: number
  lastUsedAt: number
  /** 该 server 关联的外部配置文件，用于判断连接是否已过期 */
  externalStatePaths?: string[]
  healthTimer?: ReturnType<typeof setInterval>
}

interface McpConnectionSlot {
  key: string
  serverName: string
  workspaceSlug?: string
  promise: Promise<McpConnection>
  /** 连接建立完成后才有值；pending / rejected 的 slot 没有 */
  connection?: McpConnection
  failed?: boolean
  controller: AbortController
  waiters: number
}

/** 关闭单个连接：先清缓存与定时器，再关 transport，最后兜底清理孙进程。 */
async function closeMcpConnection(conn: McpConnection, reason: string): Promise<void> {
  if (conn.healthTimer) {
    clearInterval(conn.healthTimer)
    conn.healthTimer = undefined
  }
  conn.tools = undefined

  const pid = transportPid(conn.transport)
  try {
    await conn.transport.close()
  } catch (error) {
    console.warn(`[Pi MCP] 关闭 MCP 连接出错（忽略）: ${conn.serverName} pid=${pid ?? '-'} (${reason})（详情已隐藏）`)
  }

  // 只对真实 stdio transport 做进程树清理；测试替身不会触发 kill
  if (conn.transport instanceof StdioClientTransport) {
    terminateProcessTree(pid, conn.serverName)
  }
}

/** externalStatePaths 中任一文件 mtime 晚于连接建立时间即视为过期（读失败忽略）。 */
function isExternalStateStale(paths: string[] | undefined, connectedAt: number): boolean {
  if (!paths || paths.length === 0) return false
  for (const filePath of paths) {
    try {
      if (statSync(filePath).mtimeMs > connectedAt) return true
    } catch {
      // 文件不存在或不可读：忽略，不当作过期
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// 连接管理器
// ---------------------------------------------------------------------------

export class PiMcpClientManager {
  private readonly connections = new Map<string, McpConnectionSlot>()
  /** 只在 app quit 时置位；重启/断开/回收都不允许污染它 */
  private disposed = false

  private readonly activeRuns = new Map<string, number>()
  private readonly pendingClosures = new Set<string>()
  private readonly pendingServerClosures = new Map<string, Set<string>>()
  private readonly pendingReconciles = new Map<string, Set<string>>()

  /** Freeze a Core workspace's transports until all its active runs finish.
   * Configuration snapshots are owned by runtime; this lease prevents owner
   * save/restart from silently swapping a transport during that snapshot.
   */
  beginRun(workspaceSlug: string): () => Promise<void> {
    if (this.disposed) throw new Error('PiMcpClientManager 已关闭')
    this.activeRuns.set(workspaceSlug, (this.activeRuns.get(workspaceSlug) ?? 0) + 1)
    let released = false
    return async () => {
      if (released) return
      released = true
      const remaining = (this.activeRuns.get(workspaceSlug) ?? 1) - 1
      if (remaining > 0) { this.activeRuns.set(workspaceSlug, remaining); return }
      this.activeRuns.delete(workspaceSlug)
      const servers = this.pendingServerClosures.get(workspaceSlug)
      const allowed = this.pendingReconciles.get(workspaceSlug)
      this.pendingServerClosures.delete(workspaceSlug)
      this.pendingReconciles.delete(workspaceSlug)
      const keys = [...this.connections.entries()].filter(([key, slot]) => slot.workspaceSlug === workspaceSlug && (this.pendingClosures.has(key) || servers?.has(slot.serverName) || (allowed && !allowed.has(slot.serverName)))).map(([key]) => key)
      await Promise.all(keys.map(key => { this.pendingClosures.delete(key); return this.closeSlot(key, 'deferred owner configuration/restart') }))
    }
  }

  hasActiveRuns(workspaceSlug?: string): boolean {
    return workspaceSlug === undefined ? this.activeRuns.size > 0 : this.activeRuns.has(workspaceSlug)
  }

  private async retireSlot(key: string, reason: string): Promise<void> {
    const scope = this.connections.get(key)?.workspaceSlug
    if (scope && this.activeRuns.has(scope)) { this.pendingClosures.add(key); return }
    await this.closeSlot(key, reason)
  }

  /**
   * 关闭所有活跃的 MCP 连接，释放 stdio 子进程和网络资源。
   * 只应在 app quit 时调用；之后不再接受新连接。
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.activeRuns.clear()
    this.pendingClosures.clear()
    this.pendingServerClosures.clear()
    this.pendingReconciles.clear()
    stopMcpConnectionReaper()
    const keys = [...this.connections.keys()]
    await Promise.allSettled(keys.map((key) => this.closeSlot(key, 'app quit')))
  }

  /** 关闭指定 serverName 下的 key；给出工作区时仅关闭该工作区。 */
  async closeServer(serverName: string, reason: string, workspaceSlug?: string): Promise<number> {
    // A run may be admitted before it performs discovery. Remember server
    // intent, not only current keys, so its later frozen connection retires too.
    for (const scope of this.activeRuns.keys()) if (workspaceSlug === undefined || scope === workspaceSlug) {
      const servers = this.pendingServerClosures.get(scope) ?? new Set<string>()
      servers.add(serverName); this.pendingServerClosures.set(scope, servers)
    }
    const keys = [...this.connections.entries()]
      .filter(([, slot]) => slot.serverName === serverName
        && (workspaceSlug === undefined || slot.workspaceSlug === workspaceSlug))
      .map(([key]) => key)
    await Promise.all(keys.map((key) => this.retireSlot(key, reason)))
    return keys.length
  }

  /** 只展示当前工作区、当前连接配置的已探测名称；不触发建连。 */
  cachedToolNames(name: string, config: PiMcpServerConfig, workspaceSlug: string): string[] | undefined {
    const slot = this.connections.get(connectionKey(name, config, workspaceSlug))
    return slot?.connection?.tools?.map(tool => tool.name)
  }

  /** 配置变更时淘汰旧连接；并发运行仍持有的连接等最后一轮释放。 */
  async reconcileConfigs(servers: PiMcpServers, workspaceSlug: string): Promise<void> {
    const active = new Set(Object.entries(servers).map(([name, config]) => connectionKey(name, config, workspaceSlug)))
    const stale = [...this.connections].filter(([key, slot]) => slot.workspaceSlug === workspaceSlug && !active.has(key))
    await Promise.all(stale.map(([key]) => this.retireSlot(key, '工作区 MCP 配置已改变')))
  }

  /** 关闭 serverName 不在 activeServerNames 里的连接（禁用/删除即断开）。 */
  async reconcile(activeServerNames: readonly string[], workspaceSlug?: string): Promise<void> {
    const active = new Set(activeServerNames)
    for (const scope of this.activeRuns.keys()) if (workspaceSlug === undefined || scope === workspaceSlug) this.pendingReconciles.set(scope, active)
    const stale = [...this.connections.entries()]
      .filter(([, slot]) => (workspaceSlug === undefined || slot.workspaceSlug === workspaceSlug) && !active.has(slot.serverName))
      .map(([key]) => key)
    await Promise.all(stale.map((key) => this.retireSlot(key, 'server 已禁用或删除')))
  }

  /** 关闭 lastUsedAt 超过 ttl 的空闲连接。 */
  async reapIdle(ttlMs: number): Promise<void> {
    const deadline = Date.now() - ttlMs
    const idle = [...this.connections.entries()]
      .filter(([, slot]) => !!slot.connection && slot.connection.lastUsedAt < deadline)
      .map(([key]) => key)
    if (idle.length === 0) return
    console.log(`[Pi MCP] 回收 ${idle.length} 个空闲超过 ${Math.round(ttlMs / 1000)}s 的 MCP 连接`)
    await Promise.all(idle.map((key) => this.retireSlot(key, '空闲回收')))
  }

  /** 每轮工具装配前关闭外部配置已变更的连接，不在并发调用热路径重建。 */
  async closeStaleExternalState(externalStatePaths?: Record<string, string[]>, workspaceSlug?: string): Promise<string[]> {
    const targets: Array<{ key: string; serverName: string }> = []
    for (const [key, slot] of this.connections.entries()) {
      const conn = slot.connection
      if (!conn || slot.workspaceSlug !== workspaceSlug) continue
      const paths = externalStatePaths?.[conn.serverName] ?? conn.externalStatePaths
      if (isExternalStateStale(paths, conn.connectedAt)) targets.push({ key, serverName: conn.serverName })
    }
    if (targets.length === 0) return []
    const serverNames = [...new Set(targets.map(target => target.serverName))]
    console.log(`[Pi MCP] 外部配置已变更，重建连接: ${serverNames.join('、')}`)
    await Promise.all(targets.map(target => this.retireSlot(target.key, '外部配置已变更')))
    return serverNames
  }

  /** 只输出已建立完成的连接；pending 与 rejected 一律跳过。 */
  snapshots(): McpConnectionSnapshot[] {
    const snapshots: McpConnectionSnapshot[] = []
    for (const slot of this.connections.values()) {
      const conn = slot.connection
      if (!conn) continue
      snapshots.push({
        serverName: conn.serverName,
        ...(conn.workspaceSlug ? { workspaceSlug: conn.workspaceSlug } : {}),
        connectedAt: conn.connectedAt,
        lastUsedAt: conn.lastUsedAt,
        epoch: conn.epoch,
        toolCount: conn.tools?.length ?? 0,
        pid: transportPid(conn.transport),
        externalStateStale: isExternalStateStale(conn.externalStatePaths, conn.connectedAt),
      })
    }
    return snapshots
  }

  async listTools(serverName: string, config: PiMcpServerConfig, options?: PiMcpBridgeOptions): Promise<McpToolInfo[]> {
    if (this.disposed) throw new Error('PiMcpClientManager 已关闭')
    const connection = await this.getConnection(serverName, config, options)
    options?.signal?.throwIfAborted()
    connection.lastUsedAt = Date.now()
    if (connection.tools) return connection.tools
    const result = await connection.client.listTools(undefined, { timeout: DEFAULT_MCP_REQUEST_TIMEOUT_MS, signal: options?.signal })
    options?.signal?.throwIfAborted()
    connection.tools = result.tools
    return result.tools
  }

  async callTool(
    serverName: string,
    config: PiMcpServerConfig,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: PiMcpBridgeOptions,
  ): Promise<McpCallToolResult> {
    if (this.disposed) throw new Error('PiMcpClientManager 已关闭')
    if (signal?.aborted) throw new Error('MCP调用已取消')
    let lastError: unknown
    for (let attempt = 0; attempt <= MCP_MAX_RETRIES; attempt++) {
      try {
        if (config.clientScoped && !this.connections.get(connectionKey(serverName, config, options?.workspaceSlug))?.connection) {
          throw new Error('本轮客户端连接已释放')
        }
        const connection = await this.getConnection(serverName, config, { ...options, signal })
        signal?.throwIfAborted()
        connection.lastUsedAt = Date.now()
        const result = await connection.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal, timeout: DEFAULT_MCP_REQUEST_TIMEOUT_MS, resetTimeoutOnProgress: true },
        )
        return result
      } catch (error) {
        lastError = error
        // 连接断开类错误：清除缓存、下次自动重连
        if (!options?.strict && !signal?.aborted && isMcpConnectionError(error) && attempt < MCP_MAX_RETRIES) {
          console.warn(`[Pi MCP] MCP 调用失败，尝试重连 (${attempt + 1}/${MCP_MAX_RETRIES}): ${serverName}/${toolName}`)
          await this.closeSlot(connectionKey(serverName, config, options?.workspaceSlug), '调用失败重连')
        } else {
          break
        }
      }
    }
    if (options?.strict) {
      // A failed remote call may have executed. Never expose a server-provided
      // error body (it can echo credentials), and never automatically replay it.
      if (!signal?.aborted) await this.closeSlot(connectionKey(serverName, config, options.workspaceSlug), '严格调用失败').catch(() => undefined)
      throw new Error(signal?.aborted ? 'MCP调用已取消' : 'MCP调用失败；结果未知，不会自动重放')
    }
    throw lastError
  }

  private async getConnection(serverName: string, config: PiMcpServerConfig, options?: PiMcpBridgeOptions): Promise<McpConnection> {
    if (this.disposed) throw new Error('PiMcpClientManager 已关闭')
    const signal = options?.signal
    signal?.throwIfAborted()
    const key = connectionKey(serverName, config, options?.workspaceSlug)
    let slot = this.connections.get(key)
    if (!slot || slot.failed) {
      const created = { key, serverName, workspaceSlug: options?.workspaceSlug, controller: new AbortController(), waiters: 0 } as McpConnectionSlot
      created.promise = this.createConnection(serverName, config, key, options, created.controller.signal)
        .then(async conn => {
          // A cancelled final waiter can be replaced by a new run immediately.
          // Never publish the old transport or let its close delete the new one.
          if (created.controller.signal.aborted || this.connections.get(key) !== created) {
            await closeMcpConnection(conn, 'cancelled initialization')
            throw new Error('MCP连接等待已取消')
          }
          created.connection = conn
          return conn
        })
        .catch(error => {
          created.failed = true
          if (this.connections.get(key) === created) this.connections.delete(key)
          throw error
        })
      this.connections.set(key, created)
      slot = created
    }
    const current = slot
    current.waiters++
    let onAbort: (() => void) | undefined
    try {
      // Only the waiter races. The underlying SDK initialization is explicitly
      // aborted and drained below if no other run still needs that connection.
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('MCP连接等待已取消'))
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) onAbort()
      })
      return await Promise.race([current.promise, cancelled])
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      current.waiters--
      if (signal?.aborted && current.waiters === 0 && !current.connection) {
        if (this.connections.get(key) === current) this.connections.delete(key)
        current.controller.abort()
        await current.promise.catch(() => undefined)
      }
    }
  }

  private async createConnection(serverName: string, config: PiMcpServerConfig, key: string, options: PiMcpBridgeOptions | undefined, signal: AbortSignal): Promise<McpConnection> {
    const { client, transport } = await connectionFactory(serverName, config, signal)
    const now = Date.now()
    const conn: McpConnection = {
      key,
      serverName,
      workspaceSlug: options?.workspaceSlug,
      epoch: nextEpoch(),
      client,
      transport,
      connectedAt: now,
      lastUsedAt: now,
      externalStatePaths: options?.externalStatePaths?.[serverName],
    }

    const previousOnError = transport.onerror
    transport.onerror = (error) => {
      previousOnError?.(error)
      // Transport errors may echo request headers, URLs or remote response bodies.
      console.warn(`[Pi MCP] MCP 服务器 ${serverName} transport error（详情已隐藏）`)
    }
    const previousOnClose = transport.onclose
    transport.onclose = () => {
      previousOnClose?.()
      if (conn.healthTimer) clearInterval(conn.healthTimer)
      const slot = this.connections.get(key)
      // 只有当前连接仍是 map 里那条时才移除，避免误删重建后的新连接
      if (slot?.connection === conn) { this.connections.delete(key); this.pendingClosures.delete(key) }
    }

    // 健康检查：定期 ping，失败即移除连接
    conn.healthTimer = setInterval(() => {
      void this.healthCheck(conn)
    }, MCP_CONNECTION_HEALTH_CHECK_INTERVAL_MS)
    conn.healthTimer.unref?.()

    return conn
  }

  /**
   * 只触发一次带短超时的异步 ping，失败就把连接从 Map 移除并关闭。
   * 它不判断存活，也不判断配置新鲜度——配置变化必须由 restart/reconcile 显式驱动。
   */
  private async healthCheck(conn: McpConnection): Promise<void> {
    try {
      await conn.client.ping({ timeout: MCP_CONNECTION_HEALTH_PING_TIMEOUT_MS })
    } catch (error) {
      console.warn(`[Pi MCP] 健康检查 ping 失败，移除连接: ${conn.serverName} pid=${transportPid(conn.transport) ?? '-'}（详情已隐藏）`)
      await this.closeSlot(conn.key, 'ping 失败')
    }
  }

  /** 关闭并移除单个 key；pending 连接会等它建立后再关，避免子进程泄漏。 */
  private async closeSlot(key: string, reason: string): Promise<void> {
    const slot = this.connections.get(key)
    if (!slot) return
    this.connections.delete(key)
    this.pendingClosures.delete(key)

    let conn = slot.connection
    if (!conn) {
      slot.controller.abort()
      try {
        conn = await slot.promise
      } catch {
        return // 连接本身失败，没有资源需要关闭
      }
    }
    await closeMcpConnection(conn, reason)
  }

  /** 仅测试使用：恢复 disposed 标志，让同一进程内可继续建连。 */
  resetDisposedForTest(): void {
    this.disposed = false
  }
}

/** 判断错误是否为 MCP 连接级错误（需重连），而非业务错误 */
function isMcpConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return /connection|disconnect|transport|econnrefused|econnreset|epipe|not connected|closed/.test(message)
}

const manager = new PiMcpClientManager()
const mcpPolicyIdentities = new WeakMap<ToolDefinition, string>()

export function getMcpPolicyToolName(tool: ToolDefinition): string {
  return mcpPolicyIdentities.get(tool) ?? tool.name
}

interface McpToolBinding {
  serverName: string
  originalToolName: string
  tool: McpToolInfo
  manager: PiMcpClientManager
  managerConfig: PiMcpServerConfig
  managerOptions?: PiMcpBridgeOptions
}

function createPiMcpToolDefinition(binding: McpToolBinding): ToolDefinition {
  const toolName = mcpToolName(binding.serverName, binding.originalToolName)
  const description = binding.tool.description || `Call MCP tool ${binding.originalToolName} from server ${binding.serverName}`

  return {
    name: toolName,
    label: toolName,
    description,
    promptSnippet: `${toolName}: ${description}`,
    parameters: toTypeBoxSchema(binding.tool.inputSchema),
    async execute(_toolCallId, params, signal) {
      const args = isObjectSchema(params) ? params as Record<string, unknown> : {}
      const result = await binding.manager.callTool(
        binding.serverName,
        binding.managerConfig,
        binding.originalToolName,
        args,
        signal,
        binding.managerOptions,
      )
      return convertMcpResult(result)
    },
  } as ToolDefinition
}

/**
 * 将 Profer 已构建的 MCP server 配置转换为 Pi customTools。
 *
 * 注意：本函数仅供 Pi runtime 使用；Claude runtime 仍直接把 mcpServers 交给
 * Claude Agent SDK，不经过这里。
 */
export interface DiscoveredMcpTool {
  serverName: string
  config: PiMcpServerConfig
  tool: McpToolInfo
}

/** 保留原始服务器/工具身份，策略判断不能使用 Pi 转换后的调用别名。 */
export async function discoverExternalMcpTools(mcpServers: PiMcpServers, options?: PiMcpBridgeOptions): Promise<DiscoveredMcpTool[]> {
  options?.signal?.throwIfAborted()
  const discovered: DiscoveredMcpTool[] = []

  // 并行连接所有 MCP 服务器，避免串行等待导致启动慢
  const entries = Object.entries(mcpServers).filter(([, rawConfig]) => {
    const type = (rawConfig as PiMcpServerConfig).type
    return type === 'stdio' || type === 'http' || type === 'sse'
  })

  if (options?.strict && entries.length !== Object.keys(mcpServers).length) throw new Error('MCP配置包含不支持的transport类型')
  const results = await Promise.allSettled(
    entries.map(async ([serverName, rawConfig]) => {
      const config = rawConfig as PiMcpServerConfig
      const mcpTools = await (options?.manager ?? manager).listTools(serverName, config, options)
      return { serverName, config, mcpTools }
    }),
  )

  // Cancellation is waiter-local, not a server failure. Never close another
  // run's shared healthy connection or return a late successful inventory.
  options?.signal?.throwIfAborted()
  const failures = results.flatMap((result, index) => result.status === 'rejected' ? [entries[index]![0]] : [])
  if (options?.strict && failures.length) {
    await Promise.all(failures.map(name => (options.manager ?? manager).closeServer(name, '严格装配失败', options.workspaceSlug)))
    throw new Error(`MCP服务器连接或列出工具失败：${failures.join(', ')}`)
  }
  for (const result of results) {
    if (result.status === 'rejected') {
      if (options?.strict) throw new Error('MCP服务器连接或列出工具失败', { cause: result.reason })
      console.warn('[Pi MCP] 连接或列出 MCP 服务器工具失败，已跳过:', result.reason)
      continue
    }
    const { serverName, config, mcpTools } = result.value
    for (const tool of mcpTools) discovered.push({ serverName, config, tool })
  }
  return discovered
}

/** 在工具装配前淘汰外部配置已变更的连接，失败仅告警。 */
export async function refreshStaleMcpConnections(
  externalStatePaths?: Record<string, string[]>,
  clientManagerOrWorkspace: PiMcpClientManager | string = manager,
  workspaceSlug?: string,
): Promise<string[]> {
  try {
    const clientManager = typeof clientManagerOrWorkspace === 'string' ? manager : clientManagerOrWorkspace
    const scope = typeof clientManagerOrWorkspace === 'string' ? clientManagerOrWorkspace : workspaceSlug
    return await clientManager.closeStaleExternalState(externalStatePaths, scope)
  } catch (error) {
    console.warn('[Pi MCP] 重建外部配置已变更的连接失败（忽略）:', error)
    return []
  }
}

/** 目录与实际装配均检查原始名称及 Pi 规范化后的别名。 */
export function isMcpToolAllowed(policy: EffectiveAgentPresetPolicy, originalName: string, piToolName: string): boolean {
  return !isEffectiveAgentPresetToolDisabled(policy, originalName)
    && !policy.disabledTools?.includes(originalName) && !policy.disabledTools?.includes(piToolName)
}

export async function buildPiMcpTools(mcpServers: PiMcpServers, policy?: EffectiveAgentPresetPolicy, options?: PiMcpBridgeOptions): Promise<ToolDefinition[]> {
  await refreshStaleMcpConnections(options?.externalStatePaths, options?.manager ?? manager, options?.workspaceSlug)
  const tools: ToolDefinition[] = []
  const seenToolNames = new Set<string>()
  for (const { serverName, config, tool } of await discoverExternalMcpTools(Object.fromEntries(Object.entries(mcpServers).filter(([name]) => !policy || isEffectiveAgentPresetMcpServerAllowed(policy, name))), options)) {
    const originalName = `mcp__${serverName}__${tool.name}`
    const piToolName = mcpToolName(serverName, tool.name)
    if (policy && !isMcpToolAllowed(policy, originalName, piToolName)) continue
    if (seenToolNames.has(piToolName)) {
      if (options?.strict) throw new Error(`MCP工具名冲突：${piToolName}`)
      console.warn(`[Pi MCP] 工具名冲突 ${piToolName}，已跳过 ${serverName}/${tool.name}`)
      continue
    }
    seenToolNames.add(piToolName)
    const definition = createPiMcpToolDefinition({
      serverName,
      originalToolName: tool.name,
      tool,
      manager: options?.manager ?? manager,
      managerConfig: config,
      managerOptions: options,
    })
    mcpPolicyIdentities.set(definition, originalName)
    tools.push(definition)
  }

  if (tools.length > 0 && !Object.values(mcpServers).some(server => server.clientScoped)) {
    console.log(`[Pi MCP] 已桥接 ${tools.length} 个用户 MCP 工具到 Pi customTools`)
  }

  return tools
}

/** 给出工作区时仅重启该工作区的连接；缺省保持全局重启行为。 */
export interface McpRestartScope {
  workspaceSlug?: string
  /** 独立 Core 注入自己的连接管理器；桌面缺省沿用进程级 manager。 */
  manager?: PiMcpClientManager
}

/** 关闭匹配范围连接并递增代际；下次列出工具时重建。 */
export async function restartMcpServer(serverName: string, scope?: McpRestartScope): Promise<McpServerRestartResult> {
  // 代际递增：即使没有旧连接，新连接的 epoch 也必须大于重启前的任何探测结果
  nextEpoch()
  const targetManager = scope?.manager ?? manager
  const deferred = targetManager.hasActiveRuns(scope?.workspaceSlug)
  const closed = await targetManager.closeServer(serverName, '手动重启', scope?.workspaceSlug)
  const scopeNote = scope?.workspaceSlug ? `（仅工作区 ${scope.workspaceSlug}）` : ''
  const action = deferred ? '已请求重启（活跃运行结束后生效）' : '已重启'
  console.log(`[Pi MCP] 重启 MCP server ${serverName}：${action} ${closed} 个连接${scopeNote}`)
  return { ok: true, message: `${action} ${closed} 个连接${scopeNote}` }
}

/** 断开单个 MCP server 的所有连接；不清 disposed，下次调用会自动重连。 */
export async function disconnectMcpServer(serverName: string, workspaceSlug?: string): Promise<void> {
  const closed = await manager.closeServer(serverName, '手动断开', workspaceSlug)
  console.log(`[Pi MCP] 断开 MCP server ${serverName}：已关闭 ${closed} 个连接`)
}

/** 关闭 serverName 不在 activeServerNames 里的连接，用于禁用/删除 server 即断开。 */
export async function reconcileMcpServers(activeServerNames: readonly string[], workspaceSlug?: string): Promise<void> {
  await manager.reconcile(activeServerNames, workspaceSlug)
}

/** 当前运行时连接快照（不含凭据）；只包含已建立完成的连接。 */
export function listMcpConnectionSnapshots(): McpConnectionSnapshot[] {
  return manager.snapshots()
}

let reaperTimer: ReturnType<typeof setInterval> | undefined
let reaperTtlMs = DEFAULT_MCP_CONNECTION_TTL_MS

function stopMcpConnectionReaper(): void {
  if (!reaperTimer) return
  clearInterval(reaperTimer)
  reaperTimer = undefined
}

/**
 * 启动空闲连接回收器：每 60s 扫一次，关闭 lastUsedAt 超过 ttl 的连接。
 * 重复调用幂等（只更新 TTL，不叠加定时器）。
 */
export function startMcpConnectionReaper(ttlMs: number = DEFAULT_MCP_CONNECTION_TTL_MS): void {
  reaperTtlMs = ttlMs > 0 ? ttlMs : DEFAULT_MCP_CONNECTION_TTL_MS
  if (reaperTimer) return
  reaperTimer = setInterval(() => {
    void manager.reapIdle(reaperTtlMs)
  }, MCP_CONNECTION_REAPER_INTERVAL_MS)
  reaperTimer.unref?.()
}

/** 关闭所有 MCP 连接。应在 app quit 时调用以清理 stdio 子进程。 */
export async function disposePiMcpConnections(): Promise<void> {
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 测试辅助（生产代码不应调用）
// ---------------------------------------------------------------------------

/** 仅测试使用：立刻执行一次空闲回收，避免等待 60s 定时器。 */
export async function __reapIdleConnectionsForTest(ttlMs: number = reaperTtlMs): Promise<void> {
  await manager.reapIdle(ttlMs)
}

/** 仅测试使用：清空模块单例状态（连接、代际、回收器、工厂）。 */
export async function __resetMcpBridgeForTest(): Promise<void> {
  await manager.dispose()
  manager.resetDisposedForTest()
  connectionEpochCounter = 0
  reaperTtlMs = DEFAULT_MCP_CONNECTION_TTL_MS
  connectionFactory = defaultConnectionFactory
}
