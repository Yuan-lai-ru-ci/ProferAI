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
import { existsSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { compressToolImageForModel } from './agent-image-compression'

/** 暴露给模型的工具 → 上游 Cua 工具名；ComputerObserve 按 mode 分流。 */
const UPSTREAM_TOOL: Record<string, string> = {
  ComputerApps: 'list_apps',
  ComputerWindows: 'list_windows',
  ComputerObserve: 'get_window_state',
  ComputerLaunch: 'launch_app',
  ComputerAct: 'run_steps',
  ComputerPermissions: 'check_permissions',
}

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

function resolveDriverPath(): string | undefined {
  const candidates = [
    // 打包后随 App 分发的二进制（extraResources/cua-driver/）。
    process.resourcesPath ? join(process.resourcesPath, 'cua-driver', 'cua-driver') : undefined,
    process.resourcesPath ? join(process.resourcesPath, 'cua-driver', 'cua-driver.exe') : undefined,
    // 开发机手动安装的独立 App。
    '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
  ].filter((value): value is string => typeof value === 'string')
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver')
    if (existsSync(candidate)) return candidate
  }
  return undefined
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

  /** 宿主是否具备运行条件（不启动进程，供计划与 UI 判断）。 */
  availability(): { available: boolean; reason?: string } {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { available: false, reason: '当前平台暂不支持桌面操作' }
    }
    if (!resolveDriverPath()) {
      return { available: false, reason: '未找到 cua-driver；开发机请安装 Cua Driver，打包版应随包分发' }
    }
    return { available: true }
  }

  private async ensureClient(): Promise<Client> {
    if (this.disposed) throw new ComputerUnavailableError('桌面操作控制器已关闭')
    if (this.client) return this.client
    if (this.connecting) return this.connecting
    const driver = resolveDriverPath()
    if (!driver) throw new ComputerUnavailableError('未找到 cua-driver')

    const args = ['mcp', '--direct']
    // macOS 上显式声明宿主 bundle id，权限诊断与审计都指向 Profer 自己。
    if (process.platform === 'darwin') args.push('--host-bundle-id', 'com.profer.app')

    this.connecting = (async () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      const transport = new StdioClientTransport({
        command: driver,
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
      this.client = client
      this.lastConnectError = undefined
      return client
    })().finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  /** 统一执行入口：工具名 → 上游调用 → 文本/图像块转换。 */
  async invoke(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerToolResult> {
    if (!UPSTREAM_TOOL[tool]) throw new Error(`未开放的桌面操作工具：${tool}`)
    // 全屏观察与窗口观察共用 ComputerObserve：mode=screen 时改走 get_desktop_state。
    const screenMode = tool === 'ComputerObserve' && input.mode === 'screen'
    const upstream = screenMode ? 'get_desktop_state' : UPSTREAM_TOOL[tool]
    const args = screenMode ? {} : input
    const client = await this.ensureClient()
    const timeout = tool === 'ComputerAct' || tool === 'ComputerLaunch' ? ACT_TIMEOUT_MS : OBSERVE_TIMEOUT_MS
    const result = await client.callTool(
      { name: upstream, arguments: args },
      undefined,
      { signal, timeout },
    ) as { content?: unknown[]; structuredContent?: unknown; isError?: boolean }

    const content: ComputerContentBlock[] = []
    for (const block of result.content ?? []) {
      if (isTextBlock(block)) {
        content.push({ type: 'text', text: block.text })
        continue
      }
      if (isImageBlock(block)) {
        // 截图原始尺寸可达 800KB+ base64，统一走模型侧压缩，避免单次工具结果撑爆上下文。
        const image = compressToolImageForModel({ data: block.data, mimeType: block.mimeType })
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: JSON.stringify(result.structuredContent ?? null) })
    }
    return {
      content,
      details: result.structuredContent,
      ...(result.isError === true ? { isError: true } : {}),
    }
  }

  /** 供设置页/诊断读取的运行时状态。 */
  status(): { running: boolean; lastConnectError?: string } {
    return { running: this.client !== undefined, lastConnectError: this.lastConnectError }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const client = this.client
    this.client = undefined
    if (!client) return
    try { await client.close() } catch { /* 退出路径不因清理失败阻塞 */ }
  }
}

export const computerController = new ComputerController()
