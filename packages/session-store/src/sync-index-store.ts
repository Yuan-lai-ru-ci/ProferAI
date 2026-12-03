import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { AgentSessionMeta } from '@profer/shared'
import { normalizeSessionIndexData } from '@profer/session-core'
import type { AgentSessionsIndex, SyncSessionIndexStore } from './contracts'
import {
  isPiStateFile,
  mergeSessionIndex,
  resolvePiStatePath,
  splitSessionIndex,
  type PiStateFile,
} from './pi-state-split'
import { notifySessionStoreWrite, type SessionStoreWriteObserver } from './write-observer'

const nowMs = (): number => globalThis.performance.now()

interface FileSignature {
  mtimeMs: number
  size: number
}

/** 上一次写盘时各会话 Pi 字段的对象引用，用于判断独立文件是否真的需要重写。 */
type PiReferenceSnapshot = Map<string, { entryBindings?: unknown; fileCheckpoints?: unknown }>

/** 无效索引不能降级为空列表，否则下一次创建会话会覆盖已有历史。 */
function isSessionIndex(value: unknown): value is AgentSessionsIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<AgentSessionsIndex>
  if (!Array.isArray(candidate.sessions)) return false
  if (candidate.version !== undefined && (typeof candidate.version !== 'number' || !Number.isFinite(candidate.version))) return false
  const ids = new Set<string>()
  for (const session of candidate.sessions) {
    if (!session || typeof session !== 'object' || typeof session.id !== 'string' || !session.id.trim() || ids.has(session.id)) return false
    ids.add(session.id)
  }
  return true
}

export interface SyncSessionIndexStoreOptions {
  readOnly?: () => boolean
  onWrite?: SessionStoreWriteObserver
  /**
   * immediate=每次 write 立即落盘（默认；桌面只读与既有测试语义不变）。
   * coalesced=窗口内只落盘一次，热路径只更新内存；结构性变更由调用方先 flushSync。
   */
  writeMode?: 'immediate' | 'coalesced'
  /** coalesced 合并窗口，默认 400ms；定时器 unref，不阻止进程退出。 */
  flushDelayMs?: number
  /**
   * Pi 状态旁路文件（会话多时可达几十 MB）的最小落盘间隔，默认 0 = 不节流。
   *
   * 桌面端索引文件里有上千会话的 entryBindings，热路径每次元数据更新都会重写整个
   * pi-state；间隔内的写只更新内存，到期补一次，`flushSync()` 始终强制落盘。
   */
  piStateMinIntervalMs?: number
  /** 索引成功落盘后的物化回调（项目镜像等派生物）；失败只记录，不回滚已落盘索引。 */
  onFlushed?: (index: AgentSessionsIndex) => void
}

export function createSyncSessionIndexStore(getPath: () => string, options: SyncSessionIndexStoreOptions = {}): SyncSessionIndexStore {
  const writeMode = options.writeMode ?? 'immediate'
  const flushDelayMs = Math.max(1, options.flushDelayMs ?? 400)
  const piStateMinIntervalMs = Math.max(0, options.piStateMinIntervalMs ?? 0)
  /** 合并写失败后的重试间隔：指数退避，避免 ENOSPC/权限故障时每 400ms 敲盘刷日志。 */
  const MAX_FLUSH_RETRY_DELAY_MS = 30_000
  let retryDelayMs = flushDelayMs
  let dirty = false
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let cache: {
    data: AgentSessionsIndex
    indexSignature: FileSignature | null
    piSignature: FileSignature | null
  } | null = null
  let piReferences: PiReferenceSnapshot | null = null
  /** 上次真正写入 pi-state 的时间；0 表示尚未写过，首次必须落盘。 */
  let lastPiStateWriteAt = 0
  let piStateTimer: ReturnType<typeof setTimeout> | undefined

  const getPiStatePath = (): string => resolvePiStatePath(getPath())

  const statSignature = (filePath: string): FileSignature | null => {
    try {
      const info = statSync(filePath)
      return { mtimeMs: info.mtimeMs, size: info.size }
    } catch {
      return null
    }
  }

  const signatureEquals = (a: FileSignature | null, b: FileSignature | null): boolean => {
    if (a === null || b === null) return a === b
    return a.mtimeMs === b.mtimeMs && a.size === b.size
  }

  const cacheIndex = (data: AgentSessionsIndex): void => {
    cache = {
      data,
      indexSignature: statSignature(getPath()),
      piSignature: statSignature(getPiStatePath()),
    }
  }

  const writeAtomic = (filePath: string, data: unknown, skipBackup = false, kind: 'session-index' | 'session-index-recover' = 'session-index'): void => {
    const started = nowMs()
    const directory = dirname(filePath)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    let backupBytes = 0
    if (!skipBackup && existsSync(filePath)) {
      try { backupBytes = statSync(filePath).size; copyFileSync(filePath, `${filePath}.bak`) } catch { backupBytes = 0 }
    }
    const json = JSON.stringify(data, null, 2)
    const tempPath = skipBackup ? `${filePath}.recover-${randomUUID()}` : `${filePath}.tmp`
    writeFileSync(tempPath, json, 'utf8')
    renameSync(tempPath, filePath)
    notifySessionStoreWrite(options.onWrite, { kind, bytes: Buffer.byteLength(json, 'utf8') + backupBytes, files: backupBytes > 0 ? 2 : 1, ms: nowMs() - started })
  }

  /** Pi 状态文件体积大且更新频率低：用紧凑 JSON，并在替换前留一份 .bak 兜底。 */
  const writePiState = (pi: PiStateFile): void => {
    const started = nowMs()
    const filePath = getPiStatePath()
    const directory = dirname(filePath)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    let backupBytes = 0
    if (existsSync(filePath)) {
      try { backupBytes = statSync(filePath).size; copyFileSync(filePath, `${filePath}.bak`) } catch { backupBytes = 0 }
    }
    const tempPath = `${filePath}.tmp`
    const json = JSON.stringify(pi)
    writeFileSync(tempPath, json, 'utf8')
    renameSync(tempPath, filePath)
    notifySessionStoreWrite(options.onWrite, { kind: 'pi-state', bytes: Buffer.byteLength(json, 'utf8') + backupBytes, files: backupBytes > 0 ? 2 : 1, ms: nowMs() - started })
  }

  const readSafe = (): AgentSessionsIndex | null => {
    const filePath = getPath()
    let foundIndex = false
    for (const candidate of [filePath, `${filePath}.tmp`, `${filePath}.bak`]) {
      if (!existsSync(candidate)) continue
      foundIndex = true
      let parsed: unknown
      try {
        const raw = readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '')
        parsed = JSON.parse(raw)
      } catch {
        // 保留损坏文件供恢复，不让它遮住后续有效备份。
        continue
      }
      if (!isSessionIndex(parsed)) continue
      if (candidate !== filePath && !options.readOnly?.()) writeAtomic(filePath, parsed, true, 'session-index-recover')
      return parsed
    }
    if (foundIndex) throw new Error(`Agent 会话索引损坏且无可用备份，已阻止覆盖，请先恢复: ${filePath}`)
    const piPath = getPiStatePath()
    const sessionsDir = join(dirname(filePath), 'agent-sessions')
    const hasMessages = existsSync(sessionsDir) && readdirSync(sessionsDir).some(name => name.endsWith('.jsonl'))
    if (hasMessages || [piPath, `${piPath}.tmp`, `${piPath}.bak`].some(path => existsSync(path))) {
      throw new Error(`Agent 会话索引缺失，但历史数据仍存在，已阻止覆盖，请恢复索引: ${filePath}`)
    }
    return null
  }

  const readPiStateSafe = (): PiStateFile | null => {
    const filePath = getPiStatePath()
    for (const candidate of [filePath, `${filePath}.tmp`, `${filePath}.bak`]) {
      if (!existsSync(candidate)) continue
      try {
        const raw = readFileSync(candidate, 'utf8')
        if (!raw.trim()) continue
        const parsed = JSON.parse(raw) as unknown
        if (!isPiStateFile(parsed)) continue
        return parsed
      } catch {
        // 尝试下一个恢复候选。
      }
    }
    return null
  }

  const snapshotPiReferences = (index: AgentSessionsIndex): PiReferenceSnapshot => {
    const snapshot: PiReferenceSnapshot = new Map()
    for (const session of index.sessions) {
      if (session.piEntryBindings === undefined && session.piFileCheckpoints === undefined) continue
      snapshot.set(session.id, {
        entryBindings: session.piEntryBindings,
        fileCheckpoints: session.piFileCheckpoints,
      })
    }
    return snapshot
  }

  /**
   * 判断 Pi 状态文件是否真的需要重写。
   *
   * 会话更新走 `{ ...existing, ...updates }`，未触碰的字段保持同一引用；因此引用
   * 全部相等且条目数不变时可以安全跳过 17MB 的序列化与写盘。
   */
  const piStateChanged = (index: AgentSessionsIndex): boolean => {
    if (!piReferences) return true
    for (const session of index.sessions) {
      const hasPi = session.piEntryBindings !== undefined || session.piFileCheckpoints !== undefined
      if (!hasPi) continue
      const previous = piReferences.get(session.id)
      if (
        !previous
        || previous.entryBindings !== session.piEntryBindings
        || previous.fileCheckpoints !== session.piFileCheckpoints
      ) {
        return true
      }
    }
    // 只减不增（删除会话）时不重写 17MB 状态文件：留下的孤儿条目无害
    // （mergeSessionIndex 只合并仍存在的会话），留到下一次真实变更时一起压缩。
    return false
  }

  const read = (): AgentSessionsIndex => {
    const filePath = getPath()
    // 合并窗口内以内存为准：磁盘签名变化（或尚未首次落盘）不能丢弃未落盘的更新。
    if (dirty && cache) return cache.data
    if (cache) {
      const indexSignature = statSignature(filePath)
      const piSignature = statSignature(getPiStatePath())
      if (
        signatureEquals(indexSignature, cache.indexSignature)
        && signatureEquals(piSignature, cache.piSignature)
      ) {
        return cache.data
      }
    }

    const normalized = normalizeSessionIndexData(readSafe())
    const light = normalized.index
    // 旧格式迁移：索引里仍带 Pi 大字段时抽到独立文件，并从索引剔除。
    const { light: stripped, pi } = splitSessionIndex(light)
    const needsSplit = stripped !== light
    if (needsSplit && !options.readOnly?.()) {
      try {
        // 顺序关键：先写旁路状态，再剥索引。
        // 反过来的话，第二步失败（ENOSPC/EACCES）会留下「索引已无 Pi 字段、状态文件不存在」
        // 的永久丢数据状态（needsSplit 下次判定为 false，不再重试）。
        writePiState(pi)
        // 首次迁移时 writeAtomic 会把含全量数据的旧索引留到 .bak，作为兜底备份。
        writeAtomic(filePath, stripped)
      } catch {
        // 迁移失败不阻断读取：本次仍返回合并后的完整对象，下次读取再重试。
      }
    }

    const merged = mergeSessionIndex(stripped, needsSplit ? pi : readPiStateSafe())
    piReferences = snapshotPiReferences(merged)
    cacheIndex(merged)
    return merged
  }

  const persist = (index: AgentSessionsIndex, forcePi: boolean): void => {
    const { light, pi } = splitSessionIndex(index)
    const piChanged = piStateChanged(index)
    const now = Date.now()
    // Pi 旁路文件可能几十 MB：只有首次、到期或 flushSync（结构性变更/退出）才重写。
    const piDue = piChanged && (forcePi || piStateMinIntervalMs === 0
      || lastPiStateWriteAt === 0 || now - lastPiStateWriteAt >= piStateMinIntervalMs)
    // 先写旁路状态、再写索引：任一步失败都不会出现「索引已更新、状态没写」的单向丢失。
    // 反过来（先索引后状态）在多 store 实例交错时会让旧状态覆盖新状态。
    if (piDue) {
      writePiState(pi)
      lastPiStateWriteAt = now
      piReferences = snapshotPiReferences(index)
    }
    writeAtomic(getPath(), light)
    cacheIndex(index)
    // 被节流的 Pi 状态在窗口到期后补一次：否则没有后续写入时会永远停在旧状态。
    if (piChanged && !piDue) schedulePiStateFlush(piStateMinIntervalMs - (now - lastPiStateWriteAt))
  }

  const schedulePiStateFlush = (delayMs: number): void => {
    if (piStateTimer || delayMs <= 0) return
    piStateTimer = setTimeout(() => {
      piStateTimer = undefined
      const data = cache?.data
      if (!data) return
      try {
        // 只补 Pi 旁路文件；索引已在节流窗口内写过，不必重写。
        const { pi } = splitSessionIndex(data)
        writePiState(pi)
        lastPiStateWriteAt = Date.now()
        piReferences = snapshotPiReferences(data)
        cacheIndex(data)
      } catch (error) {
        console.error('[session-store] Pi 状态延迟落盘失败：', error)
      }
    }, delayMs)
    ;(piStateTimer as { unref?: () => void }).unref?.()
  }

  const flushInternal = (forcePi: boolean): void => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
    if (!dirty) return
    const data = cache?.data
    if (!data) { dirty = false; return }
    dirty = false
    try { persist(data, forcePi) }
    catch (error) {
      dirty = true
      // 持续失败时指数退避（下次 scheduleFlush 使用 retryDelayMs）；成功后复位。
      retryDelayMs = Math.min(Math.max(retryDelayMs * 2, flushDelayMs), MAX_FLUSH_RETRY_DELAY_MS)
      // 结构性写入触发的 flushSync 失败后没有定时器兜底；补一个，避免无人再写时永远不落盘。
      if (writeMode === 'coalesced' && !flushTimer) scheduleFlush()
      throw new Error('写入 Agent 会话索引失败', { cause: error })
    }
    retryDelayMs = flushDelayMs
    // 物化失败不回滚权威索引：派生物下一次 flush 会按最新索引重建。
    try { options.onFlushed?.(data) } catch (error) { console.error('[session-store] 物化回调失败：', error) }
  }

  /** 显式落盘：结构性变更 / 退出前调用，Pi 旁路文件也强制写。 */
  const flushSync = (): void => flushInternal(true)

  const scheduleFlush = (): void => {
    dirty = true
    if (writeMode !== 'coalesced' || flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      try { flushInternal(false) }
      catch (error) {
        // flushInternal 已按失败翻倍 retryDelayMs、保留 dirty；这里只负责下一窗口继续重试。
        console.error('[session-store] 合并写盘失败，稍后重试：', error)
        scheduleFlush()
      }
    }, retryDelayMs)
    ;(flushTimer as { unref?: () => void }).unref?.()
  }

  const write = (index: AgentSessionsIndex): void => {
    if (options.readOnly?.()) throw new Error('会话索引由Core管理，桌面不能写入')
    if (!isSessionIndex(index)) throw new Error('Agent 会话索引格式无效，已阻止写入')
    // 直接 write 和读后外部损坏都必须经过磁盘校验；合并窗口内以内存为准，不重复解析索引。
    if (!dirty && (!cache || !cache.indexSignature
      || !signatureEquals(statSignature(getPath()), cache.indexSignature)
      || !signatureEquals(statSignature(getPiStatePath()), cache.piSignature))) {
      readSafe()
    }
    if (writeMode === 'coalesced') {
      // 热路径只更新内存与磁盘签名快照；JSON 序列化与写盘推迟到合并窗口。
      cache = { data: index, indexSignature: statSignature(getPath()), piSignature: statSignature(getPiStatePath()) }
      scheduleFlush()
      return
    }
    try { persist(index, false) }
    catch (error) {
      cache = null
      throw new Error('写入 Agent 会话索引失败', { cause: error })
    }
  }

  return {
    read,
    write,
    flushSync,
    list: (includeArchived = false) => read().sessions
      .filter((session) => includeArchived || !session.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt),
    countArchived: () => read().sessions.filter((session) => session.archived && !session.draft).length,
    get: (sessionId) => read().sessions.find((session) => session.id === sessionId),
  }
}

export type { AgentSessionMeta }
