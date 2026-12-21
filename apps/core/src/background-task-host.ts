import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackgroundTaskPort } from '@profer/agent-runtime'
import type { GetTaskOutputResult } from '@profer/shared'
import { CoreProcessHost, hostKey, writeHostJson } from './process-host'

interface TaskRecord {
  sessionId: string
  taskId: string
  provider: 'pi' | 'claude'
  type: 'agent' | 'shell'
  command?: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  summary?: string
  outputFile?: string
  pid?: number
  processId?: string
  attemptId?: string
  interrupted?: boolean
}

/** 输出正文单独追加写入；每次状态变更先持久化，再返回 provider。 */
export class CoreBackgroundTaskHost implements BackgroundTaskPort {
  private readonly tasks: TaskRecord[]
  private readonly indexPath: string
  private readonly outputDir: string

  constructor(dataDir: string, private readonly processes: CoreProcessHost) {
    mkdirSync(dataDir, { recursive: true })
    this.outputDir = join(dataDir, 'task-output')
    mkdirSync(this.outputDir, { recursive: true })
    this.indexPath = join(dataDir, 'background-tasks.json')
    this.tasks = existsSync(this.indexPath) ? JSON.parse(readFileSync(this.indexPath, 'utf8')) as TaskRecord[] : []
    if (!Array.isArray(this.tasks)) throw new Error('Core 后台任务索引损坏')
    for (const task of this.tasks) {
      if (task.status !== 'running') continue
      task.status = 'failed'
      task.interrupted = true
      task.summary = 'Core 已重启，原执行已中断；不会自动重放，也不能使用旧任务停止新进程。'
    }
    this.save()
  }

  private save(): void { writeHostJson(this.indexPath, this.tasks) }
  private outputPath(sessionId: string, taskId: string): string {
    return join(this.outputDir, `${hostKey(JSON.stringify([sessionId, taskId]))}.log`)
  }
  private require(sessionId: string, taskId: string, provider?: 'pi' | 'claude'): TaskRecord {
    const task = this.tasks.find(item => item.sessionId === sessionId && item.taskId === taskId
      && (!provider || item.provider === provider))
    if (!task) throw new Error(`后台任务不存在或不属于当前会话: ${taskId}`)
    return task
  }
  /** Pi 是唯一可执行后台任务；旧 Claude 记录仅可读。 */
  private requirePi(sessionId: string, taskId: string): TaskRecord {
    const task = this.require(sessionId, taskId)
    if (task.provider !== 'pi') throw new Error('旧 Claude 后台任务只读，不能继续执行或停止')
    return task
  }

  begin(sessionId: string, taskId: string, command: string): void {
    if (this.tasks.some(item => item.sessionId === sessionId && item.taskId === taskId)) {
      throw new Error('后台任务 ID 已存在，拒绝覆盖历史输出')
    }
    this.tasks.push({ sessionId, taskId, provider: 'pi', type: 'shell', command, status: 'running' })
    this.save()
  }
  append(sessionId: string, taskId: string, chunk: Buffer | string): void {
    const task = this.requirePi(sessionId, taskId)
    if (task.status !== 'running') return
    appendFileSync(this.outputPath(sessionId, taskId), chunk, { mode: 0o600 })
  }
  attachProcess(sessionId: string, taskId: string, pid: number): void {
    const task = this.requirePi(sessionId, taskId)
    if (task.status !== 'running') throw new Error('后台任务已终止')
    task.processId = this.processes.findTaskProcess(sessionId, pid)
    task.pid = pid
    this.save()
  }
  complete(sessionId: string, taskId: string, status: 'completed' | 'failed' | 'stopped', summary?: string): void {
    const task = this.requirePi(sessionId, taskId)
    if (task.status !== 'running') return
    Object.assign(task, { status, summary })
    this.save()
  }
  async getOutput(sessionId: string, taskId: string, options: { block?: boolean; timeoutMs?: number } = {}): Promise<GetTaskOutputResult> {
    const task = this.require(sessionId, taskId)
    const deadline = Date.now() + Math.min(30_000, Math.max(0, options.timeoutMs ?? 5_000))
    while (options.block && task.status === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const ownPath = this.outputPath(sessionId, taskId)
    // 只读自己写入的输出文件；旧 Claude 记录不再信任其 SDK 临时路径。
    const output = existsSync(ownPath) ? readFileSync(ownPath, 'utf8') : ''
    return { output, isComplete: task.status !== 'running', status: task.status,
      ...(task.summary ? { summary: task.summary } : {}) }
  }
  async stop(sessionId: string, taskId: string): Promise<void> {
    const task = this.requirePi(sessionId, taskId)
    if (task.status !== 'running') return
    if (!task.pid) throw new Error('任务尚无已确认进程，拒绝伪造停止成功')
    if (!task.processId) throw new Error('任务未绑定所属进程登记，拒绝停止')
    await this.processes.stop(sessionId, task.processId, task.pid)
    this.complete(sessionId, taskId, 'stopped', '已停止所属真实进程树')
  }

  /** 旧 Claude 后台任务生命周期已移除；调用即拒绝，不再接收 SDK 任务事件或停止回调。 */
  createClaudeLifecycle(): never {
    throw new Error('旧 Claude 执行链已移除，不再创建后台任务生命周期')
  }
}
