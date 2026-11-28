/**
 * Profer Terminal Runtime — 承载全部本地 PTY 的 utilityProcess 入口。
 *
 * 设计要点：
 * - 只有这里 require('node-pty')：原生模块崩溃不会带走主进程，输出洪峰也只占用本进程。
 * - 输出按 16ms 批量上抛（终端输出天然是高频小包，逐包 IPC 会把主进程 IPC 打满）。
 * - 未投递输出的内存上限固定，避免 cat 大文件把运行时撑爆。
 * - 尺寸归一化在运行时做最终校验，主进程与渲染层给出的只是建议值。
 */

import { spawn, type IPty } from 'node-pty'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import type {
  TerminalCreateInput,
  TerminalExitEvent,
  TerminalInput,
  TerminalOutputEvent,
  TerminalResizeInput,
  TerminalState,
} from '@profer/shared'
import { resolveTerminalCwd } from '../main/lib/terminal-cwd'

type MessagePortLike = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
  start(): void
  close(): void
}

type ParentPortLike = {
  on(event: 'message', listener: (event: { data: unknown; ports?: MessagePortLike[] }) => void): void
  start?: () => void
}

type RuntimeRequest =
  | { type: 'terminal.create'; input: TerminalCreateInput }
  | { type: 'terminal.input'; input: TerminalInput }
  | { type: 'terminal.resize'; input: TerminalResizeInput }
  | { type: 'terminal.kill'; terminalId: string }
  | { type: 'terminal.shutdown' }

type ManagedTerminal = {
  pty: IPty
  state: TerminalState
  nextSequence: number
  pendingOutput: string
  flushTimer: ReturnType<typeof setTimeout> | undefined
  exited: boolean
}

const MAX_PENDING_OUTPUT_CHARS = 1_000_000
const OUTPUT_FLUSH_DELAY_MS = 16
const terminals = new Map<string, ManagedTerminal>()
const parentPort = (process as typeof process & { parentPort?: ParentPortLike }).parentPort
let runtimePort: MessagePortLike | undefined

if (!parentPort) {
  console.error('[TerminalRuntime] Electron parentPort is unavailable')
  process.exit(1)
}

parentPort.on('message', (event) => {
  const value = event?.data as Record<string, unknown> | undefined
  const port = event?.ports?.[0]
  if (value?.type === 'profer-terminal-runtime-port' && port) {
    runtimePort = port
    runtimePort.on('message', (messageEvent) => {
      handleRequest(messageEvent?.data as RuntimeRequest)
    })
    runtimePort.start()
    post({ type: 'terminal.ready', pid: process.pid })
  }
})
parentPort.start?.()

function post(message: unknown): void {
  runtimePort?.postMessage(message)
}

function handleRequest(request: RuntimeRequest): void {
  if (!request || typeof request !== 'object') return
  try {
    switch (request.type) {
      case 'terminal.create':
        createTerminal(request.input)
        break
      case 'terminal.input':
        writeInput(request.input)
        break
      case 'terminal.resize':
        resizeTerminal(request.input)
        break
      case 'terminal.kill':
        killTerminal(request.terminalId)
        break
      case 'terminal.shutdown':
        shutdown()
        break
      default:
        break
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const terminalId = readTerminalId(request)
    if (terminalId) post({ type: 'terminal.error', terminalId, message })
    else console.error('[TerminalRuntime]', message)
  }
}

function createTerminal(input: TerminalCreateInput): void {
  const terminalId = input?.terminalId
  if (typeof terminalId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(terminalId)) {
    throw new Error('终端 ID 无效')
  }
  const existing = terminals.get(terminalId)
  if (existing) {
    post({ type: 'terminal.created', state: existing.state })
    return
  }
  const cwd = resolveTerminalCwd(input.cwd)
  if (!existsSync(cwd) || !isDirectory(cwd)) throw new Error('终端工作目录不可用')
  const shell = resolveDefaultShell()
  const pty = spawn(shell.file, shell.args, {
    name: 'xterm-256color',
    cols: normalizeDimension(input.cols),
    rows: normalizeDimension(input.rows),
    cwd,
    env: buildTerminalEnv(),
    encoding: 'utf8',
  })
  const state: TerminalState = {
    terminalId,
    sessionId: input.sessionId,
    title: shell.title,
    cwd,
    pid: pty.pid,
  }
  const managed: ManagedTerminal = {
    pty,
    state,
    // 首包序号从 1 开始，0 表示「尚未产生输出」。
    nextSequence: 1,
    pendingOutput: '',
    flushTimer: undefined,
    exited: false,
  }
  terminals.set(terminalId, managed)
  pty.onData((data) => enqueueOutput(managed, data))
  pty.onExit(({ exitCode, signal }) => finishTerminal(managed, exitCode, signal))
  post({ type: 'terminal.created', state })
}

function writeInput(input: TerminalInput): void {
  if (typeof input?.data !== 'string' || input.data.length > 64 * 1024) throw new Error('终端输入无效或过长')
  const managed = terminals.get(input.terminalId)
  if (!managed) throw new Error('终端不存在')
  managed.pty.write(input.data)
}

function resizeTerminal(input: TerminalResizeInput): void {
  const managed = terminals.get(input?.terminalId)
  if (!managed) return
  managed.pty.resize(normalizeDimension(input.cols), normalizeDimension(input.rows))
}

function killTerminal(terminalId: string): void {
  const managed = terminals.get(terminalId)
  if (!managed) return
  // kill 会触发 onExit，统一在 finishTerminal 里清理与上报。
  managed.pty.kill()
}

function shutdown(): void {
  for (const managed of terminals.values()) {
    try {
      managed.pty.kill()
    } catch {
      // 退出路径上的 kill 失败不影响关闭流程。
    }
  }
  terminals.clear()
  post({ type: 'terminal.stopped' })
  setTimeout(() => process.exit(0), 0)
}

function enqueueOutput(managed: ManagedTerminal, data: string): void {
  if (managed.exited || !data) return
  managed.pendingOutput += data
  // 极端输出量下只保留末尾内容：宁可让用户看到最近的输出，也不让运行时被撑爆。
  if (managed.pendingOutput.length > MAX_PENDING_OUTPUT_CHARS) {
    managed.pendingOutput = managed.pendingOutput.slice(managed.pendingOutput.length - MAX_PENDING_OUTPUT_CHARS)
  }
  if (managed.flushTimer) return
  managed.flushTimer = setTimeout(() => flushOutput(managed), OUTPUT_FLUSH_DELAY_MS)
}

function flushOutput(managed: ManagedTerminal): void {
  managed.flushTimer = undefined
  const data = managed.pendingOutput
  managed.pendingOutput = ''
  if (!data) return
  const event: TerminalOutputEvent = {
    terminalId: managed.state.terminalId,
    sequence: managed.nextSequence,
    data,
  }
  managed.nextSequence += 1
  post({ type: 'terminal.output', event })
}

function finishTerminal(managed: ManagedTerminal, exitCode: number, signal?: number): void {
  if (managed.exited) return
  if (managed.flushTimer) {
    clearTimeout(managed.flushTimer)
    managed.flushTimer = undefined
  }
  // 进程退出前的最后一段输出必须投递，否则用户看不到失败原因。
  flushOutput(managed)
  managed.exited = true
  terminals.delete(managed.state.terminalId)
  const event: TerminalExitEvent = { terminalId: managed.state.terminalId, exitCode, ...(signal ? { signal } : {}) }
  post({ type: 'terminal.exit', event })
}

/** 默认 shell：POSIX 用用户的 $SHELL（登录 shell 自行重建 PATH），Windows 用系统 PowerShell。 */
function resolveDefaultShell(): { file: string; args: string[]; title: string } {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const powershell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    if (isExecutable(powershell)) return { file: powershell, args: ['-NoLogo'], title: 'PowerShell' }
    return { file: process.env.ComSpec || 'cmd.exe', args: [], title: 'Command Prompt' }
  }
  const fallback = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  const configured = process.env.SHELL
  const file = configured && isExecutable(configured) ? configured : fallback
  return { file, args: ['-l'], title: file.split('/').pop() || 'Terminal' }
}

function buildTerminalEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    // 子进程继承这两个变量会以「Node 模式」启动 Electron 相关命令，终端里容易误触发。
    if (key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') continue
    env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  return env
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function normalizeDimension(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(500, Math.floor(value))) : 1
}

function readTerminalId(request: RuntimeRequest): string | null {
  if (!request || typeof request !== 'object') return null
  if (request.type === 'terminal.create') return request.input?.terminalId ?? null
  if (request.type === 'terminal.input' || request.type === 'terminal.resize') return request.input?.terminalId ?? null
  if (request.type === 'terminal.kill') return request.terminalId ?? null
  return null
}