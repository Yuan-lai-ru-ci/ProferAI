import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRunLedger, type RunLedgerSnapshot } from '@profer/agent-runtime'
import { createFileRunLedgerPort } from '@profer/session-store'
import { createDesktopRunLedger, flushDesktopRunLedger } from './agent-run-ledger-host'

const directories: string[] = []
const path = () => { const directory = mkdtempSync(join(tmpdir(), 'profer-run-host-')); directories.push(directory); return join(directory, 'runs.json') }
const trigger = (id: string) => ({ schemaVersion: 1 as const, id, kind: 'user_message' as const, actor: { type: 'user' as const }, createdAt: 1 })
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const persisted = (file: string): RunLedgerSnapshot => JSON.parse(readFileSync(file, 'utf8')) as RunLedgerSnapshot
/** 立即写盘模式：聚焦初始化语义，不受合并窗口影响。 */
const instantHost = (file: string) => createDesktopRunLedger(() => file, { flushIntervalMs: 0 })
afterEach(() => {
  // 先冲刷待写快照（写到仍存在的临时目录），再删目录；避免用例结束后定时器或后续 flush 写到已删除路径。
  flushDesktopRunLedger()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('桌面共享 Run 账本', () => {
  test('Given 上进程的运行与排队记录 When 首次初始化 Then 只结束中断运行且不重放排队', () => {
    const file = path()
    const old = new AgentRunLedger(createFileRunLedgerPort(file))
    const running = old.begin({ trigger: trigger('running'), runtime: 'pi', executorRef: 's' }).run
    old.start(running.id)
    const queued = old.begin({ trigger: trigger('queued'), runtime: 'claude', executorRef: 'q' }).run
    const host = instantHost(file)
    host.initialize()
    expect(host.ledger.get(running.id)).toMatchObject({ status: 'failed' })
    expect(host.ledger.get(queued.id)?.status).toBe('queued')
    expect(host.ledger.get(queued.id)?.startedAt).toBeUndefined()
    const next = host.ledger.begin({ trigger: trigger('next'), runtime: 'pi', executorRef: 'n' }).run
    host.ledger.start(next.id)
    host.initialize()
    expect(host.ledger.get(next.id)?.status).toBe('running')
  })
  test('Given 损坏文件 When 初始化及后续执行 Then 持续失败关闭并保留文件', () => {
    const file = path()
    writeFileSync(file, '{broken')
    const host = instantHost(file)
    expect(() => host.initialize()).toThrow()
    expect(() => host.ledger.begin({ trigger: trigger('new'), runtime: 'pi', executorRef: 's' })).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('{broken')
  })

  test('Given 合并窗口内的多次写入 When 窗口未到 Then 不写盘，窗口到时合并为一次写盘', async () => {
    const file = path()
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 30 })
    host.initialize()
    const run = host.ledger.begin({ trigger: trigger('coalesced'), runtime: 'pi', executorRef: 's' }).run
    host.ledger.start(run.id)
    host.ledger.finish(run.id, { status: 'completed' })
    // 内存快照已是最新终态，磁盘尚未写（节流窗口内）。
    expect(host.ledger.get(run.id)).toMatchObject({ status: 'completed' })
    expect(() => readFileSync(file, 'utf8')).toThrow()
    await wait(80)
    // 三次 save 合并为一次整文件写盘：文件内容直接是最终快照。
    expect(persisted(file).runs).toHaveLength(1)
    expect(persisted(file).runs[0]).toMatchObject({ id: run.id, status: 'completed' })
    expect(persisted(file).events.map((event) => event.type)).toEqual(['queued', 'started', 'completed'])
  })

  test('Given 节流窗口内已有待写快照 When 调用 flushDesktopRunLedger Then 同步落盘且不丢终态', () => {
    const file = path()
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 5_000 })
    host.initialize()
    const run = host.ledger.begin({ trigger: trigger('exit'), runtime: 'claude', executorRef: 's' }).run
    host.ledger.start(run.id)
    host.ledger.finish(run.id, { status: 'failed', error: '退出前失败' })
    expect(() => readFileSync(file, 'utf8')).toThrow()
    flushDesktopRunLedger()
    // flush 是同步的：调用返回后磁盘已是最新终态，不依赖定时器。
    expect(persisted(file).runs.find(candidate => candidate.id === run.id)).toMatchObject({ status: 'failed', failureReason: '退出前失败' })
    // 已无待写内容时再次 flush 是 no-op。
    expect(() => flushDesktopRunLedger()).not.toThrow()
  })

  test('Given 未显式注册的桌面账本 When 调用 flushDesktopRunLedger Then 默认自注册也能同步落盘', () => {
    const file = path()
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 5_000 })
    host.initialize()
    const run = host.ledger.begin({ trigger: trigger('auto-registered'), runtime: 'pi', executorRef: 's' }).run
    host.ledger.start(run.id)
    expect(() => readFileSync(file, 'utf8')).toThrow()
    // 未调用任何注册 API：创建即注册，退出 flush 必须覆盖到。
    flushDesktopRunLedger()
    expect(persisted(file).runs[0]).toMatchObject({ id: run.id, status: 'running' })
  })

  test('Given 文件端口已缓存 When 宿主多次读写 Then 初始化后不再读盘且写盘只覆盖整份快照', () => {
    const file = path()
    const seed = new AgentRunLedger(createFileRunLedgerPort(file))
    const existing = seed.begin({ trigger: trigger('existing'), runtime: 'pi', executorRef: 's' }).run
    seed.start(existing.id)
    seed.finish(existing.id, { status: 'completed' })
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 0 })
    host.initialize()
    expect(host.ledger.get(existing.id)).toMatchObject({ status: 'completed' })
    const next = host.ledger.begin({ trigger: trigger('next'), runtime: 'claude', executorRef: 'n' }).run
    host.ledger.start(next.id)
    host.ledger.finish(next.id, { status: 'completed' })
    expect(host.ledger.list()).toHaveLength(2)
    // 缓存命中后磁盘即被整份快照覆盖：两次运行都持久化，无重复写入。
    expect(persisted(file).runs.map(run => run.id).sort()).toEqual([existing.id, next.id].sort())
    expect(persisted(file).events.filter(event => event.type === 'completed')).toHaveLength(2)
  })

  test('Given 即时模式 When 保存 Then 每次写入立即落盘', () => {
    const file = path()
    const host = instantHost(file)
    host.initialize()
    const run = host.ledger.begin({ trigger: trigger('immediate'), runtime: 'pi', executorRef: 's' }).run
    // 未注册到退出 flush 也已落盘。
    expect(persisted(file).runs[0]).toMatchObject({ id: run.id, status: 'queued' })
  })
})

describe('桌面共享 Run 账本保留裁剪（P0-5c）', () => {
  test('Given 小阈值保留策略 When 多次 begin/start/finish Then 旧的终态记录进归档 JSONL、主文件变小、非终态不丢', () => {
    const file = path()
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 0, retention: { maxRuns: 2, now: 1_000 } })
    host.initialize()
    const finishedIds: string[] = []
    for (let index = 0; index < 5; index++) {
      const run = host.ledger.begin({ trigger: trigger(`t-${index}`), runtime: 'pi', executorRef: 's' }).run
      host.ledger.start(run.id)
      host.ledger.finish(run.id, { status: 'completed' })
      finishedIds.push(run.id)
    }
    // 最后排一条非终态 run：裁剪后仍必须在主快照里。
    const live = host.ledger.begin({ trigger: trigger('live'), runtime: 'pi', executorRef: 's' }).run
    host.ledger.start(live.id)
    const persistedMain = persisted(file)
    // maxRuns=2 只数终态 run：保留最新 2 条终态 + 非终态 live。
    expect(persistedMain.runs.map((run) => run.id)).toEqual([finishedIds[3] as string, finishedIds[4] as string, live.id])
    // 归档文件可读为 JSONL：最旧的 3 条终态 run 及它们的 event 都在归档里，主文件里不再有。
    const archiveLines = readFileSync(`${file}.archive.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { kind: string; run?: { id: string }; event?: { id: string; runId: string } })
    const archivedRunIds = archiveLines.filter((line) => line.kind === 'run').map((line) => line.run?.id)
    expect(archivedRunIds).toEqual(finishedIds.slice(0, 3))
    // 主快照引用完整：所有 event.runId 指向主快照里的 run。
    expect(persistedMain.events.every((event) => persistedMain.runs.some((run) => run.id === event.runId))).toBe(true)
    // 归档的 event 归属归档 run。
    expect(archiveLines.filter((line) => line.kind === 'event').every((line) => archivedRunIds.includes(line.event?.runId))).toBe(true)
    host.ledger.finish(live.id, { status: 'completed' })
  })

  test('Given 默认保留策略 When 刚创建的运行 When 初始化与数次运行 Then 不裁剪任何近期记录', () => {
    const file = path()
    const host = instantHost(file)
    host.initialize()
    for (let index = 0; index < 3; index++) {
      const run = host.ledger.begin({ trigger: trigger(`recent-${index}`), runtime: 'pi', executorRef: 's' }).run
      host.ledger.start(run.id)
      host.ledger.finish(run.id, { status: 'completed' })
    }
    expect(persisted(file).runs).toHaveLength(3)
    expect(() => readFileSync(`${file}.archive.jsonl`, 'utf8')).toThrow()
  })

  test('Given retention: false When 超出限额的旧运行 Then 不裁剪（保留原行为）', () => {
    const file = path()
    const seed = new AgentRunLedger(createFileRunLedgerPort(file))
    for (let index = 0; index < 3; index++) {
      const run = seed.begin({ trigger: trigger(`legacy-${index}`), runtime: 'pi', executorRef: 's' }).run
      seed.start(run.id)
      seed.finish(run.id, { status: 'completed' })
    }
    const host = createDesktopRunLedger(() => file, { flushIntervalMs: 0, retention: false })
    host.initialize()
    expect(host.ledger.list()).toHaveLength(3)
  })
})
