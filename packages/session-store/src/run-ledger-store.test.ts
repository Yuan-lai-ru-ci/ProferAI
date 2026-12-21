import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentRunLedger, AgentRuntimeCoordinator, type AgentRuntimeQuery, type AgentRuntimeCallbacks, type RunLedgerSnapshot } from '@profer/agent-runtime'
import type { SDKMessage } from '@profer/shared'
import * as nodeFs from 'node:fs'
import { createFileRunLedgerPort } from './run-ledger-store'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'profer-run-ledger-'))
  directories.push(directory)
  return join(directory, 'nested', 'runs.json')
}

// Bun 下 ESM 命名导入的 readFileSync 无法用 spyOn 替换（调用方绑定原函数），
// 但源码经 `import * as nodeFs from 'node:fs'` 命名空间调用时可以被 spy 统计。
function countDiskReads<T>(run: () => T): { result: T; reads: number } {
  const spy = spyOn(nodeFs, 'readFileSync')
  try {
    const result = run()
    return { result, reads: spy.mock.calls.length }
  } finally {
    spy.mockRestore()
  }
}

describe('Run ledger file port', () => {
  test.each(['pi', 'claude'] as const)('Given %s 文件端口最小headless装配 When 重建宿主投递同trigger Then Pi 去重持久化，退役引擎无副作用', async runtime => {
    const path = fixture()
    const trigger = { schemaVersion: 1 as const, id: `headless:${runtime}`, kind: 'automation' as const, actor: { type: 'automation' as const, id: 'scheduled' }, createdAt: 1 }
    const messages: SDKMessage[] = []
    let calls = 0
    const host = () => new AgentRuntimeCoordinator({
      runLedger: new AgentRunLedger(createFileRunLedgerPort(path)),
      adapters: { [runtime]: { runtime, query: async (_input: AgentRuntimeQuery, callbacks: AgentRuntimeCallbacks) => { calls++; await callbacks.onMessage?.({ type: 'assistant', uuid: 'answer', message: { content: [{ type: 'text', text: '完成' }] } }); return { status: 'completed' } } } },
      ports: { sessions: { getMeta: () => undefined, updateMeta() {}, appendMessages: (_id, next) => { messages.push(...next) } } },
    })
    const input = { sessionId: 'logical-session', runtime, prompt: '执行任务', context: { trigger, messageAuthor: { type: 'user' as const } }, persistedUserMessage: { type: 'user', uuid: 'original', message: { content: [{ type: 'text', text: '定时正文' }] } } as SDKMessage }
    if (runtime === 'claude') {
      await expect(host().run(input).promise).rejects.toMatchObject({ code: 'AGENT_EXECUTION_REJECTED' })
      expect(calls).toBe(0)
      expect(messages).toHaveLength(0)
      expect(new AgentRunLedger(createFileRunLedgerPort(path)).list()).toHaveLength(0)
      return
    }
    expect(await host().run(input).promise).toEqual({ status: 'completed' })
    expect(await host().run(input).promise).toEqual({ status: 'completed' })
    expect(calls).toBe(1)
    expect(messages[0]).toMatchObject({ type: 'system', subtype: 'task_trigger', _provenance: { author: { type: 'automation' } } })
    expect(messages[1]).toMatchObject({ uuid: 'original', _provenance: { author: { type: 'user' } } })
    expect(new AgentRunLedger(createFileRunLedgerPort(path)).list()).toHaveLength(1)
  })

  test('Given one durable trigger When another host reloads Then it reuses the run without replaying work', () => {
    const path = fixture()
    const first = new AgentRunLedger(createFileRunLedgerPort(path))
    const trigger = { schemaVersion: 1 as const, id: 'automation:daily:123', kind: 'automation' as const, actor: { type: 'automation' as const, id: 'daily' }, createdAt: 123 }
    const accepted = first.begin({ trigger, sessionRef: 'logical-session', executorRef: 'local', runtime: 'pi' })
    first.start(accepted.run.id)
    const next = new AgentRunLedger(createFileRunLedgerPort(path))
    expect(next.begin({ trigger, sessionRef: 'logical-session', executorRef: 'local', runtime: 'pi' })).toMatchObject({ deduplicated: true, run: { id: accepted.run.id } })
    next.reconcileInterrupted()
    // 端口缓存后同进程内的旧实例看不到另一实例的写入；用新端口重读磁盘验证持久事实。
    expect(new AgentRunLedger(createFileRunLedgerPort(path)).get(accepted.run.id)).toMatchObject({ status: 'failed' })
    expect(JSON.parse(readFileSync(path, 'utf8')).schemaVersion).toBe(1)
  })

  test('Given corrupt or unknown persisted data When loading Then it fails closed instead of returning an empty ledger', () => {
    const path = fixture()
    // 每个损坏样本都用新的端口实例读取：缓存命中不会掩盖磁盘上的损坏。
    createFileRunLedgerPort(path).save({ schemaVersion: 1, triggers: [], runs: [], events: [] })
    writeFileSync(path, '{interrupted')
    expect(() => createFileRunLedgerPort(path).load()).toThrow()
    writeFileSync(path, JSON.stringify({ schemaVersion: 99, triggers: [], runs: [], events: [] }))
    expect(() => createFileRunLedgerPort(path).load()).toThrow()
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, triggers: [], runs: [{}], events: [] }))
    expect(() => createFileRunLedgerPort(path).load()).toThrow()
  })

  test('Given 已有持久化文件 When 同一端口多次 load Then 只读盘一次', () => {
    const path = fixture()
    const seed = createFileRunLedgerPort(path)
    const snapshot = { schemaVersion: 1 as const, triggers: [], runs: [], events: [] }
    seed.save(snapshot)
    // 每次 load 都新建端口：验证的是单个端口实例内的缓存，而非跨实例共享。
    const port = createFileRunLedgerPort(path)
    const first = countDiskReads(() => port.load())
    const second = countDiskReads(() => port.load())
    const third = countDiskReads(() => port.load())
    expect(first.reads).toBe(1)
    expect(second.reads).toBe(0)
    expect(third.reads).toBe(0)
    expect(second.result).toEqual(snapshot)
    expect(third.result).toBe(second.result)
  })

  test('Given 文件被外部改写 When 端口已有缓存 Then 通过文件签名重读并看到新内容', () => {
    const path = fixture()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, triggers: [], runs: [], events: [] }))
    const port = createFileRunLedgerPort(path)
    expect(port.load().runs).toHaveLength(0)
    const changed: RunLedgerSnapshot = {
      schemaVersion: 1,
      triggers: [{ schemaVersion: 1, id: 't1', kind: 'user_message', actor: { type: 'user' }, createdAt: 1 }],
      runs: [{ schemaVersion: 1, id: 'r1', triggerId: 't1', executorRef: 'e', runtime: 'pi', status: 'queued', createdAt: 1 }],
      events: [],
    }
    writeFileSync(path, JSON.stringify(changed))
    const again = countDiskReads(() => port.load())
    expect(again.reads).toBe(1)
    expect(again.result.runs).toHaveLength(1)
  })

  test('给定文件被同进程另一端口写入，原端口缓存不陈旧', () => {
    const path = fixture()
    const reader = createFileRunLedgerPort(path)
    expect(reader.load().runs).toHaveLength(0)
    const writer = new AgentRunLedger(createFileRunLedgerPort(path))
    const run = writer.begin({ trigger: { schemaVersion: 1 as const, id: 'cross', kind: 'user_message' as const, actor: { type: 'user' as const }, createdAt: 1 }, executorRef: 'agent', runtime: 'pi' }).run
    // writer 的整文件原子替换改变签名，reader 端口应重读并看到同一 Run，而不是缓存里的旧空快照。
    expect(reader.load().runs.map(candidate => candidate.id)).toEqual([run.id])
  })

  test('Given 缺失文件 When 首次 load Then 不读盘直接返回空快照并缓存为空', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path)
    const first = countDiskReads(() => port.load())
    const second = countDiskReads(() => port.load())
    expect(first.reads).toBe(0)
    expect(second.reads).toBe(0)
    expect(first.result).toEqual({ schemaVersion: 1, triggers: [], runs: [], events: [] })
    expect(second.result).toBe(first.result)
  })

  test('Given 保存新快照 When save 完成 Then 缓存更新为刚保存的快照且后续 read/load 不读盘', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path)
    port.load()
    const saved = { schemaVersion: 1 as const, triggers: [], runs: [], events: [] }
    port.save(saved)
    const after = countDiskReads(() => port.load())
    expect(after.reads).toBe(0)
    expect(after.result).toBe(saved)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(saved)
  })

  test('Given 缓存驻留的 AgentRunLedger When 多次读取与写入 Then 不再重读盘且写入仍落盘', () => {
    const path = fixture()
    const ledger = new AgentRunLedger(createFileRunLedgerPort(path))
    const trigger = { schemaVersion: 1 as const, id: 'once', kind: 'user_message' as const, actor: { type: 'user' as const }, createdAt: 1 }
    const first = countDiskReads(() => ledger.begin({ trigger, executorRef: 'agent', runtime: 'pi' }))
    ledger.start(first.result.run.id)
    ledger.finish(first.result.run.id, { status: 'completed' })
    ledger.get(first.result.run.id)
    const after = countDiskReads(() => ledger.list())
    // 缺失文件起步：首次不读盘；后续窗口内多次读写都命中缓存，0 次 readFileSync。
    expect(first.reads).toBe(0)
    expect(after.reads).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8')).runs).toHaveLength(1)
  })

  test('Given 非法快照 When save Then 抛错且不污染缓存', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path)
    const committed = { schemaVersion: 1 as const, triggers: [], runs: [], events: [] }
    port.save(committed)
    expect(() => port.save({ schemaVersion: 1, triggers: [], runs: [{}], events: [] } as never)).toThrow()
    expect(port.load()).toEqual(committed)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(committed)
  })

  test('Given a failed write When committing Then the last committed ledger remains readable', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path)
    const committed = { schemaVersion: 1 as const, triggers: [], runs: [], events: [] }
    port.save(committed)
    expect(() => port.save({ ...committed, schemaVersion: 99 } as never)).toThrow()
    expect(port.load()).toEqual(committed)
  })
})

describe('Run ledger 裁剪与归档（P0-5c）', () => {
  const trigger = (id: string) => ({ schemaVersion: 1 as const, id, kind: 'user_message' as const, actor: { type: 'user' as const }, createdAt: 1 })
  const run = (id: string, status: 'completed' | 'failed' | 'stopped' | 'queued' | 'running' | 'waiting', createdAt: number, finishedAt?: number) => ({
    schemaVersion: 1 as const, id, triggerId: `trigger-${id}`, executorRef: 'agent', runtime: 'pi', status, createdAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  })
  const event = (id: string, runId: string, at: number) => ({ schemaVersion: 1 as const, id, runId, type: 'queued', at })

  function snapshot(runs: ReturnType<typeof run>[], events: ReturnType<typeof event>[]): RunLedgerSnapshot {
    return { schemaVersion: 1, triggers: runs.map((item) => trigger(item.triggerId)), runs, events }
  }
  function archiveRecords(path: string): { kind: string; snapshotId: string; run?: { id: string }; event?: { id: string; runId: string }; trigger?: { id: string } }[] {
    const raw = readFileSync(`${path}.archive.jsonl`, 'utf8').trim()
    return raw.length === 0 ? [] : raw.split('\n').map((line) => JSON.parse(line))
  }

  test('Given 超过 maxRuns 的终态运行 When 保存 Then 旧记录进归档 JSONL 且主文件变小并通过严格校验', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path, { retention: { maxRuns: 2, now: 1_000 } })
    const many = Array.from({ length: 6 }, (_, index) => run(`r${index}`, 'completed', index + 1, index + 1))
    const events = many.map((item) => event(`e-${item.id}`, item.id, item.createdAt))
    port.save(snapshot(many, events))
    const archived = archiveRecords(path)
    // 归档按 JSONL 逐行记录，kind 区分 run/event/trigger，snapshotId 同批一致。
    expect(archived.filter((item) => item.kind === 'run').map((item) => item.run?.id)).toEqual(['r0', 'r1', 'r2', 'r3'])
    expect(new Set(archived.map((item) => item.snapshotId)).size).toBe(1)
    const kept = JSON.parse(readFileSync(path, 'utf8')) as RunLedgerSnapshot
    expect(kept.runs.map((item) => item.id)).toEqual(['r4', 'r5'])
    // 主快照引用完整：每个 event 的 runId 都属于某个保留 run；trigger 也在。
    expect(kept.events.every((item) => kept.runs.some((candidate) => candidate.id === item.runId))).toBe(true)
    expect(kept.triggers.map((item) => item.id)).toEqual(['trigger-r4', 'trigger-r5'])
    // 归档自身引用完整：归档里的 event 指向归档 run，trigger 也在归档中。
    const archivedRuns = archived.filter((item) => item.kind === 'run').map((item) => item.run?.id)
    const archivedEvents = archived.filter((item) => item.kind === 'event')
    expect(archivedEvents.every((item) => archivedRuns.includes(item.event?.runId))).toBe(true)
    expect(archived.filter((item) => item.kind === 'trigger').map((item) => item.trigger?.id)).toEqual(['trigger-r0', 'trigger-r1', 'trigger-r2', 'trigger-r3'])
    // 主文件变小：只保留 2 条 run。
    expect(kept.runs).toHaveLength(2)
  })

  test('Given 非终态 run When 裁剪 Then running/waiting/queued 永不丢失，即使没有终态可归档', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path, { retention: { maxRuns: 1, maxAgeMs: 1, now: 1_000_000 } })
    const live = [run('running', 'running', 1), run('waiting', 'waiting', 2), run('queued', 'queued', 3)]
    port.save(snapshot(live, live.map((item) => event(`e-${item.id}`, item.id, item.createdAt))))
    const kept = JSON.parse(readFileSync(path, 'utf8')) as RunLedgerSnapshot
    expect(kept.runs.map((item) => item.id)).toEqual(['running', 'waiting', 'queued'])
    // 无终态可归档时不产生归档文件。
    expect(() => readFileSync(`${path}.archive.jsonl`, 'utf8')).toThrow()
  })

  test('Given 归档写入失败 When 保存 Then 主文件保持裁剪前快照，不丢数据', () => {
    const path = fixture()
    const base = snapshot([run('a', 'completed', 1, 2), run('b', 'completed', 3, 4)], [event('e-a', 'a', 2), event('e-b', 'b', 4)])
    // 先正常保存（不裁剪）。
    createFileRunLedgerPort(path).save(base)
    const failing = createFileRunLedgerPort(path, {
      retention: { maxRuns: 1, now: 100 },
      archive: { archive: () => { throw new Error('磁盘满了') } },
    })
    const next = snapshot(
      [...base.runs, run('c', 'completed', 5, 6)],
      [...base.events, event('e-c', 'c', 6)],
    )
    expect(() => failing.save(next)).toThrow('磁盘满了')
    // 主文件仍是裁剪前快照（不回滚到空、不裁剪）。
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as RunLedgerSnapshot
    expect(onDisk.runs.map((item) => item.id)).toEqual(['a', 'b', 'c'])
    // 归档文件不存在（写入失败未产生半成品）。
    expect(() => readFileSync(`${path}.archive.jsonl`, 'utf8')).toThrow()
  })

  test('Given 已裁剪并归档 When load/reconcileInterrupted Then 归档记录不会被带回主快照', () => {
    const path = fixture()
    const ledger = new AgentRunLedger(createFileRunLedgerPort(path, { retention: { maxRuns: 1, now: 100 } }))
    const begin = (id: string) => ledger.begin({ id, trigger: trigger(`trigger-${id}`), executorRef: 'agent', runtime: 'pi' }).run
    for (const id of ['a', 'b', 'c']) { begin(id); ledger.start(id); ledger.finish(id, { status: 'completed' }) }
    expect(ledger.list().map((item) => item.id)).toEqual(['c'])
    // 新实例从磁盘重读：归档的 a/b 不回带。
    const reloaded = new AgentRunLedger(createFileRunLedgerPort(path))
    expect(reloaded.list().map((item) => item.id)).toEqual(['c'])
    expect(reloaded.get('a')).toBeUndefined()
    expect(reloaded.findByTrigger('trigger-a')).toBeUndefined()
    reloaded.reconcileInterrupted()
    expect(reloaded.list().map((item) => item.id)).toEqual(['c'])
    expect(reloaded.list().some((item) => item.id === 'a')).toBe(false)
  })

  test('Given 旧记录已归档 When 再次保存 Then 不会重复归档同一 run（主快照已被裁剪，归档只含一次）', () => {
    const path = fixture()
    const port = createFileRunLedgerPort(path, { retention: { maxRuns: 2, now: 100 } })
    const initial = snapshot([run('a', 'completed', 1, 2), run('b', 'completed', 3, 4), run('c', 'completed', 5, 6)], [event('e-c', 'c', 6), event('e-a', 'a', 2), event('e-b', 'b', 4)])
    port.save(initial)
    expect(archiveRecords(path).filter((item) => item.kind === 'run').map((item) => item.run?.id)).toEqual(['a'])
    // 再保存同一保留集合：没有可归档记录，不再追加归档。
    const kept = port.load()
    port.save(kept)
    expect(archiveRecords(path).filter((item) => item.kind === 'run').map((item) => item.run?.id)).toEqual(['a'])
    // 再新增一条：b 是新的最旧终态，进归档。
    port.save({
      ...kept,
      triggers: [...kept.triggers, trigger('trigger-d')],
      runs: [...kept.runs, run('d', 'completed', 7, 8)],
      events: [...kept.events, event('e-d', 'd', 8)],
    })
    expect(archiveRecords(path).filter((item) => item.kind === 'run').map((item) => item.run?.id)).toEqual(['a', 'b'])
  })
})
