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
  test.each(['pi', 'claude'] as const)('Given %s 文件端口最小headless装配 When 重建宿主投递同trigger Then 不重复provider且来源已持久化', async runtime => {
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
