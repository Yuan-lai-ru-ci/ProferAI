import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { dirname } from 'node:path'
import {
  computeRunLedgerRetention,
  type RunLedgerArchivePort, type RunLedgerPort, type RunLedgerRetention, type RunLedgerSnapshot,
} from '@profer/agent-runtime'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 损坏日志必须阻止执行；回退为空会丢失去重事实并重复产生副作用。 */
function validateSnapshot(value: unknown): asserts value is RunLedgerSnapshot {
  if (!record(value) || value.schemaVersion !== 1 || !Array.isArray(value.runs) || !Array.isArray(value.triggers) || !Array.isArray(value.events)) {
    throw new Error('Run 日志格式或 schemaVersion 无效')
  }
  const triggers = new Set<string>()
  for (const trigger of value.triggers) {
    if (!record(trigger) || trigger.schemaVersion !== 1 || typeof trigger.id !== 'string' || !trigger.id || triggers.has(trigger.id)
      || !['user_message', 'delegation', 'automation', 'external_request', 'resume'].includes(String(trigger.kind))
      || !record(trigger.actor) || !['user', 'agent', 'automation', 'external', 'system', 'unknown'].includes(String(trigger.actor.type))
      || typeof trigger.createdAt !== 'number' || !Number.isFinite(trigger.createdAt)) {
      throw new Error('Run 日志含无效或重复 Trigger')
    }
    triggers.add(trigger.id)
  }
  const runs = new Set<string>()
  for (const run of value.runs) {
    if (!record(run) || run.schemaVersion !== 1 || typeof run.id !== 'string' || !run.id || runs.has(run.id)
      || typeof run.triggerId !== 'string' || !triggers.has(run.triggerId)
      || typeof run.executorRef !== 'string' || !run.executorRef || typeof run.runtime !== 'string' || !run.runtime
      || !['queued', 'running', 'waiting', 'completed', 'failed', 'stopped'].includes(String(run.status))
      || typeof run.createdAt !== 'number' || !Number.isFinite(run.createdAt)) {
      throw new Error('Run 日志含无效或重复 Run')
    }
    runs.add(run.id)
  }
  for (const event of value.events) {
    if (!record(event) || event.schemaVersion !== 1 || typeof event.id !== 'string' || !event.id
      || typeof event.runId !== 'string' || !runs.has(event.runId) || typeof event.type !== 'string'
      || typeof event.at !== 'number' || !Number.isFinite(event.at)) {
      throw new Error('Run 日志含无效事件')
    }
  }
}

/** 文件身份签名：原子写是 rename 换 inode，跨进程/同进程其他实例的写入都会改变它。 */
interface FileSignature {
  ino: number
  size: number
  mtimeMs: number
}

function fileSignature(path: string): FileSignature | undefined {
  try {
    const stats = nodeFs.statSync(path)
    return { ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function sameSignature(a: FileSignature | undefined, b: FileSignature | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs)
}

/** 整份快照原子写（同目录临时文件 → fsync → rename），不含缓存/裁剪语义；失败时清理临时文件。 */
function writeSnapshotAtomic(path: string, snapshot: RunLedgerSnapshot): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${randomUUID()}.tmp`
  let descriptor: number | undefined
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600)
    writeFileSync(descriptor, `${JSON.stringify(snapshot)}\n`, 'utf8')
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporaryPath, path)
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath)
  }
}

/** 归档文件路径：`<ledgerPath>.archive.jsonl`（性能 P0-5c）。
 * 每行一个 JSON 记录，`kind` 区分 run / event / trigger，`snapshotId` 标识同一次裁剪批次。
 */
export function resolveRunLedgerArchivePath(path: string): string {
  return `${path}.archive.jsonl`
}

export type RunLedgerArchiveRecord =
  | { schemaVersion: 1; kind: 'run'; snapshotId: string; run: RunLedgerSnapshot['runs'][number] }
  | { schemaVersion: 1; kind: 'event'; snapshotId: string; event: RunLedgerSnapshot['events'][number] }
  | { schemaVersion: 1; kind: 'trigger'; snapshotId: string; trigger: RunLedgerSnapshot['triggers'][number] }

/** 把一次裁剪结果序列化为逐行 JSONL（run 在前，event/trigger 在后，便于人读与调试复原）。 */
export function serializeRunLedgerArchiveBatch(records: RunLedgerSnapshot, snapshotId = randomUUID()): string {
  const lines: string[] = []
  for (const run of records.runs) lines.push(JSON.stringify({ schemaVersion: 1, kind: 'run', snapshotId, run } satisfies RunLedgerArchiveRecord))
  for (const event of records.events) lines.push(JSON.stringify({ schemaVersion: 1, kind: 'event', snapshotId, event } satisfies RunLedgerArchiveRecord))
  for (const trigger of records.triggers) lines.push(JSON.stringify({ schemaVersion: 1, kind: 'trigger', snapshotId, trigger } satisfies RunLedgerArchiveRecord))
  return `${lines.join('\n')}\n`
}

/**
 * 归档端口：O_APPEND 追加一批 JSONL 并 fsync。
 * 写失败时尽量把文件截回原长度（半写批次不会留在归档里），并向上抛错让端口回滚主文件。
 */
export function createFileRunLedgerArchivePort(path: string): RunLedgerArchivePort {
  return {
    archive(records) {
      if (records.runs.length === 0 && records.events.length === 0 && records.triggers.length === 0) return
      const archivePath = resolveRunLedgerArchivePath(path)
      mkdirSync(dirname(archivePath), { recursive: true })
      const payload = Buffer.from(serializeRunLedgerArchiveBatch(records), 'utf8')
      const previousSize = existsSync(archivePath) ? nodeFs.statSync(archivePath).size : 0
      let descriptor: number | undefined
      try {
        descriptor = openSync(archivePath, 'a', 0o600)
        writeFileSync(descriptor, payload)
        fsyncSync(descriptor)
        closeSync(descriptor)
        descriptor = undefined
      } catch (error) {
        if (descriptor !== undefined) closeSync(descriptor)
        try { nodeFs.truncateSync(archivePath, previousSize) } catch { /* 截断失败也不裁剪主文件：旧记录仍在主文件 */ }
        throw error
      }
    },
  }
}

export interface FileRunLedgerPortOptions {
  /** 保留策略（性能 P0-5c）：开启后每次 save 先裁剪旧记录，主文件写裁剪后快照，再把归档批次追加到归档文件；归档失败回滚主文件。 */
  retention?: RunLedgerRetention
  /** 裁剪判定时钟（测试注入）；默认 Date.now。 */
  now?: () => number
  /** 归档端口；不提供则使用 createFileRunLedgerArchivePort(path)。 */
  archive?: RunLedgerArchivePort
}

/**
 * Node-only 同步原子 adapter；路径由宿主注入，不解释会话或 Provider 身份。
 *
 * 常驻内存缓存（性能 P0-2）：首次 load() 读盘并校验后缓存快照，后续 load() 仅在文件签名
 * （ino/size/mtimeMs）未变时直接返回缓存，跳过 5MB 级 readFileSync + JSON.parse；
 * 文件被其他实例/进程改写（rename 换 inode）时自动重读，避免读到陈旧事实。
 * 缓存按引用返回，调用方（AgentRunLedger.read()）负责 structuredClone；
 * save() 成功落盘后才更新缓存，落盘失败仍保留原快照。
 *
 * 保留裁剪（性能 P0-5c）：配置 retention 时 save() 先算保留快照并写归档；
 * 归档写失败则不裁剪，主文件保持原样（宁可不裁剪，也不能删了没归档）。
 * load() 永远只读主文件，归档记录不会被带回主快照。
 */
export function createFileRunLedgerPort(path: string, options: FileRunLedgerPortOptions = {}): RunLedgerPort {
  const archive = options.archive ?? createFileRunLedgerArchivePort(path)
  const retention = options.retention !== undefined ? { ...options.retention, archive } : undefined
  const now = options.now ?? (() => Date.now())
  // 用对象字段而非局部变量：避免闭包内对捕获变量的赋值在某些转译下失效。
  const cache: { snapshot: RunLedgerSnapshot | undefined; signature: FileSignature | undefined } = {
    snapshot: undefined,
    signature: undefined,
  }
  return {
    load() {
      const signature = fileSignature(path)
      if (signature === undefined) {
        // 文件不存在（含从未存在过）：复用空快照缓存，不读盘。
        if (cache.snapshot === undefined) cache.snapshot = { schemaVersion: 1, triggers: [], runs: [], events: [] }
        cache.signature = undefined
        return cache.snapshot
      }
      if (cache.snapshot !== undefined && sameSignature(cache.signature, signature)) return cache.snapshot
      const snapshot: unknown = JSON.parse(nodeFs.readFileSync(path, 'utf8'))
      validateSnapshot(snapshot)
      // JSON.parse 产生全新对象，可直接作为缓存，无需二次克隆。
      cache.snapshot = snapshot
      cache.signature = signature
      return snapshot
    },
    save(snapshot) {
      validateSnapshot(snapshot)
      // 裁剪只是算出「保留快照 + 待归档批次」：主文件先用裁剪后的快照原子替换成功，
      // 再追加归档；归档写失败则回滚主文件到原快照（宁可不裁剪，也不能删了没归档）。
      let committed = snapshot
      let archived: RunLedgerSnapshot | undefined
      if (retention !== undefined) {
        const trimmed = computeRunLedgerRetention(snapshot, { ...retention, now: retention.now ?? now() }, { validate: validateSnapshot })
        if (trimmed.archived.runs.length > 0 || trimmed.archived.events.length > 0 || trimmed.archived.triggers.length > 0) {
          archived = trimmed.archived
          committed = trimmed.keep
        }
      }
      writeSnapshotAtomic(path, committed)
      if (archived !== undefined) {
        try {
          archive.archive(archived)
        } catch (error) {
          // 归档失败：把主文件写回裁剪前的快照，保证「主文件仍在 = 数据仍在」；回滚失败时抛出原归档错误并让缓存失效。
          try {
            writeSnapshotAtomic(path, snapshot)
            cache.snapshot = snapshot
            cache.signature = fileSignature(path)
          } catch {
            cache.snapshot = undefined
            cache.signature = undefined
          }
          throw error
        }
      }
      // 原子替换成功（且归档完成）后才更新缓存；签名取新文件的，失败路径保留上一次已提交快照。
      // 裁剪后的 committed 才是新主快照：已归档旧记录不会因缓存回带。
      cache.snapshot = committed
      cache.signature = fileSignature(path)
    },
  }
}
