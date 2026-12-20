import type { ActorRef, ResourceRef, TaskAuthorization } from '@profer/agent-fabric'

export interface TaskTrigger {
  schemaVersion: 1
  id: string
  kind: 'user_message' | 'delegation' | 'automation' | 'external_request' | 'resume'
  actor: ActorRef
  source?: ResourceRef
  authorization?: TaskAuthorization
  createdAt: number
}

export interface AgentRun {
  schemaVersion: 1
  id: string
  taskId?: string
  /** 始终保留初始触发；追加输入/恢复通过事件关联。 */
  triggerId: string
  sessionRef?: string
  executorRef: string
  runtime: string
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped'
  createdAt: number
  startedAt?: number
  finishedAt?: number
  resultRef?: string
  failureReason?: string
  waitingFor?: ResourceRef
}

export interface RunEvent {
  schemaVersion: 1
  id: string
  runId: string
  triggerId?: string
  type: string
  at: number
  executorRef?: string
  runtime?: string
  reason?: string
  requestRef?: ResourceRef
}

export interface RunLedgerSnapshot {
  schemaVersion: 1
  triggers: TaskTrigger[]
  runs: AgentRun[]
  events: RunEvent[]
}

/**
 * 同步原子端口：save 成功才发布完整快照；失败必须保留原快照。
 * 宿主负责文件原子替换及跨进程写入协调；Ledger 不做异步 I/O 或副作用重放。
 */
export interface RunLedgerPort {
  load(): RunLedgerSnapshot
  save(snapshot: RunLedgerSnapshot): void
}

/** 严格校验器：文件端口传入 validateSnapshot，确保裁剪结果先过引用完整性校验。 */
export type RunLedgerSnapshotValidator = (snapshot: RunLedgerSnapshot) => void

/**
 * 归档端口（性能 P0-5c）：宿主把已裁掉的 run/event/trigger 逐行追加到归档文件。
 * 归档与主快照发布必须同生共死：archive() 抛错时调用方不得让裁剪后的主快照生效
 * （宁可不裁剪，也不能出现「删了没归档」）。
 */
export interface RunLedgerArchivePort {
  archive(records: RunLedgerSnapshot): void
}

export interface RunLedgerPortOptions {
  /** 打开保存前裁剪：主快照发布裁剪后的结果，旧记录进 archive；archive 抛错时保存失败且快照保持原状。 */
  retention?: RunLedgerRetention & { archive: RunLedgerArchivePort }
  /** 裁剪计算的严格校验器（如文件端口的 validateSnapshot）；不提供时只校验 schemaVersion。 */
  validateSnapshot?: (snapshot: RunLedgerSnapshot) => void
}

/** 保留策略参数（性能 P0-5c）。maxRuns 与 maxAgeMs 都为 0/不传表示不裁剪。 */
export interface RunLedgerRetention {
  /** 最多保留多少条终态 run（按 createdAt 从新到旧数；非终态一律保留、不占用上限）。 */
  maxRuns?: number
  /** 终态 run 的保留时限：以 finishedAt（缺失时回退 createdAt）为准，早于 now - maxAgeMs 才可归档。 */
  maxAgeMs?: number
  /** 裁剪判定用的当前时间，默认 Date.now。 */
  now?: number
}

/** 裁剪结果：keep 是通过引用完整性校验后的主快照，archived 是本次迁出的记录。 */
export interface RunLedgerTrimResult {
  keep: RunLedgerSnapshot
  archived: RunLedgerSnapshot
}

function emptySnapshot(): RunLedgerSnapshot {
  return { schemaVersion: 1, triggers: [], runs: [], events: [] }
}

/**
 * 桌面账本默认保留策略（性能 P0-5c）：终态 run 保留最近 30 天且最多 2000 条，超出即归档；
 * 非终态 run（queued/running/waiting）无论多老都保留。按当前 5MB/3400 runs 估算，主文件可降到 ~2-3MB。
 */
export const DEFAULT_RUN_LEDGER_RETENTION = {
  maxRuns: 2_000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
} as const

function isTerminalRunStatus(status: AgentRun['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped'
}

/** 归档/裁剪校验上下文：validate 不提供时 computeRunLedgerRetention 只校验 schemaVersion。 */
export interface RunLedgerTrimContext {
  validate?: RunLedgerSnapshotValidator
}

function defaultValidateSnapshot(snapshot: RunLedgerSnapshot): void {
  if (snapshot.schemaVersion !== 1) throw new Error(`不支持的 Run Ledger 版本：${snapshot.schemaVersion}`)
}

/**
 * 计算保留快照（纯函数，不写任何东西）。
 *
 * 规则（性能 P0-5c）：
 * 1. 非终态 (queued/running/waiting) run 一律保留，不参与任何计数/时限裁剪；
 * 2. 终态 run 必须同时满足：在最近 maxRuns 条 run 之内、且 (finishedAt ?? createdAt) >= now - maxAgeMs；
 *    不满足任一条件即进入归档；
 * 3. 保留 run 的 events 全部保留（引用完整性）；归档 run 的 events 全部随其 run 进归档；
 *    保留 run 不再引用的 trigger 进入归档（仍被保留 run 的 run.triggerId/event.triggerId 引用的留主快照）；
 * 4. 输出保持原相对顺序，并校验引用完整性；任何异常都向上抛出，由调用方放弃裁剪。
 */
export function computeRunLedgerRetention(snapshot: RunLedgerSnapshot, retention: RunLedgerRetention = {}, context: RunLedgerTrimContext = {}): RunLedgerTrimResult {
  const validate = context.validate ?? defaultValidateSnapshot
  validate(snapshot)
  const maxRuns = Math.max(0, Math.floor(retention.maxRuns ?? 0))
  const maxAgeMs = Math.max(0, Math.floor(retention.maxAgeMs ?? 0))
  const now = retention.now ?? Date.now()
  const disabled = maxRuns === 0 && maxAgeMs === 0
  if (disabled) return { keep: snapshot, archived: emptySnapshot() }

  // 终态 run 的裁剪候选：非终态永不进入候选集。
  const terminal = snapshot.runs.filter((run) => isTerminalRunStatus(run.status))
  const cutoff = maxAgeMs > 0 ? now - maxAgeMs : Number.POSITIVE_INFINITY
  // 先按「最近 maxRuns 条 run」定出超过数量上限的终态 run（只统计终态，不挤占非终态名额）。
  const terminalByNewest = [...terminal].sort((a, b) => b.createdAt - a.createdAt || (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
  const overCount = maxRuns > 0 ? new Set(terminalByNewest.slice(maxRuns).map((run) => run.id)) : new Set<string>()
  const archivedRunIds = new Set<string>()
  for (const run of terminal) {
    if (overCount.has(run.id) || (Number.isFinite(cutoff) && (run.finishedAt ?? run.createdAt) < cutoff)) archivedRunIds.add(run.id)
  }
  const keptRuns = snapshot.runs.filter((run) => !archivedRunIds.has(run.id))
  const archivedRuns = snapshot.runs.filter((run) => archivedRunIds.has(run.id))
  const keptRunIds = new Set(keptRuns.map((run) => run.id))

  // events：保留 run 的 events 全保留（引用完整性）；归档 run 的 events 全部随其 run 进归档。
  const isKeptEvent = (event: RunEvent): boolean => keptRunIds.has(event.runId)
  const keptEvents = snapshot.events.filter(isKeptEvent)
  const archivedEvents = snapshot.events.filter((event) => !isKeptEvent(event))

  // triggers：只有不再被任何保留记录（run.triggerId 或 event.triggerId）引用的才可归档。
  const referencedTriggerIds = new Set(keptRuns.map((run) => run.triggerId))
  for (const event of keptEvents) if (event.triggerId) referencedTriggerIds.add(event.triggerId)
  const keptTriggers = snapshot.triggers.filter((trigger) => referencedTriggerIds.has(trigger.id))
  const archivedTriggers = snapshot.triggers.filter((trigger) => !referencedTriggerIds.has(trigger.id))

  // 没有任何可归档内容时直接原样返回：保持未变更快照的引用身份，也避免对同一快照重复校验。
  if (archivedRuns.length === 0 && archivedEvents.length === 0 && archivedTriggers.length === 0) {
    return { keep: snapshot, archived: emptySnapshot() }
  }
  const keep: RunLedgerSnapshot = { schemaVersion: 1, triggers: keptTriggers, runs: keptRuns, events: keptEvents }
  const archived: RunLedgerSnapshot = { schemaVersion: 1, triggers: archivedTriggers, runs: archivedRuns, events: archivedEvents }
  validate(keep)
  // 归档自身也必须是自洽的引用完整性快照，供归档文件逐行 JSONL 复原。
  validate(archived)
  return { keep, archived }
}

export function createInMemoryRunLedgerPort(options: RunLedgerPortOptions = {}): RunLedgerPort {
  let stored: RunLedgerSnapshot = { schemaVersion: 1, triggers: [], runs: [], events: [] }
  const retention = options.retention
  const validateSnapshot = options.validateSnapshot
  return {
    load: () => structuredClone(stored),
    save(snapshot) {
      let next = snapshot
      if (retention !== undefined) {
        // 先裁剪、再归档、最后才发布裁剪后的快照；任一步失败都保留原 stored。
        const { keep, archived } = computeRunLedgerRetention(snapshot, retention, { validate: validateSnapshot })
        next = keep
        if (archived.runs.length > 0 || archived.events.length > 0 || archived.triggers.length > 0) {
          retention.archive.archive(archived)
        }
      }
      stored = structuredClone(next)
    },
  }
}

export interface AgentRunLedgerOptions {
  now?: () => number
  createId?: () => string
}

export interface BeginAgentRunInput {
  id?: string
  taskId?: string
  trigger: TaskTrigger
  sessionRef?: string
  executorRef: string
  runtime: string
}

export interface RunFinishOutcome {
  status: 'completed' | 'failed' | 'stopped'
  error?: string
}

function isTerminal(run: AgentRun): boolean {
  return run.status === 'completed' || run.status === 'failed' || run.status === 'stopped'
}

/** 无宿主依赖的运行事实账本；不缓存端口状态，也不拥有 Task/Session/Provider 生命周期。 */
export class AgentRunLedger {
  private readonly now: () => number
  private readonly createId: () => string

  constructor(private readonly port: RunLedgerPort, options: AgentRunLedgerOptions = {}) {
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? (() => globalThis.crypto.randomUUID())
  }

  begin(input: BeginAgentRunInput): { run: AgentRun; deduplicated: boolean } {
    const snapshot = this.read()
    const existing = this.runForTrigger(snapshot, input.trigger.id)
    if (existing) return { run: existing, deduplicated: true }
    const id = input.id ?? this.createId()
    if (snapshot.runs.some((run) => run.id === id)) throw new Error(`Run ${id} 已存在，不能覆盖`)
    if (!id.trim() || !input.trigger.id.trim() || !input.executorRef.trim() || !input.runtime.trim()) {
      throw new Error('Run、Trigger、执行者和 Runtime 必须具有稳定身份')
    }
    const run: AgentRun = {
      schemaVersion: 1,
      id,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      triggerId: input.trigger.id,
      ...(input.sessionRef !== undefined ? { sessionRef: input.sessionRef } : {}),
      executorRef: input.executorRef,
      runtime: input.runtime,
      status: 'queued',
      createdAt: this.now(),
    }
    snapshot.triggers.push(structuredClone(input.trigger))
    snapshot.runs.push(run)
    this.event(snapshot, run, 'queued', { triggerId: input.trigger.id })
    this.save(snapshot)
    return { run: structuredClone(run), deduplicated: false }
  }

  start(runId: string): AgentRun {
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (run.status !== 'queued') return run
    run.status = 'running'
    run.startedAt = this.now()
    this.event(snapshot, run, 'started')
    return this.saveRun(snapshot, run)
  }

  /** 终态拒绝；同 Trigger 在同 Run 上重复投递视为已接收，不能转移到另一个 Run。 */
  attachInput(runId: string, trigger: TaskTrigger): boolean {
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (isTerminal(run)) return false
    const existing = this.runForTrigger(snapshot, trigger.id)
    if (existing) return existing.id === run.id
    snapshot.triggers.push(structuredClone(trigger))
    this.event(snapshot, run, 'input_attached', { triggerId: trigger.id })
    this.save(snapshot)
    return true
  }

  wait(runId: string, requestRef: ResourceRef): AgentRun {
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (isTerminal(run)) return run
    if (run.status !== 'running' && run.status !== 'waiting') throw new Error(`Run ${runId} 尚未开始，不能等待`)
    if (run.status === 'waiting' && run.waitingFor?.type === requestRef.type && run.waitingFor.id === requestRef.id) return run
    run.status = 'waiting'
    run.waitingFor = structuredClone(requestRef)
    this.event(snapshot, run, 'waiting', { requestRef: structuredClone(requestRef) })
    return this.saveRun(snapshot, run)
  }

  resume(runId: string, trigger: TaskTrigger): AgentRun {
    if (trigger.kind !== 'resume') throw new Error('恢复 Run 必须使用 resume Trigger')
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (isTerminal(run)) return run
    const existing = this.runForTrigger(snapshot, trigger.id)
    if (existing && existing.id !== run.id) throw new Error(`Trigger ${trigger.id} 已属于另一个 Run`)
    if (snapshot.events.some((event) => event.runId === run.id && event.type === 'resumed' && event.triggerId === trigger.id)) return run
    if (run.status !== 'waiting') throw new Error(`Run ${runId} 未处于等待状态，不能恢复`)
    if (!existing) snapshot.triggers.push(structuredClone(trigger))
    const requestRef = run.waitingFor
    run.status = 'running'
    delete run.waitingFor
    this.event(snapshot, run, 'resumed', { triggerId: trigger.id, ...(requestRef ? { requestRef } : {}) })
    return this.saveRun(snapshot, run)
  }

  finish(runId: string, outcome: RunFinishOutcome): AgentRun {
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (isTerminal(run)) return run
    if (run.status === 'queued' && outcome.status === 'completed') throw new Error(`排队中的 Run ${runId} 尚未启动，不能完成`)
    run.status = outcome.status
    run.finishedAt = this.now()
    if (outcome.error !== undefined) run.failureReason = outcome.error
    delete run.waitingFor
    this.event(snapshot, run, outcome.status, outcome.error !== undefined ? { reason: outcome.error } : {})
    return this.saveRun(snapshot, run)
  }

  handoff(runId: string, executor: { executorRef: string; runtime: string }): AgentRun {
    const snapshot = this.read()
    const run = this.requireRun(snapshot, runId)
    if (isTerminal(run) || (run.executorRef === executor.executorRef && run.runtime === executor.runtime)) return run
    if (!executor.executorRef.trim() || !executor.runtime.trim()) throw new Error('接管执行者与 Runtime 不能为空')
    run.executorRef = executor.executorRef
    run.runtime = executor.runtime
    this.event(snapshot, run, 'handoff')
    return this.saveRun(snapshot, run)
  }

  get(runId: string): AgentRun | undefined {
    return this.read().runs.find((run) => run.id === runId)
  }

  findByTrigger(triggerId: string): AgentRun | undefined {
    return this.runForTrigger(this.read(), triggerId)
  }

  list(): AgentRun[] {
    return this.read().runs
  }

  /** 宿主先确认可接管者；对剩余中断记录调用本方法。保留排队项，不自动执行。 */
  reconcileInterrupted(): AgentRun[] {
    const snapshot = this.read()
    const interrupted = snapshot.runs.filter((run) => run.status === 'running' || run.status === 'waiting')
    for (const run of interrupted) {
      const reason = `运行中断：原状态 ${run.status}，未确认可接管的执行者；已结束旧 Run，未重放副作用`
      run.status = 'failed'
      run.failureReason = reason
      run.finishedAt = this.now()
      delete run.waitingFor
      this.event(snapshot, run, 'failed', { reason })
    }
    if (interrupted.length > 0) this.save(snapshot)
    return structuredClone(interrupted)
  }

  private read(): RunLedgerSnapshot {
    const snapshot = structuredClone(this.port.load())
    if (snapshot.schemaVersion !== 1) throw new Error(`不支持的 Run Ledger 版本：${snapshot.schemaVersion}`)
    return snapshot
  }

  private save(snapshot: RunLedgerSnapshot): void {
    // snapshot 来自 read() 的 structuredClone，已是与端口缓存/存储隔离的副本，无需再拷贝。
    this.port.save(snapshot)
  }

  private saveRun(snapshot: RunLedgerSnapshot, run: AgentRun): AgentRun {
    this.save(snapshot)
    return structuredClone(run)
  }

  private requireRun(snapshot: RunLedgerSnapshot, runId: string): AgentRun {
    const run = snapshot.runs.find((candidate) => candidate.id === runId)
    if (!run) throw new Error(`Run ${runId} 不存在`)
    return run
  }

  private runForTrigger(snapshot: RunLedgerSnapshot, triggerId: string): AgentRun | undefined {
    const initial = snapshot.runs.find((run) => run.triggerId === triggerId)
    if (initial) return initial
    const event = snapshot.events.find((candidate) => candidate.triggerId === triggerId)
    return event ? snapshot.runs.find((run) => run.id === event.runId) : undefined
  }

  /** 事件保留当时的执行快照；后续 handoff 不覆盖旧记录。 */
  private event(snapshot: RunLedgerSnapshot, run: AgentRun, type: string, fields: Partial<Pick<RunEvent, 'triggerId' | 'reason' | 'requestRef'>> = {}): void {
    snapshot.events.push({
      schemaVersion: 1, id: this.createId(), runId: run.id, type, at: this.now(),
      executorRef: run.executorRef, runtime: run.runtime, ...fields,
    })
  }
}
