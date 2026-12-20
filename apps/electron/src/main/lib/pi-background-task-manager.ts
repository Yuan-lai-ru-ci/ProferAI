import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { BackgroundTaskPort, CommandExecutionPort, CommandExecutionResult } from '@profer/agent-runtime'
import type { BackgroundCommandSnapshot, GetTaskOutputResult } from '@profer/shared'
import { isSameProcess, terminateProcessTreeGracefully } from './process-monitor'
import { registerPendingPiRuntimeProcess, listOwnedRuntimeProcesses, markOwnedRuntimeProcessExited, type RuntimeProcessRecord } from './runtime-process-registry'

export type PiBackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped'

interface PiBackgroundTask {
  sessionId: string
  taskId: string
  command: string
  status: PiBackgroundTaskStatus
  output: string
  summary?: string
  pid?: number
  startTime?: number
  updatedAt: number
}

const MAX_OUTPUT_CHARS = 2 * 1024 * 1024

type StartRequest = Parameters<NonNullable<BackgroundTaskPort['startCommand']>>[0]
interface CommandTask {
  sessionId: string
  snapshot: BackgroundCommandSnapshot
  delivery?: 'detached' | 'notified' | 'disposed'
  spawned: boolean
  output: string
  truncated: boolean
  active?: { cancel: () => Promise<void>; done: Promise<void> }
}

const COMMAND_TAIL = 64 * 1024
const MAX_FINISHED = 32

function outcome(result: CommandExecutionResult): Pick<BackgroundCommandSnapshot, 'status' | 'summary'> {
  const { timedOut, aborted, exitCode, signal, errorKind } = result
  // 本地 shell 的取消宽限期可能先于 exit 结束；没有退出证据时不能报已停止。
  if (exitCode === null && !signal && (aborted || timedOut)) {
    return { status: 'failed', summary: `${timedOut ? '超时' : '停止失败'}，未确认进程退出` }
  }
  if (timedOut) return { status: 'failed', summary: '命令执行超时' }
  if (aborted) return { status: 'stopped', summary: '已停止' }
  if (errorKind) return { status: 'failed', summary: result.stderr || errorKind }
  if (signal) return { status: 'failed', summary: `进程收到信号 ${signal}` }
  return { status: exitCode === 0 ? 'completed' : 'failed', summary: `退出码: ${exitCode}` }
}

/** Pi 长命服务的 TaskOutput/TaskStop 适配层；ownership 仍完全由 runtime registry 负责。 */
export class PiBackgroundTaskManager {
  private readonly tasks = new Map<string, Map<string, PiBackgroundTask>>()

  private shuttingDown = false
  private readonly commands = new Map<string, CommandTask>()
  private readonly listeners = new Set<(sessionId: string) => void>()
  private readonly completionListeners = new Set<(sessionId: string, task: BackgroundCommandSnapshot, output: string) => void>()
  private readonly detachedListeners = new Set<(sessionId: string, task: BackgroundCommandSnapshot, output: string) => void>()
  private readonly completionWaiters = new Map<string, Set<() => void>>()

  constructor(private execution?: CommandExecutionPort, private readonly registerService = registerPendingPiRuntimeProcess) {}

  setExecution(execution: CommandExecutionPort): void {
    this.execution = execution
  }

  listCommands(sessionId: string): BackgroundCommandSnapshot[] {
    return [...this.commands.values()].filter(t => t.sessionId === sessionId && t.spawned).map(t => ({ ...t.snapshot }))
  }

  onCommandsChanged(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onCommandCompleted(listener: (sessionId: string, task: BackgroundCommandSnapshot, output: string) => void): () => void {
    this.completionListeners.add(listener)
    return () => this.completionListeners.delete(listener)
  }

  onDetachedResult(listener: (sessionId: string, snapshot: BackgroundCommandSnapshot, output: string) => void): () => void {
    this.detachedListeners.add(listener)
    return () => this.detachedListeners.delete(listener)
  }

  // 终态与释放通道可按任一顺序发生；两边均尝试投递且只投递一次。
  detachCommand(sessionId: string, taskId: string): void {
    const task = this.commands.get(taskId)
    if (task?.sessionId !== sessionId || task.delivery) return
    task.delivery = 'detached'
    this.notifyDetached(task)
  }

  private notifyDetached(task: CommandTask): void {
    if (task.delivery !== 'detached' || task.snapshot.endedAt === undefined) return
    task.delivery = 'notified'
    const { snapshot, output } = this.commandResult(task)
    for (const listener of this.detachedListeners) {
      try { listener(task.sessionId, snapshot, output) }
      catch (error) { console.warn('后台命令通知失败', error) }
    }
  }

  waitForCommand(sessionId: string, taskId: string, signal?: AbortSignal): Promise<{ snapshot: BackgroundCommandSnapshot; output: string }> {
    let task: CommandTask
    try {
      task = this.command(sessionId, taskId)
    } catch (error) {
      // 声明返回 Promise 就必须走拒绝路径：同步抛出会绕过调用方的 catch / rejects。
      return Promise.reject(error)
    }
    if (task.snapshot.endedAt !== undefined) return Promise.resolve(this.commandResult(task))
    if (signal?.aborted) return Promise.reject(new Error('后台任务等待已取消'))
    return new Promise((resolve, reject) => {
      const wake = () => {
        cleanup()
        try {
          resolve(this.commandResult(this.command(sessionId, taskId)))
        } catch (error) {
          reject(error)
        }
      }
      const cancel = () => { cleanup(); reject(new Error('后台任务等待已取消')) }
      const cleanup = () => {
        this.completionWaiters.get(taskId)?.delete(wake)
        signal?.removeEventListener('abort', cancel)
      }
      const waiters = this.completionWaiters.get(taskId) ?? new Set()
      waiters.add(wake)
      this.completionWaiters.set(taskId, waiters)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  private commandResult(task: CommandTask): { snapshot: BackgroundCommandSnapshot; output: string } {
    return { snapshot: { ...task.snapshot }, output: `${task.truncated ? '[前文已截断]\n' : ''}${task.output}` }
  }

  private completeWaiters(task: CommandTask): void {
    // 单个等待者出错不能阻断其他等待者与完成通知。
    for (const wake of this.completionWaiters.get(task.snapshot.taskId) ?? []) {
      try { wake() } catch (error) { console.warn('后台命令等待回调失败', error) }
    }
    this.completionWaiters.delete(task.snapshot.taskId)
    if (task.delivery) {
      this.notifyDetached(task)
      return
    }
    for (const listener of this.completionListeners) {
      try { listener(task.sessionId, { ...task.snapshot }, `${task.truncated ? '[前文已截断]\n' : ''}${task.output}`) }
      catch (error) { console.warn('后台命令完成回调失败', error) }
    }
  }

  private notify(sessionId: string): void {
    for (const listener of this.listeners) {
      try { listener(sessionId) } catch (error) { console.warn('后台命令通知失败', error) }
    }
  }

  async startCommand(request: StartRequest): Promise<BackgroundCommandSnapshot> {
    if (this.shuttingDown) throw new Error('应用正在退出，无法启动后台命令')
    const execution = this.execution
    const { signal, persistent, callbacks, toolUseId, onResult, onBackgroundCommandStarted, ...input } = request
    const { sessionId, command } = input
    if (!execution || process.platform === 'win32' || input.runtime === 'claude' ||
      (input.launcher && input.launcher !== 'bash') || (input.runtimeEnv?.shellKind && input.runtimeEnv.shellKind !== 'posix') ||
      !/(^|\/)bash$/.test(input.shell)) throw new Error('后台命令仅支持本地 POSIX Bash')
    signal?.throwIfAborted()
    const taskId = `bg_${randomUUID()}`
    const handleId = randomUUID()
    const snapshot: BackgroundCommandSnapshot = { kind: persistent ? 'service' : 'task', taskId, toolUseId, command, startedAt: Date.now(), status: 'running' }
    const task: CommandTask = { sessionId, snapshot, spawned: false, output: '', truncated: false }
    this.commands.set(taskId, task)
    const stdout = new StringDecoder('utf8')
    const stderr = new StringDecoder('utf8')
    const append = (text: string): void => {
      task.output += text
      if (task.output.length > COMMAND_TAIL) {
        task.truncated = true
        task.output = task.output.slice(-COMMAND_TAIL).replace(/^[\uDC00-\uDFFF]/, '')
      }
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    let ready!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    // 先登记清理句柄，再让执行器同步回调 onSpawn。
    const done = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return execution.execute({
        ...input, handleId, signal: controller.signal,
        callbacks: {
          onSpawn: pid => {
            if (controller.signal.aborted) return
            signal?.removeEventListener('abort', abort)
            task.spawned = true
            if (persistent) {
              this.detachCommand(sessionId, taskId)
              try { this.registerService(sessionId, command, input.cwd, 'bash', pid, true) }
              catch (error) { console.warn('后台服务进程登记失败', error) }
            }
            onBackgroundCommandStarted?.(taskId)
            ready()
            this.notify(sessionId)
            callbacks?.onSpawn?.(pid)
          },
          onStdout: data => { append(stdout.write(data)); callbacks?.onStdout?.(data) },
          onStderr: data => { append(stderr.write(data)); callbacks?.onStderr?.(data) },
        },
      })
    }).then(async result => {
      append(stdout.end() + stderr.end())
      try {
        const facts = await onResult?.(result)
        if (facts?.length) snapshot.proferFileChanges = facts
      } catch (error) { console.warn('后台命令结果回调失败', error) }
      if (!task.spawned) throw new Error(result.stderr || (controller.signal.aborted ? '后台命令启动已取消' : '后台命令启动失败'))
      Object.assign(snapshot, outcome(result), { exitCode: result.exitCode })
    }).catch(error => {
      if (!task.spawned) {
        this.commands.delete(taskId)
        throw error
      }
      snapshot.status = 'failed'
      snapshot.summary = String(error)
    }).finally(() => {
      signal?.removeEventListener('abort', abort)
      delete task.active
      if (task.spawned) {
        snapshot.endedAt = Date.now()
        const finished = [...this.commands.values()].filter(t => t.snapshot.endedAt !== undefined)
        if (finished.length > MAX_FINISHED) {
          const oldest = finished.reduce((a, b) => a.snapshot.endedAt! <= b.snapshot.endedAt! ? a : b)
          this.commands.delete(oldest.snapshot.taskId)
        }
        this.notify(sessionId)
        this.completeWaiters(task)
      }
    })
    task.active = { done, cancel: async () => {
      if (!task.spawned) abort()
      else await execution.cancel(handleId)
    } }
    await Promise.race([started, done])
    return { ...snapshot }
  }

  async disposeCommands(sessionId?: string): Promise<void> {
    if (sessionId === undefined) this.shuttingDown = true
    const tasks = [...this.commands.values()].filter(t => sessionId === undefined || t.sessionId === sessionId)
    for (const task of tasks) task.delivery = 'disposed'
    await Promise.all(tasks.map(async task => {
      const active = task.active
      if (active) {
        await active.cancel()
        await active.done.catch(() => {}) // 启动失败由 startCommand 报告
      }
      this.commands.delete(task.snapshot.taskId)
    }))
  }

  private command(sessionId: string, taskId: string): CommandTask {
    const task = this.commands.get(taskId)
    if (!task?.spawned || task.sessionId !== sessionId) throw new Error(`后台任务不存在或不属于当前会话: ${taskId}`)
    return task
  }

  begin(sessionId: string, taskId: string, command: string): void {
    let sessionTasks = this.tasks.get(sessionId)
    if (!sessionTasks) {
      sessionTasks = new Map()
      this.tasks.set(sessionId, sessionTasks)
    }
    sessionTasks.set(taskId, { sessionId, taskId, command, status: 'running', output: '', updatedAt: Date.now() })
  }

  attachProcess(sessionId: string, taskId: string, pid: number, startTime?: number): void {
    const task = this.tasks.get(sessionId)?.get(taskId)
    if (!task) return
    task.pid = pid
    task.startTime = startTime
    task.updatedAt = Date.now()
  }

  append(sessionId: string, taskId: string, chunk: Buffer | string): void {
    const task = this.tasks.get(sessionId)?.get(taskId)
    if (!task) return
    task.output = `${task.output}${typeof chunk === 'string' ? chunk : chunk.toString('utf8')}`
    if (task.output.length > MAX_OUTPUT_CHARS) task.output = task.output.slice(-MAX_OUTPUT_CHARS)
    task.updatedAt = Date.now()
  }

  complete(sessionId: string, taskId: string, status: Exclude<PiBackgroundTaskStatus, 'running'>, summary?: string): void {
    const task = this.tasks.get(sessionId)?.get(taskId)
    if (!task) return
    task.status = status
    task.summary = summary
    task.updatedAt = Date.now()
  }

  /** 由持久化 registry 恢复一个仍然活跃的服务句柄；输出正文只能恢复后续新产生的增量。 */
  hydrate(record: RuntimeProcessRecord): void {
    if (record.status === 'exited' || !record.likelyService) return
    let sessionTasks = this.tasks.get(record.sessionId)
    if (!sessionTasks) {
      sessionTasks = new Map()
      this.tasks.set(record.sessionId, sessionTasks)
    }
    if (sessionTasks.has(record.id)) return
    sessionTasks.set(record.id, {
      sessionId: record.sessionId,
      taskId: record.id,
      command: record.command,
      status: 'running',
      output: '',
      pid: record.pid,
      startTime: record.startTime,
      updatedAt: Date.now(),
    })
  }

  private async ensureTask(sessionId: string, taskId: string): Promise<PiBackgroundTask | undefined> {
    const current = this.tasks.get(sessionId)?.get(taskId)
    if (current) return current
    const records = await listOwnedRuntimeProcesses(sessionId)
    const record = records.find((item) => item.id === taskId)
    if (record) {
      this.hydrate(record)
      return this.tasks.get(sessionId)?.get(taskId)
    }
    return undefined
  }

  async getOutput(sessionId: string, taskId: string, options: { block?: boolean; timeoutMs?: number } = {}): Promise<GetTaskOutputResult> {
    if (taskId.startsWith('bg_')) {
      const task = this.command(sessionId, taskId)
      if (options.block && task.active) {
        const ms = Math.min(Math.max(options.timeoutMs ?? 5_000, 0), 30_000)
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, ms) })
        try { await Promise.race([task.active.done, timeout]) } finally { clearTimeout(timer) }
      }
      const { status, summary } = task.snapshot
      return { output: (task.truncated ? '[前文已截断]\n' : '') + task.output, status, summary, isComplete: status !== 'running' }
    }
    const deadline = Date.now() + Math.min(Math.max(options.timeoutMs ?? 5_000, 0), 30_000)
    const task = await this.ensureTask(sessionId, taskId)
    if (!task) throw new Error(`后台任务不存在或不属于当前会话: ${taskId}`)
    let current = task
    while (options.block && current.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      current = this.tasks.get(sessionId)?.get(taskId) ?? current
    }
    return {
      output: current.output,
      isComplete: current.status !== 'running',
      status: current.status,
      ...(current.summary ? { summary: current.summary } : {}),
    }
  }

  async stop(sessionId: string, taskId: string): Promise<void> {
    if (taskId.startsWith('bg_')) {
      const task = this.command(sessionId, taskId)
      const active = task.active
      if (active) {
        await active.cancel()
        await active.done
      }
      if (task.snapshot.summary?.includes('未确认进程退出')) throw new Error(task.snapshot.summary)
      return
    }
    const task = await this.ensureTask(sessionId, taskId)
    if (!task) throw new Error(`后台任务不存在或不属于当前会话: ${taskId}`)
    if (task.status !== 'running') return
    const records = await listOwnedRuntimeProcesses(sessionId)
    const record = records.find((item) => item.id === taskId && item.status === 'running')
    if (!record?.pid || record.startTime === undefined) throw new Error('后台任务尚未确认真实进程，拒绝停止')
    if (!(await isSameProcess(record.pid, record.startTime))) throw new Error('后台任务进程已变化或已退出，拒绝停止')
    const result = await terminateProcessTreeGracefully(record.pid, record.startTime)
    if (!result.ok) throw new Error(`后台任务停止失败: ${result.message}`)
    markOwnedRuntimeProcessExited(sessionId, record.pid, record.startTime)
    this.complete(sessionId, taskId, 'stopped', result.message)
  }

  clear(): void {
    this.tasks.clear()
  }
}

export const piBackgroundTaskManager = new PiBackgroundTaskManager()
