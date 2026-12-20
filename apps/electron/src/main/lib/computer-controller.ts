/**
 * 系统级 computer use 控制器。
 *
 * 持有 Cua Driver 子进程（`cua-driver mcp --direct`），按需懒启动，所有会话共用一份运行时。
 * macOS 上 `--direct` 让 driver 以本进程子进程的身份运行，TCC 归属落到 Profer.app，
 * 复用用户已授予 Profer 的辅助功能与屏幕录制权限，不额外要求授权第三方 App。
 *
 * 工具面刻意收窄为 6 个：Cua 上游有 63 个工具（schema 约 63k tokens），全量注入会挤占
 * 上下文并干扰工具选择；组合动作由 `ComputerAct`（run_steps）一次批量完成。
 *
 * 本模块只被工具注入层调用，import 时零副作用。
 */
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, statSync } from 'node:fs'
import { app } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { compressToolImageForModel } from './agent-image-compression'
import { getSettings } from './settings-service'
import { normalizeComputerInput } from './computer-tool-params'
import { boundComputerToolText } from './computer-text-budget'

/** 暴露给模型的工具 → 上游 Cua 工具名；ComputerObserve 按 mode 分流。 */
const UPSTREAM_TOOL: Record<string, string> = {
  ComputerApps: 'list_apps',
  ComputerWindows: 'list_windows',
  ComputerObserve: 'get_window_state',
  ComputerLaunch: 'launch_app',
  ComputerAct: 'run_steps',
  ComputerPermissions: 'check_permissions',
}

/** 会改变界面状态的工具；其余工具只读，可并发。 */
const WRITE_TOOLS = new Set(['ComputerLaunch', 'ComputerAct'])

/** 观察类调用等截图与 AX 遍历，动作类等批量步骤与页内等待。 */
const OBSERVE_TIMEOUT_MS = 60_000
const ACT_TIMEOUT_MS = 180_000

export type ComputerContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface ComputerToolResult {
  /** 供 Claude SDK 的宽松结果类型直接接受。 */
  [key: string]: unknown
  content: ComputerContentBlock[]
  details?: unknown
  isError?: boolean
}

export class ComputerUnavailableError extends Error {}

/**
 * 驱动由用户自行安装，不随包分发。
 * 解析顺序：显式环境变量 → 各平台官方安装位置 → PATH。
 */
/** 全局总开关：桌面操作可控制整台电脑，缺省关闭，必须由用户显式开启。 */
function isComputerUseEnabled(): boolean {
  return getSettings().computerUseEnabled === true
}

function configuredDriverPath(): string | undefined {
  const configured = getSettings().computerDriverPath?.trim()
  if (!configured) return undefined
  if (configured.endsWith('.app')) return join(configured, 'Contents', 'MacOS', 'cua-driver')
  return configured
}

function isUsableDriver(path: string): boolean {
  try {
    const info = statSync(path)
    return info.isFile() && (process.platform === 'win32' || (info.mode & 0o111) !== 0)
  } catch {
    return false
  }
}
function resolveDriverPath(): { path?: string; source?: 'configured' | 'auto'; configuredInvalid?: boolean } {
  const configured = getSettings().computerDriverPath?.trim()
  if (configured) {
    const path = configuredDriverPath()
    if (path && isUsableDriver(path)) return { path, source: 'configured' }
    return { configuredInvalid: true }
  }
  const explicit = process.env.CUA_DRIVER_BIN
  if (explicit && isUsableDriver(explicit)) return { path: explicit, source: 'auto' }
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'cua-driver', 'cua-driver') : undefined,
    process.resourcesPath ? join(process.resourcesPath, 'cua-driver', 'cua-driver.exe') : undefined,
    process.platform === 'darwin' ? '/Applications/CuaDriver.app/Contents/MacOS/cua-driver' : undefined,
    process.platform === 'darwin' ? join(homedir(), 'Applications', 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver') : undefined,
    process.platform === 'darwin' ? join(homedir(), '.local', 'bin', 'cua-driver') : undefined,
    process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'CuaDriver', 'cua-driver.exe') : undefined,
    process.platform === 'win32' && process.env.PROGRAMFILES ? join(process.env.PROGRAMFILES, 'CuaDriver', 'cua-driver.exe') : undefined,
    process.platform === 'win32' && process.env.ProgramW6432 ? join(process.env.ProgramW6432, 'CuaDriver', 'cua-driver.exe') : undefined,
    process.platform === 'win32' && process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'CuaDriver', 'cua-driver.exe') : undefined,
  ].filter((value): value is string => typeof value === 'string')
  for (const candidate of candidates) {
    if (isUsableDriver(candidate)) return { path: candidate, source: 'auto' }
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver')
    if (isUsableDriver(candidate)) return { path: candidate, source: 'auto' }
  }
  return {}
}

function isImageBlock(block: unknown): block is { type: 'image'; data: string; mimeType: string } {
  if (!block || typeof block !== 'object') return false
  const value = block as Record<string, unknown>
  return value.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string'
}

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  if (!block || typeof block !== 'object') return false
  const value = block as Record<string, unknown>
  return value.type === 'text' && typeof value.text === 'string'
}

class ComputerController {
  private client?: Client
  private connecting?: Promise<Client>
  private lastConnectError?: string
  private disposed = false
  private lifecycle = 0
  private readonly activeCalls = new Set<AbortController>()
  /** 只用于写操作：同一时刻只允许一个动作批次，只读观察仍可并行。 */
  private writeQueue: Promise<unknown> = Promise.resolve()
  private quitHookInstalled = false

  /** 验证驱动文件或 .app bundle，并返回给界面持久化的路径。 */
  validateDriverSelection(selectedPath: string): string {
    if (process.platform !== 'darwin' && process.platform !== 'win32') throw new Error('当前平台暂不支持桌面操作')
    const path = selectedPath.trim()
    if (!path || path.length > 4096) throw new Error('驱动路径无效')
    let executable = path
    try {
      if (statSync(path).isDirectory()) executable = join(path, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver')
    } catch {
      throw new Error('所选位置不存在')
    }
    if (path.endsWith('.app')) executable = join(path, 'Contents', 'MacOS', 'cua-driver')
    if (!existsSync(executable)) throw new Error('所选位置中未找到 cua-driver')
    if (!isUsableDriver(executable)) throw new Error('所选文件不是可执行的 Cua Driver')
    return path.endsWith('.app') ? path : executable
  }

  /** 宿主是否具备运行条件（不启动进程，供计划与 UI 判断）。 */
  availability(): { available: boolean; reason?: string; path?: string; source?: 'configured' | 'auto' } {
    const driver = resolveDriverPath()
    if (!isComputerUseEnabled()) {
      return { available: false, reason: '桌面操作已在设置中关闭', path: driver.path, source: driver.source }
    }
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { available: false, reason: '当前平台暂不支持桌面操作' }
    }
    if (driver.configuredInvalid) {
      return { available: false, reason: '已配置的驱动路径无效，请更换位置或恢复自动查找' }
    }
    if (!driver.path) {
      return { available: false, reason: '未安装 Cua Driver；安装后返回本页刷新即可' }
    }
    return { available: true, path: driver.path, source: driver.source }
  }

  private async ensureClient(allowWhenDisabled = false): Promise<Client> {
    const lifecycle = this.lifecycle
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      throw new ComputerUnavailableError('当前平台暂不支持桌面操作')
    }
    if (this.disposed) throw new ComputerUnavailableError('桌面操作控制器已关闭')
    if (this.client) return this.client
    if (this.connecting) return this.connecting
    const driver = resolveDriverPath()
    if (driver.configuredInvalid) throw new ComputerUnavailableError('已配置的 Cua Driver 路径无效，请在电脑操控设置中更换位置或恢复自动查找')
    if (!driver.path) throw new ComputerUnavailableError('未找到 cua-driver')

    const args = ['mcp', '--direct']
    // macOS 上显式声明宿主 bundle id，权限诊断与审计都指向 Profer 自己。
    if (process.platform === 'darwin') args.push('--host-bundle-id', 'com.profer.app')

    this.connecting = (async () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      const driverPath = driver.path
      if (!driverPath) throw new ComputerUnavailableError('未找到 cua-driver')
      const transport = new StdioClientTransport({
        command: driverPath,
        args,
        env,
        stderr: 'inherit',
      })
      const client = new Client({ name: 'profer-computer', version: '1.0.0' }, { capabilities: {} })
      try {
        await client.connect(transport)
      } catch (error) {
        this.lastConnectError = error instanceof Error ? error.message : String(error)
        try { await client.close() } catch { /* 连接失败时关闭无意义 */ }
        throw new ComputerUnavailableError(`桌面操作运行时启动失败：${this.lastConnectError}`)
      }
      if (lifecycle !== this.lifecycle || this.disposed || (!allowWhenDisabled && !isComputerUseEnabled())) {
        try { await client.close() } catch { /* stop 与连接建立竞态时清理新连接 */ }
        throw new ComputerUnavailableError('桌面操作已停止')
      }
      this.client = client
      this.lastConnectError = undefined
      // 驱动随 stdin EOF 自行退出；退出前主动关闭，避免残留 --direct 运行时。
      if (!this.quitHookInstalled) {
        this.quitHookInstalled = true
        app.once('will-quit', () => { void this.dispose() })
      }
      return client
    })().finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  /** 供设置页/诊断读取的运行时状态。 */
  status(): { running: boolean; lastConnectError?: string } {
    return { running: this.client !== undefined, lastConnectError: this.lastConnectError }
  }

  /** 写操作互斥：前一批动作结束后才允许下一批，避免多会话抢同一套鼠标键盘。 */
  private withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 统一执行入口：工具名 → 上游调用 → 文本/图像块转换。
   *
   * 只读工具（列表 / 观察 / 权限自检）直接并发——实测驱动支持并发请求，
   * 两路全屏截图 556ms vs 串行 760ms。写操作（启动 / 动作批次）必须独占：
   * 两批 click 交错会让元素 token 失效、系统快捷键改变前台、模态对话框抢焦点。
   */
  async testConnection(signal?: AbortSignal): Promise<ComputerToolResult> {
    return this.invokeInternal('ComputerApps', {}, signal, true)
  }

  async invoke(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerToolResult> {
    return this.invokeInternal(tool, input, signal, false)
  }

  private async invokeInternal(tool: string, input: Record<string, unknown>, signal: AbortSignal | undefined, allowWhenDisabled: boolean): Promise<ComputerToolResult> {
    if (!allowWhenDisabled && !isComputerUseEnabled()) throw new ComputerUnavailableError('桌面操作已在设置中关闭')
    if (!UPSTREAM_TOOL[tool]) throw new Error(`未开放的桌面操作工具：${tool}`)
    signal?.throwIfAborted()
    const lifecycle = this.lifecycle
    if (!WRITE_TOOLS.has(tool)) return this.invokeNow(tool, input, signal, lifecycle, allowWhenDisabled)
    return this.withWriteLock(async () => {
      if (lifecycle !== this.lifecycle || (!allowWhenDisabled && !isComputerUseEnabled())) throw new ComputerUnavailableError('桌面操作已停止')
      signal?.throwIfAborted()
      return this.invokeNow(tool, input, signal, lifecycle, allowWhenDisabled)
    })
  }

  private async invokeNow(tool: string, input: Record<string, unknown>, signal: AbortSignal | undefined, lifecycle: number, allowWhenDisabled: boolean): Promise<ComputerToolResult> {
    if (lifecycle !== this.lifecycle || (!allowWhenDisabled && !isComputerUseEnabled())) throw new ComputerUnavailableError('桌面操作已停止')
    const mapped = UPSTREAM_TOOL[tool]
    if (!mapped) throw new Error(`未开放的桌面操作工具：${tool}`)
    // 全屏观察与窗口观察共用 ComputerObserve：mode=screen 时改走 get_desktop_state。
    const screenMode = tool === 'ComputerObserve' && input.mode === 'screen'
    const upstream: string = screenMode ? 'get_desktop_state' : mapped
    const args = screenMode ? {} : normalizeComputerInput(tool, input)
    const client = await this.ensureClient(allowWhenDisabled)
    if (lifecycle !== this.lifecycle || (!allowWhenDisabled && !isComputerUseEnabled())) throw new ComputerUnavailableError('桌面操作已停止')
    const callController = new AbortController()
    this.activeCalls.add(callController)
    const callSignal = signal ? AbortSignal.any([signal, callController.signal]) : callController.signal
    try {
      const timeout = tool === 'ComputerAct' || tool === 'ComputerLaunch' ? ACT_TIMEOUT_MS : OBSERVE_TIMEOUT_MS
      const result = await client.callTool(
        { name: upstream, arguments: args },
        undefined,
        { signal: callSignal, timeout },
      ) as { content?: unknown[]; structuredContent?: unknown; isError?: boolean }

    const content: ComputerContentBlock[] = []
    for (const block of result.content ?? []) {
      if (isTextBlock(block)) {
        content.push({ type: 'text', text: boundComputerToolText(block.text) })
        continue
      }
      if (isImageBlock(block)) {
        // 截图原始尺寸可达 800KB+ base64，统一走模型侧压缩，避免单次工具结果撑爆上下文。
        const image = compressToolImageForModel({ data: block.data, mimeType: block.mimeType })
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: boundComputerToolText(JSON.stringify(result.structuredContent ?? null)) })
    }
    return {
      content,
      details: result.structuredContent,
      ...(result.isError === true ? { isError: true } : {}),
    }
    } finally {
      this.activeCalls.delete(callController)
    }
  }

  /** 供设置页/诊断读取的运行时状态。 */
  /** 断开当前运行时：停掉驱动子进程，下次调用会重新懒启动。 */
  async stop(): Promise<void> {
    this.lifecycle += 1
    for (const call of this.activeCalls) call.abort()
    const client = this.client
    this.client = undefined
    this.lastConnectError = undefined
    if (!client) return
    try { await client.close() } catch { /* 关闭失败不阻塞；子进程会随 stdin EOF 退出 */ }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifecycle += 1
    for (const call of this.activeCalls) call.abort()
    const client = this.client
    this.client = undefined
    if (!client) return
    try { await client.close() } catch { /* 退出路径不因清理失败阻塞 */ }
  }
}

export const computerController = new ComputerController()
