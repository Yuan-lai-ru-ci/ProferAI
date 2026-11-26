import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ProcessRegistrationInput, ProcessRegistrationPort, ProcessRegistrationShellInput } from '@profer/agent-runtime'
import type { SessionProcessInfo } from '@profer/shared'
import { getProcessInfo, isSameProcess, terminateProcessTreeGracefully } from '../../../packages/agent-runtime/src/process-monitor'

export function hostKey(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function writeHostJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
  renameSync(temporary, path)
}

interface OwnedProcess extends ProcessRegistrationInput {
  id: string
  pid?: number
  startTime?: number
  status: 'pending' | 'running' | 'interrupted' | 'stopped' | 'exited'
}

/** 单个 Core 独占的进程登记；重启不恢复执行，也不根据旧 PID 自动终止进程。 */
export class CoreProcessHost implements ProcessRegistrationPort {
  private readonly records: OwnedProcess[]
  private readonly path: string
  private readonly captures = new Map<string, Promise<void>>()
  private readonly onChanged?: (sessionId: string) => void

  constructor(dataDir: string, options: { onChanged?: (sessionId: string) => void } = {}) {
    this.onChanged = options.onChanged
    mkdirSync(dataDir, { recursive: true })
    this.path = join(dataDir, 'owned-processes.json')
    this.records = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) as OwnedProcess[] : []
    if (!Array.isArray(this.records)) throw new Error('Core 进程登记损坏')
    for (const record of this.records) {
      if (record.status === 'running' || record.status === 'pending') record.status = 'interrupted'
    }
    this.save()
  }

  private save(): void { writeHostJson(this.path, this.records) }

  /** 变更通知只影响桌面进程面板刷新，绝不能让通知异常回滚登记。 */
  private notify(sessionId: string): void {
    try { this.onChanged?.(sessionId) } catch { /* 忽略通知失败 */ }
  }

  registerPending(input: ProcessRegistrationInput): { id: string } {
    const record: OwnedProcess = { ...input, id: randomUUID(), status: 'pending' }
    this.records.push(record)
    this.save()
    this.notify(input.sessionId)
    return { id: record.id }
  }

  registerShell(input: ProcessRegistrationShellInput): { id: string; startTime?: number } {
    if (!Number.isSafeInteger(input.pid) || input.pid <= 0) throw new Error('进程 PID 无效')
    const record = [...this.records].reverse().find(item => item.status === 'pending'
      && item.sessionId === input.sessionId && item.command === input.command && item.cwd === input.cwd
      && item.launcher === input.launcher) ?? { ...input, id: randomUUID(), status: 'pending' as const }
    if (!this.records.includes(record)) this.records.push(record)
    Object.assign(record, { pid: input.pid, status: 'running' })
    this.save()
    this.notify(input.sessionId)
    // registerShell 是同步端口，OS 身份查询异步完成；停止必须等待该次查询。
    const capture = getProcessInfo(input.pid).then(info => {
      if (info?.startTime !== undefined) record.startTime = info.startTime
      this.save()
    })
    this.captures.set(record.id, capture)
    void capture.catch(() => { /* stop 会报告身份无法确认 */ })
    return { id: record.id }
  }

  markExited(sessionId: string, id: string): void {
    const record = this.records.find(item => item.id === id && item.sessionId === sessionId)
    if (!record) throw new Error('进程登记不存在或不属于当前会话')
    if (record.status !== 'running' && record.status !== 'pending') return
    record.status = 'exited'
    this.save()
    this.captures.delete(id)
    this.notify(sessionId)
  }

  findTaskProcess(sessionId: string, pid: number): string {
    const matches = this.records.filter(record => record.sessionId === sessionId && record.pid === pid && record.status === 'running')
    if (matches.length !== 1) throw new Error('任务进程登记不存在或不唯一，拒绝绑定')
    return matches[0]!.id
  }

  /**
   * 列出会话仍存活的登记进程（进程面板）。
   *
   * 前台 shell 结束不会主动回写 exited，因此在列出时以 OS 身份查询收敛：
   * PID 已消失或被复用即标记 exited，不再展示；已登记但尚未确认 PID 的启动观察保留为 pending。
   */
  async list(sessionId: string): Promise<SessionProcessInfo[]> {
    const result: SessionProcessInfo[] = []
    let changed = false
    for (const record of this.records) {
      if (record.sessionId !== sessionId || (record.status !== 'running' && record.status !== 'pending')) continue
      await this.captures.get(record.id)
      if (!record.pid) {
        result.push({ name: 'Core 服务启动观察', cmd: record.command, ports: [], source: 'pi-owned', status: 'pending', cwd: record.cwd })
        continue
      }
      if (record.startTime === undefined || !await isSameProcess(record.pid, record.startTime)) {
        record.status = 'exited'
        changed = true
        continue
      }
      result.push({ pid: record.pid, name: 'Core 服务', cmd: record.command, startTime: record.startTime, ports: [],
        source: 'pi-owned', status: 'running', cwd: record.cwd, persistsAfterChat: true })
    }
    if (changed) { this.save(); this.notify(sessionId) }
    return result
  }

  /** 结束会话登记的进程树；PID + 启动时间双因子，拒绝 PID 转世与跨会话目标。 */
  async kill(sessionId: string, pid: unknown, startTime: unknown): Promise<{ ok: boolean; message: string }> {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('无效的 kill 目标')
    if (typeof startTime !== 'number' || !Number.isFinite(startTime)) throw new Error('缺少进程启动时间戳，拒绝 kill（防 PID 转世）')
    const record = this.records.find(item => item.sessionId === sessionId && item.pid === pid && item.status === 'running')
    if (!record || record.startTime !== startTime) throw new Error('该进程不属于本会话或已失效，拒绝结束')
    await this.captures.get(record.id)
    if (record.startTime === undefined || !await isSameProcess(pid, record.startTime)) {
      throw new Error('进程已变化或已退出（PID 可能被复用），请刷新后重试')
    }
    const result = await terminateProcessTreeGracefully(pid, record.startTime)
    if (!result.ok) throw new Error(`结束失败: ${result.message}`)
    record.status = 'stopped'
    this.save()
    this.notify(sessionId)
    return { ok: true, message: result.message }
  }

  async stop(sessionId: string, id: string, pid?: number): Promise<void> {
    const record = this.records.find(item => item.id === id && item.sessionId === sessionId)
    if (!record || record.status !== 'running' || !record.pid || (pid !== undefined && record.pid !== pid)) {
      throw new Error('进程不存在、已中断或不属于当前任务')
    }
    await this.captures.get(id)
    if (record.startTime === undefined || !await isSameProcess(record.pid, record.startTime)) {
      throw new Error('进程身份无法确认或 PID 已复用，拒绝停止')
    }
    const result = await terminateProcessTreeGracefully(record.pid, record.startTime)
    if (!result.ok) throw new Error(result.message)
    record.status = 'stopped'
    this.save()
    this.notify(sessionId)
  }
}
