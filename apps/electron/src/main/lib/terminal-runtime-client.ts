/**
 * Terminal Runtime Client — 主进程侧 PTY 运行时句柄。
 *
 * 所有本地 PTY 由一个 utilityProcess 承载：与 Agent runtime 隔离，
 * 原生模块崩溃或输出洪峰都不会拖垮主进程，也不必为每个 Tab 起一个 Node 进程。
 * Renderer 只经由本 client 收到已批处理的输出与退出事件。
 */

import { join } from 'node:path'
import { MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron'
import type {
  TerminalCreateInput,
  TerminalExitEvent,
  TerminalInput,
  TerminalOutputEvent,
  TerminalResizeInput,
  TerminalState,
} from '@profer/shared'

type RuntimePort = Pick<MessagePortMain, 'close' | 'postMessage' | 'start'> & {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type PendingCreate = {
  promise: Promise<TerminalState>
  resolve: (state: TerminalState) => void
  reject: (reason: Error) => void
}

type RuntimeMessage =
  | { type: 'terminal.ready'; pid: number }
  | { type: 'terminal.created'; state: TerminalState }
  | { type: 'terminal.output'; event: TerminalOutputEvent }
  | { type: 'terminal.exit'; event: TerminalExitEvent }
  | { type: 'terminal.error'; terminalId: string; message: string }
  | { type: 'terminal.stopped' }

const STARTUP_TIMEOUT_MS = 10_000

export class TerminalRuntimeClient {
  private runtimeProcess: UtilityProcess | undefined
  private port: RuntimePort | undefined
  private starting: Promise<void> | undefined
  private stopping = false
  private readonly pendingCreates = new Map<string, PendingCreate>()
  private readonly outputListeners = new Set<(event: TerminalOutputEvent) => void>()
  private readonly exitListeners = new Set<(event: TerminalExitEvent) => void>()
  private readonly downListeners = new Set<(reason: string) => void>()

  onOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    this.outputListeners.add(listener)
    return () => this.outputListeners.delete(listener)
  }

  onExit(listener: (event: TerminalExitEvent) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /** 运行时整体不可用（启动失败/进程退出）：调用方据此把终端标记为断开。 */
  onDown(listener: (reason: string) => void): () => void {
    this.downListeners.add(listener)
    return () => this.downListeners.delete(listener)
  }

  async create(input: TerminalCreateInput): Promise<TerminalState> {
    await this.start()
    const pending = this.pendingCreates.get(input.terminalId)
    if (pending) return pending.promise

    let resolveCreate!: (state: TerminalState) => void
    let rejectCreate!: (reason: Error) => void
    const promise = new Promise<TerminalState>((resolve, reject) => {
      resolveCreate = resolve
      rejectCreate = reject
    })
    this.pendingCreates.set(input.terminalId, { promise, resolve: resolveCreate, reject: rejectCreate })
    this.port?.postMessage({ type: 'terminal.create', input })
    return promise
  }

  async input(input: TerminalInput): Promise<void> {
    await this.start()
    this.port?.postMessage({ type: 'terminal.input', input })
  }

  async resize(input: TerminalResizeInput): Promise<void> {
    await this.start()
    this.port?.postMessage({ type: 'terminal.resize', input })
  }

  kill(terminalId: string): void {
    this.pendingCreates.delete(terminalId)
    this.port?.postMessage({ type: 'terminal.kill', terminalId })
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.port) {
      this.port.postMessage({ type: 'terminal.shutdown' })
      this.port.close()
    }
    this.port = undefined
    const process_ = this.runtimeProcess
    this.runtimeProcess = undefined
    this.starting = undefined
    this.rejectPendingCreates(new Error('终端运行时已停止'))
    process_?.kill()
    this.stopping = false
  }

  private async start(): Promise<void> {
    if (this.port) return
    if (this.starting) return this.starting
    this.starting = new Promise<void>((resolve, reject) => {
      const entryPath = join(__dirname, 'terminal-runtime.cjs')
      const runtimeProcess = utilityProcess.fork(entryPath, [], {
        serviceName: 'Profer Terminal Runtime',
        env: process.env,
      })
      this.runtimeProcess = runtimeProcess
      const channel = new MessageChannelMain()
      const port = channel.port2 as unknown as RuntimePort
      const fail = (error: Error): void => {
        clearTimeout(timeout)
        this.handleRuntimeFailure(error)
        reject(error)
      }
      const timeout = setTimeout(() => {
        if (this.port !== port) return
        fail(new Error('终端运行时启动超时'))
      }, STARTUP_TIMEOUT_MS)
      const ready = (): void => {
        clearTimeout(timeout)
        resolve()
      }
      this.port = port
      port.on('message', ({ data }) => {
        const message = data as RuntimeMessage
        if (message?.type === 'terminal.ready') ready()
        this.handleMessage(message)
      })
      port.start()
      runtimeProcess.on('error', (type) => fail(new Error(`终端运行时错误：${type}`)))
      const processEvents = runtimeProcess as unknown as { on(event: 'exit', listener: (code: number) => void): void }
      processEvents.on('exit', (code) => {
        // 主进程主动 stop 时的退出是预期行为，不广播断开。
        if (this.stopping) return
        fail(new Error(`终端运行时已退出（${code}）`))
      })
      runtimeProcess.postMessage({ type: 'profer-terminal-runtime-port' }, [channel.port1])
    }).finally(() => { this.starting = undefined })
    return this.starting
  }

  private handleMessage(message: RuntimeMessage): void {
    if (!message) return
    switch (message.type) {
      case 'terminal.created': {
        const pending = this.pendingCreates.get(message.state.terminalId)
        this.pendingCreates.delete(message.state.terminalId)
        pending?.resolve(message.state)
        break
      }
      case 'terminal.error': {
        const pending = this.pendingCreates.get(message.terminalId)
        this.pendingCreates.delete(message.terminalId)
        pending?.reject(new Error(message.message))
        break
      }
      case 'terminal.output':
        for (const listener of this.outputListeners) listener(message.event)
        break
      case 'terminal.exit':
        for (const listener of this.exitListeners) listener(message.event)
        break
      case 'terminal.stopped':
        break
      default:
        break
    }
  }

  private handleRuntimeFailure(error: Error): void {
    this.port?.close()
    this.port = undefined
    this.runtimeProcess = undefined
    this.rejectPendingCreates(error)
    for (const listener of this.downListeners) listener(error.message)
  }

  private rejectPendingCreates(error: Error): void {
    for (const pending of this.pendingCreates.values()) pending.reject(error)
    this.pendingCreates.clear()
  }
}

export const terminalRuntimeClient = new TerminalRuntimeClient()