import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import { dirname } from 'node:path'
import type { RunLedgerPort, RunLedgerSnapshot } from '@profer/agent-runtime'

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

/**
 * Node-only 同步原子 adapter；路径由宿主注入，不解释会话或 Provider 身份。
 *
 * 常驻内存缓存（性能 P0-2）：首次 load() 读盘并校验后缓存快照，后续 load() 仅在文件签名
 * （ino/size/mtimeMs）未变时直接返回缓存，跳过 5MB 级 readFileSync + JSON.parse；
 * 文件被其他实例/进程改写（rename 换 inode）时自动重读，避免读到陈旧事实。
 * 缓存按引用返回，调用方（AgentRunLedger.read()）负责 structuredClone；
 * save() 成功落盘后才更新缓存，落盘失败仍保留原快照。
 */
export function createFileRunLedgerPort(path: string): RunLedgerPort {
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
      // 原子替换成功后才更新缓存；签名取新文件的，失败路径保留上一次已提交快照。
      cache.snapshot = snapshot
      cache.signature = fileSignature(path)
    },
  }
}
