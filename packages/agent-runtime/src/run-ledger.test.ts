import { describe, expect, test } from 'bun:test'
import { TaskStatus, deriveTaskState, type AgentTask } from '@profer/agent-fabric'
import {
  AgentRunLedger, createInMemoryRunLedgerPort, computeRunLedgerRetention, DEFAULT_RUN_LEDGER_RETENTION,
  type AgentRun, type RunEvent, type RunLedgerPort, type RunLedgerSnapshot, type TaskTrigger,
} from './run-ledger'

function trigger(id: string, kind: TaskTrigger['kind'] = 'user_message'): TaskTrigger {
  return { schemaVersion: 1, id, kind, actor: { type: 'user' }, createdAt: 1 }
}
function setup(port = createInMemoryRunLedgerPort()) {
  let seq = 0
  let now = 100
  const ledger = new AgentRunLedger(port, { now: () => now++, createId: () => `generated-${++seq}` })
  const begin = (id: string, taskId?: string) => ledger.begin({ id, taskId, trigger: trigger(`trigger-${id}`), sessionRef: 'session', executorRef: 'agent-a', runtime: 'pi' }).run
  return { ledger, port, begin }
}

describe('AgentRunLedger 生命周期与持久事实', () => {
  test('无 Task 的普通聊天与同 Task 多 Run 均准入 queued，失败重执行不复活旧 Run', () => {
    const { ledger, begin } = setup()
    expect(begin('chat')).toMatchObject({ schemaVersion: 1, id: 'chat', status: 'queued' })
    expect(ledger.get('chat')?.taskId).toBeUndefined()
    begin('first', 'task')
    expect(ledger.finish('first', { status: 'failed', error: '准备失败' })).toMatchObject({ status: 'failed', failureReason: '准备失败' })
    expect(ledger.get('first')?.startedAt).toBeUndefined()
    begin('second', 'task')
    expect(ledger.list().filter((run) => run.taskId === 'task').map((run) => run.id)).toEqual(['first', 'second'])
  })

  test('追加输入/审批恢复保持同 Run 与原 triggerId，重试 start 不重复记开始', () => {
    const { ledger, port, begin } = setup()
    begin('run', 'task')
    const started = ledger.start('run')
    expect(started).toMatchObject({ status: 'running', executorRef: 'agent-a', runtime: 'pi' })
    expect(ledger.start('run')).toEqual(started)
    expect(ledger.attachInput('run', trigger('follow-up'))).toBe(true)
    expect(ledger.attachInput('run', trigger('follow-up'))).toBe(true)
    const request = { type: 'request', id: 'approval' } as const
    expect(ledger.wait('run', request)).toMatchObject({ status: 'waiting', waitingFor: request })
    expect(ledger.wait('run', request).status).toBe('waiting')
    const resumed = ledger.resume('run', trigger('approved', 'resume'))
    expect(resumed).toMatchObject({ id: 'run', status: 'running', triggerId: 'trigger-run', startedAt: started.startedAt })
    expect(resumed.waitingFor).toBeUndefined()
    expect(ledger.resume('run', trigger('approved', 'resume'))).toEqual(resumed)
    expect(ledger.list()).toHaveLength(1)
    expect(port.load().triggers.map((t) => t.id)).toEqual(['trigger-run', 'follow-up', 'approved'])
    expect(ledger.findByTrigger('follow-up')?.id).toBe('run')
    expect(ledger.findByTrigger('approved')?.id).toBe('run')
    expect(port.load().events.filter((event) => event.type === 'started')).toHaveLength(1)
    expect(port.load().events.filter((event) => event.type === 'input_attached')).toHaveLength(1)
    expect(port.load().events.find((event) => event.type === 'waiting')?.requestRef).toEqual(request)
    expect(port.load().events.find((event) => event.type === 'resumed')?.requestRef).toEqual(request)
  })

  test('重复、冲突和迟到终态只记第一次，后续输入不落库', () => {
    for (const status of ['completed', 'failed', 'stopped'] as const) {
      const { ledger, port, begin } = setup()
      begin('run')
      ledger.start('run')
      ledger.wait('run', { type: 'request', id: 'approval' })
      const finished = ledger.finish('run', { status, error: status === 'failed' ? '失败原因' : undefined })
      const snapshot = port.load()
      expect(finished.finishedAt).toBeNumber()
      expect(finished.waitingFor).toBeUndefined()
      expect(ledger.finish('run', { status: 'completed' })).toEqual(finished)
      expect(ledger.finish('run', { status: 'failed', error: '迟到错误' })).toEqual(finished)
      expect(ledger.start('run')).toEqual(finished)
      expect(ledger.wait('run', { type: 'request', id: 'late' })).toEqual(finished)
      expect(ledger.resume('run', trigger('late-resume', 'resume'))).toEqual(finished)
      expect(ledger.handoff('run', { executorRef: 'late', runtime: 'claude' })).toEqual(finished)
      expect(ledger.attachInput('run', trigger('late-input'))).toBe(false)
      expect(ledger.attachInput('run', trigger('trigger-run'))).toBe(false)
      expect(port.load()).toEqual(snapshot)
    }
  })

  test('stop Run 不取消 Task 的目标', () => {
    const { ledger, begin } = setup()
    const task = { status: TaskStatus.RUNNING, failureReason: '保留任务信息' } as AgentTask
    begin('run', 'task')
    ledger.finish('run', { status: 'stopped' })
    expect(deriveTaskState(task)).toBe('open')
    expect(task.status).toBe(TaskStatus.RUNNING)
  })

  test('重建 ledger 后按初始/追加/恢复 trigger 去重，后建实例的改动不会被旧实例覆盖', () => {
    const { ledger, port, begin } = setup()
    begin('run')
    ledger.start('run')
    ledger.attachInput('run', trigger('input'))
    const restarted = new AgentRunLedger(port)
    expect(restarted.begin({ trigger: trigger('trigger-run'), executorRef: 'other', runtime: 'claude' })).toMatchObject({ deduplicated: true, run: { id: 'run' } })
    expect(restarted.begin({ trigger: trigger('input'), executorRef: 'other', runtime: 'claude' })).toMatchObject({ deduplicated: true, run: { id: 'run' } })
    restarted.wait('run', { type: 'request', id: 'approval' })
    ledger.resume('run', trigger('resume', 'resume'))
    expect(restarted.findByTrigger('resume')?.id).toBe('run')
    expect(restarted.list()).toHaveLength(1)
  })

  test('trigger 不能关联不同 Run，显式 Run ID 不能覆盖既有记录', () => {
    const { ledger, port, begin } = setup()
    begin('a')
    begin('b')
    ledger.start('b')
    ledger.wait('b', { type: 'request', id: 'approval' })
    const before = port.load()
    expect(ledger.attachInput('b', trigger('trigger-a'))).toBe(false)
    expect(() => ledger.resume('b', trigger('trigger-a', 'resume'))).toThrow()
    expect(() => ledger.begin({ id: 'a', trigger: trigger('new'), executorRef: 'agent', runtime: 'pi' })).toThrow()
    expect(port.load()).toEqual(before)
  })

  test('handoff 保留开始执行快照与每次变化，原始来源不改写', () => {
    const { ledger, port, begin } = setup()
    begin('run')
    ledger.start('run')
    const current = ledger.handoff('run', { executorRef: 'agent-b', runtime: 'claude' })
    ledger.handoff('run', { executorRef: 'agent-b', runtime: 'claude' })
    expect(current).toMatchObject({ id: 'run', executorRef: 'agent-b', runtime: 'claude', triggerId: 'trigger-run' })
    expect(port.load().events.filter((e) => e.type === 'started' || e.type === 'handoff').map(({ type, executorRef, runtime }) => ({ type, executorRef, runtime }))).toEqual([
      { type: 'started', executorRef: 'agent-a', runtime: 'pi' },
      { type: 'handoff', executorRef: 'agent-b', runtime: 'claude' },
    ])
  })

  test('崩溃对账保留 queued、结束 running/waiting 并保留明确原因，不重放', () => {
    const { ledger, port, begin } = setup()
    begin('queued')
    begin('running')
    begin('waiting')
    begin('done')
    ledger.start('running')
    ledger.start('waiting')
    ledger.start('done')
    ledger.finish('done', { status: 'completed' })
    const recovered = new AgentRunLedger(port)
    expect(recovered.reconcileInterrupted().map((r) => r.id)).toEqual(['running', 'waiting'])
    for (const id of ['running', 'waiting']) {
      expect(recovered.get(id)).toMatchObject({ status: 'failed' })
      expect(recovered.get(id)?.failureReason).toContain('未确认')
      expect(recovered.get(id)?.failureReason).toContain('重放')
    }
    expect(recovered.get('queued')?.status).toBe('queued')
    expect(recovered.get('done')?.status).toBe('completed')
    const snapshot = port.load()
    expect(recovered.reconcileInterrupted()).toEqual([])
    expect(port.load()).toEqual(snapshot)
    expect(ledger.begin({ trigger: trigger('trigger-running'), executorRef: 'agent', runtime: 'pi' }).deduplicated).toBe(true)
  })

  test('保存失败不可见且不能污染端口原对象；返回值不能绕过端口改写', () => {
    let stored: RunLedgerSnapshot = { schemaVersion: 1, triggers: [], runs: [], events: [] }
    let fail = true
    const port: RunLedgerPort = {
      load: () => stored,
      save(snapshot) { if (fail) throw new Error('disk full'); stored = snapshot },
    }
    const { ledger, begin } = setup(port)
    expect(() => begin('run')).toThrow('disk full')
    expect(stored).toEqual({ schemaVersion: 1, triggers: [], runs: [], events: [] })
    expect(ledger.list()).toEqual([])
    fail = false
    const run = begin('run')
    run.status = 'failed'
    const loaded = ledger.get('run')!
    loaded.executorRef = 'tampered'
    expect(ledger.get('run')).toMatchObject({ status: 'queued', executorRef: 'agent-a' })
    fail = true
    expect(() => ledger.start('run')).toThrow('disk full')
    expect(ledger.get('run')?.status).toBe('queued')
  })

  test('内存端口在 load/save 两端隔离引用，缺失 ID 和无效状态不产生事件', () => {
    const { ledger, port, begin } = setup()
    const input = port.load()
    port.save(input)
    input.runs.push({} as never)
    expect(port.load().runs).toEqual([])
    expect(ledger.get('missing')).toBeUndefined()
    expect(ledger.findByTrigger('missing')).toBeUndefined()
    expect(() => ledger.start('missing')).toThrow()
    begin('queued')
    const snapshot = port.load()
    expect(() => ledger.finish('queued', { status: 'completed' })).toThrow('尚未启动')
    expect(() => ledger.resume('queued', trigger('not-resume'))).toThrow('必须使用 resume')
    expect(() => ledger.resume('queued', trigger('resume', 'resume'))).toThrow()
    expect(() => ledger.wait('queued', { type: 'request', id: 'approval' })).toThrow()
    expect(port.load()).toEqual(snapshot)
  })
})

function retentionRun(id: string, status: AgentRun['status'], createdAt: number, finishedAt?: number): AgentRun {
  return {
    schemaVersion: 1, id, triggerId: `trigger-${id}`, executorRef: 'agent', runtime: 'pi', status, createdAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}
function retentionEvent(id: string, runId: string, at: number): RunEvent {
  return { schemaVersion: 1, id, runId, type: 'queued', at }
}

function retentionSnapshot(runs: AgentRun[], events: RunEvent[], triggers: TaskTrigger[] = runs.map((item) => trigger(item.triggerId))): RunLedgerSnapshot {
  return { schemaVersion: 1, triggers, runs, events }
}

describe('Run ledger 保留裁剪（P0-5c）', () => {
  test('超过 maxRuns 的终态 run 连同不再引用的 trigger/event 一起归档，保留 run 的引用完整性不破', () => {
    // 4 条终态 run、1 条非终态；maxRuns=2 时应归档最旧 2 条终态，非终态永不裁剪。
    const runs = [
      retentionRun('old-1', 'completed', 1, 2), retentionRun('old-2', 'failed', 3, 4),
      retentionRun('new-1', 'completed', 5, 6), retentionRun('new-2', 'stopped', 7, 8),
      retentionRun('live', 'running', 9),
    ]
    const events = runs.flatMap((item) => [retentionEvent(`e-${item.id}-a`, item.id, item.createdAt), retentionEvent(`e-${item.id}-b`, item.id, item.createdAt + 1)])
    const input = retentionSnapshot(runs, events)
    const { keep, archived } = computeRunLedgerRetention(input, { maxRuns: 2, now: 100 })
    expect(keep.runs.map((item) => item.id)).toEqual(['new-1', 'new-2', 'live'])
    expect(archived.runs.map((item) => item.id)).toEqual(['old-1', 'old-2'])
    // 归档 run 的 trigger/event 全量进入归档；主快照和归档各自引用完整。
    expect(archived.triggers.map((item) => item.id)).toEqual(['trigger-old-1', 'trigger-old-2'])
    expect(archived.events.filter((item) => item.runId.startsWith('old-')).length).toBe(4)
    expect(keep.events.every((item) => keep.runs.some((r) => r.id === item.runId))).toBe(true)
    expect(archived.events.every((item) => archived.runs.some((r) => r.id === item.runId))).toBe(true)
    expect(keep.triggers.map((item) => item.id)).toEqual(['trigger-new-1', 'trigger-new-2', 'trigger-live'])
    // 顺序保持原相对顺序。
    expect(keep.runs.map((item) => item.createdAt)).toEqual([5, 7, 9])
    expect(archived.runs.map((item) => item.createdAt)).toEqual([1, 3])
  })

  test('超过 maxAgeMs 的终态 run 被归档；非终态即使很老也不动；同 run 追加 trigger 被保留引用', () => {
    const runs = [retentionRun('stale', 'completed', 1, 10), retentionRun('fresh', 'completed', 950, 960), retentionRun('queued-old', 'queued', 1)]
    const events: RunEvent[] = [
      retentionEvent('e-stale', 'stale', 11),
      { schemaVersion: 1, id: 'e-fresh-input', runId: 'fresh', triggerId: 'extra-input', type: 'input_attached', at: 961 },
      retentionEvent('e-fresh-done', 'fresh', 962),
    ]
    const input = retentionSnapshot(runs, events, [trigger('trigger-stale'), trigger('trigger-fresh'), trigger('trigger-queued-old'), trigger('extra-input')])
    const { keep, archived } = computeRunLedgerRetention(input, { maxAgeMs: 100, now: 1_000 })
    expect(keep.runs.map((item) => item.id)).toEqual(['fresh', 'queued-old'])
    expect(archived.runs.map((item) => item.id)).toEqual(['stale'])
    // extra-input 仍被保留 run 的事件引用，不能归档。
    expect(keep.triggers.map((item) => item.id)).toEqual(['trigger-fresh', 'trigger-queued-old', 'extra-input'])
    expect(archived.triggers.map((item) => item.id)).toEqual(['trigger-stale'])
    expect(archived.events.map((item) => item.id)).toEqual(['e-stale'])
  })

  test('归档 run 的 events 全部随其 run 进归档，保留 run 的 events 全量留在主快照', () => {
    // maxRuns 只数终态 run：2 条终态 run 中保留最新的 1 条，最旧的归档；非终态 run 不占上限。
    const runs = [retentionRun('old', 'completed', 1, 2), retentionRun('mid', 'completed', 3, 4), retentionRun('live', 'running', 5)]
    const events = [
      retentionEvent('e-old-1', 'old', 10), retentionEvent('e-old-2', 'old', 20),
      retentionEvent('e-mid-1', 'mid', 30), retentionEvent('e-live-1', 'live', 40), retentionEvent('e-live-2', 'live', 50),
    ]
    const { keep, archived } = computeRunLedgerRetention(retentionSnapshot(runs, events), { maxRuns: 1, now: 100 })
    expect(keep.runs.map((item) => item.id)).toEqual(['mid', 'live'])
    expect(archived.runs.map((item) => item.id)).toEqual(['old'])
    expect(keep.events.map((item) => item.id)).toEqual(['e-mid-1', 'e-live-1', 'e-live-2'])
    expect(archived.events.map((item) => item.id)).toEqual(['e-old-1', 'e-old-2'])
  })

  test('maxRuns 只统计终态 run：单个终态 run 不会被裁剪，非终态永远保留', () => {
    const runs = [retentionRun('only-terminal', 'completed', 1, 2), retentionRun('live', 'queued', 3)]
    const events = [retentionEvent('e-only', 'only-terminal', 10), retentionEvent('e-live', 'live', 20)]
    const { keep, archived } = computeRunLedgerRetention(retentionSnapshot(runs, events), { maxRuns: 1, now: 100 })
    expect(keep.runs.map((item) => item.id)).toEqual(['only-terminal', 'live'])
    expect(archived.runs).toEqual([])
    expect(archived.events).toEqual([])
  })

  test('没有任何可裁剪记录时保持原快照引用；未启用策略时不裁剪；默认策略常量存在且为正数', () => {
    expect(DEFAULT_RUN_LEDGER_RETENTION.maxRuns).toBeGreaterThan(0)
    expect(DEFAULT_RUN_LEDGER_RETENTION.maxAgeMs).toBeGreaterThan(0)
    const fresh = retentionSnapshot([retentionRun('one', 'completed', 1, 2)], [retentionEvent('e1', 'one', 2)])
    // 未达阈值：无裁剪，不复用新对象。
    expect(computeRunLedgerRetention(fresh, { maxRuns: 10, now: 100 }).keep).toBe(fresh)
    // 空策略：等价于不裁剪。
    expect(computeRunLedgerRetention(fresh, {}).keep).toBe(fresh)
  })

  test('内存端口以 retention 选项接入：端口 save 内部完成裁剪 + 归档，保存失败保留原状', () => {
    const archival: RunLedgerSnapshot[] = []
    const port: RunLedgerPort = createInMemoryRunLedgerPort({
      retention: { maxRuns: 1, now: 100, archive: { archive: (records) => { archival.push(records) } } },
    })
    const a = retentionSnapshot([retentionRun('r1', 'completed', 1, 2)], [retentionEvent('e1', 'r1', 2)])
    port.save(a)
    const b: RunLedgerSnapshot = {
      schemaVersion: 1,
      triggers: [...a.triggers, trigger('trigger-r2')],
      runs: [...a.runs, retentionRun('r2', 'completed', 3, 4)],
      events: [...a.events, retentionEvent('e2', 'r2', 4)],
    }
    port.save(b)
    expect(port.load().runs.map((item) => item.id)).toEqual(['r2'])
    expect(port.load().triggers.map((item) => item.id)).toEqual(['trigger-r2'])
    expect(archival).toHaveLength(1)
    expect(archival[0]?.runs.map((item) => item.id)).toEqual(['r1'])
    expect(archival[0]?.events.map((item) => item.id)).toEqual(['e1'])
    // 归档抛错：端口保存失败，快照保持原状。
    const failing: RunLedgerPort = createInMemoryRunLedgerPort({
      retention: { maxRuns: 1, now: 100, archive: { archive: () => { throw new Error('归档失败') } } },
    })
    failing.save(a)
    expect(() => failing.save(b)).toThrow('归档失败')
    expect(failing.load()).toEqual(a)
  })
})
