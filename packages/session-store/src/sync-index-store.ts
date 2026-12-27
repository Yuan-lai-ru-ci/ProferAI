import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import type { AgentSessionMeta } from '@profer/shared'
import { normalizeSessionIndexData } from '@profer/session-core'
import type {
  AgentSessionsIndex,
  SessionIndexBackupCandidate,
  SessionIndexRepairInput,
  SessionIndexRepairResult,
  SessionIndexStatus,
  SessionIndexStatusKind,
  SyncSessionIndexStore,
} from './contracts'
import {
  isPiStateFile,
  mergeSessionIndex,
  resolvePiStatePath,
  splitSessionIndex,
  type PiStateFile,
} from './pi-state-split'
import { harnessFileOwnsSession } from './pi-harness-ownership'
import { notifySessionStoreWrite, type SessionStoreWriteObserver } from './write-observer'

const nowMs = (): number => globalThis.performance.now()

interface FileSignature {
  ino: number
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

/** 索引损坏时写操作的稳定错误码；上层据此展示修复入口而不是把它当普通写失败。 */
export class SessionIndexCorruptedError extends Error {
  readonly code = 'SESSION_INDEX_CORRUPTED'

  constructor(message: string) {
    super(message)
    this.name = 'SessionIndexCorruptedError'
  }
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
  // 轻量索引可以先刷完，此时仍需在退出前补写被节流的 Pi 绑定。
  let piStatePending = false
  /** 索引损坏时的稳定错误；非 null 时 read 返回空索引、write 拒绝，修复后清除。 */
  let corruption: string | null = null

  const getPiStatePath = (): string => resolvePiStatePath(getPath())

  const statSignature = (filePath: string): FileSignature | null => {
    try {
      const info = statSync(filePath)
      return { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size }
    } catch {
      return null
    }
  }

  const signatureEquals = (a: FileSignature | null, b: FileSignature | null): boolean => {
    if (a === null || b === null) return a === b
    return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size
  }

  const cacheIndex = (data: AgentSessionsIndex): void => {
    cache = {
      data,
      indexSignature: statSignature(getPath()),
      piSignature: statSignature(getPiStatePath()),
    }
  }

  /**
   * 把旧文件备份到 `<file>.bak`，返回旧文件字节数；没有可备份的旧文件时返回 0。
   *
   * 优先用硬链接：同一 inode 多一个目录项，省掉整份拷贝（pi-state 可达几十 MB）。
   * 必须先建好链接再 rename 提交新文件：链接若在 rename 之后补建，中间崩溃会留下
   * 「新文件 + 旧内容 .bak」的假备份。文件系统不支持硬链接（如 FAT/exFAT、部分网络盘）
   * 时回退到 copyFileSync。备份失败不能阻断主文件写入。
   */
  const backupPrevious = (filePath: string): number => {
    let previousSize = 0
    try { previousSize = statSync(filePath).size } catch { return 0 }
    const backupPath = `${filePath}.bak`
    try { unlinkSync(backupPath) } catch { /* 旧备份不存在：link 会创建；删不掉：link/copy 失败后不备份 */ }
    try {
      linkSync(filePath, backupPath)
    } catch {
      try { copyFileSync(filePath, backupPath) } catch { return 0 }
    }
    return previousSize
  }

  const writeAtomic = (filePath: string, data: unknown, skipBackup = false, kind: 'session-index' | 'session-index-recover' = 'session-index'): void => {
    const started = nowMs()
    const directory = dirname(filePath)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    const json = JSON.stringify(data)
    const tempPath = skipBackup ? `${filePath}.recover-${randomUUID()}` : `${filePath}.tmp`
    writeFileSync(tempPath, json, 'utf8')
    // 临时文件写成功后再备份旧文件、再提交 rename：任何一步失败都不会出现半截文件。
    const backupBytes = skipBackup ? 0 : backupPrevious(filePath)
    renameSync(tempPath, filePath)
    notifySessionStoreWrite(options.onWrite, { kind, bytes: Buffer.byteLength(json, 'utf8') + backupBytes, files: backupBytes > 0 ? 2 : 1, ms: nowMs() - started })
  }

  /** Pi 状态文件体积大且更新频率低：用紧凑 JSON，并在替换前留一份 .bak 兜底。 */
  const writePiState = (pi: PiStateFile): void => {
    const started = nowMs()
    const filePath = getPiStatePath()
    const directory = dirname(filePath)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    const json = JSON.stringify(pi)
    const tempPath = `${filePath}.tmp`
    writeFileSync(tempPath, json, 'utf8')
    const backupBytes = backupPrevious(filePath)
    renameSync(tempPath, filePath)
    notifySessionStoreWrite(options.onWrite, { kind: 'pi-state', bytes: Buffer.byteLength(json, 'utf8') + backupBytes, files: backupBytes > 0 ? 2 : 1, ms: nowMs() - started })
  }

  const parseIndexFile = (filePath: string): AgentSessionsIndex | null => {
    try {
      const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed: unknown = JSON.parse(raw)
      return isSessionIndex(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * 读取索引并给出状态，不抛错。
   *
   * 损坏时返回 `corrupted` 而不是抛异常：调用方（列表/计数）降级为空索引，
   * 由上层展示修复入口；写操作在 `write()` 里单独拒绝，避免覆盖历史数据。
   */
  const readChecked = (): { data: AgentSessionsIndex | null; status: SessionIndexStatusKind; error?: string } => {
    const filePath = getPath()
    let foundIndex = false
    for (const candidate of [filePath, `${filePath}.tmp`, `${filePath}.bak`]) {
      if (!existsSync(candidate)) continue
      foundIndex = true
      const parsed = parseIndexFile(candidate)
      if (!parsed) continue
      if (candidate !== filePath && !options.readOnly?.()) writeAtomic(filePath, parsed, true, 'session-index-recover')
      return { data: parsed, status: 'ok' }
    }
    if (foundIndex) {
      return {
        data: null,
        status: 'corrupted',
        error: `Agent 会话索引损坏且无可用备份，已阻止覆盖，请先恢复: ${filePath}`,
      }
    }
    const piPath = getPiStatePath()
    const sessionsDir = join(dirname(filePath), 'agent-sessions')
    const hasMessages = existsSync(sessionsDir) && readdirSync(sessionsDir).some(name => name.endsWith('.jsonl'))
    if (hasMessages || [piPath, `${piPath}.tmp`, `${piPath}.bak`].some(path => existsSync(path))) {
      return {
        data: null,
        status: 'corrupted',
        error: `Agent 会话索引缺失，但历史数据仍存在，已阻止覆盖，请恢复索引: ${filePath}`,
      }
    }
    return { data: null, status: 'missing' }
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

  const emptyIndex = (): AgentSessionsIndex => ({ version: 1, sessions: [] })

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

    const checked = readChecked()
    if (checked.status === 'corrupted') {
      // 降级为空索引：列表/计数仍可返回，修复入口由上层展示；写操作在 write() 拒绝。
      corruption = checked.error ?? 'Agent 会话索引损坏'
      cache = null
      return emptyIndex()
    }
    corruption = null

    const normalized = normalizeSessionIndexData(checked.data)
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

  const persistPi = (data: AgentSessionsIndex, pi = splitSessionIndex(data).pi): void => {
    writePiState(pi)
    lastPiStateWriteAt = Date.now()
    piReferences = snapshotPiReferences(data)
    piStatePending = false
    if (piStateTimer) { clearTimeout(piStateTimer); piStateTimer = undefined }
  }

  const flushPendingPi = (): void => {
    if (!piStatePending || !cache) return
    persistPi(cache.data)
    cache.piSignature = statSignature(getPiStatePath())
  }

  const persist = (index: AgentSessionsIndex, forcePi: boolean): void => {
    const { light, pi } = splitSessionIndex(index)
    const piChanged = piStatePending || piStateChanged(index)
    const now = Date.now()
    // Pi 旁路文件可能几十 MB：只有首次、到期或 flushSync（结构性变更/退出）才重写。
    const piDue = piChanged && (forcePi || piStateMinIntervalMs === 0
      || lastPiStateWriteAt === 0 || now - lastPiStateWriteAt >= piStateMinIntervalMs)
    // 先写旁路状态、再写索引：任一步失败都不会出现「索引已更新、状态没写」的单向丢失。
    // 反过来（先索引后状态）在多 store 实例交错时会让旧状态覆盖新状态。
    if (piDue) persistPi(index, pi)
    writeAtomic(getPath(), light)
    cacheIndex(index)
    // 被节流的 Pi 状态在窗口到期后补一次：否则没有后续写入时会永远停在旧状态。
    if (piChanged && !piDue) {
      piStatePending = true
      schedulePiStateFlush(piStateMinIntervalMs - (now - lastPiStateWriteAt))
    }
  }

  const schedulePiStateFlush = (delayMs: number): void => {
    if (piStateTimer || delayMs <= 0) return
    piStateTimer = setTimeout(() => {
      piStateTimer = undefined
      try {
        flushPendingPi()
      } catch (error) {
        console.error('[session-store] Pi 状态延迟落盘失败：', error)
      }
    }, delayMs)
    ;(piStateTimer as { unref?: () => void }).unref?.()
  }

  const flushInternal = (forcePi: boolean): void => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
    if (!dirty) {
      // 仅补写 Pi 时不重写索引、不通知项目镜像；失败保留待写状态。
      if (forcePi) flushPendingPi()
      return
    }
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
    notifyFlushed(data)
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
    if (corruption) throw new SessionIndexCorruptedError(corruption)
    if (!isSessionIndex(index)) throw new Error('Agent 会话索引格式无效，已阻止写入')
    // 直接 write 和读后外部损坏都必须经过磁盘校验；合并窗口内以内存为准，不重复解析索引。
    if (!dirty && (!cache || !cache.indexSignature
      || !signatureEquals(statSignature(getPath()), cache.indexSignature)
      || !signatureEquals(statSignature(getPiStatePath()), cache.piSignature))) {
      const checked = readChecked()
      if (checked.status === 'corrupted') {
        corruption = checked.error ?? 'Agent 会话索引损坏'
        throw new SessionIndexCorruptedError(corruption)
      }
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
    notifyFlushed(index)
  }

  // 物化失败不回滚权威索引：派生物下一次 flush 会按最新索引重建。
  const notifyFlushed = (index: AgentSessionsIndex): void => {
    try { options.onFlushed?.(index) } catch (error) { console.error('[session-store] 物化回调失败：', error) }
  }

  /** 扫描同目录下可作为恢复源的备份（含迁移备份），按修改时间倒序。 */
  const listBackups = (): SessionIndexBackupCandidate[] => {
    const filePath = getPath()
    const dir = dirname(filePath)
    const base = basename(filePath)
    if (!existsSync(dir)) return []
    const result: SessionIndexBackupCandidate[] = []
    let names: string[]
    try { names = readdirSync(dir) } catch { return [] }
    for (const name of names) {
      if (!name.startsWith(`${base}.`)) continue
      if (name === `${base}.tmp`) continue
      if (!name.includes('.bak')) continue
      const path = join(dir, name)
      let size = 0
      let mtimeMs = 0
      try {
        const info = statSync(path)
        if (!info.isFile()) continue
        size = info.size
        mtimeMs = info.mtimeMs
      } catch { continue }
      const parsed = parseIndexFile(path)
      result.push({ path, mtimeMs, size, sessions: parsed ? parsed.sessions.length : null })
    }
    return result.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  /** 读取 jsonl 头部，提取标题与首条消息时间；读取失败不阻断重建。 */
  const readSessionHead = (filePath: string): { title?: string; createdAt?: number } => {
    let title: string | undefined
    let createdAt: number | undefined
    let fd: number | undefined
    try {
      fd = openSync(filePath, 'r')
      const buffer = Buffer.alloc(256 * 1024)
      const bytes = readSync(fd, buffer, 0, buffer.length, 0)
      const text = buffer.toString('utf8', 0, bytes)
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let message: { type?: string; _createdAt?: number; message?: { content?: unknown } }
        try { message = JSON.parse(line) as typeof message } catch { continue }
        if (createdAt === undefined && typeof message._createdAt === 'number') createdAt = message._createdAt
        if (!title && message.type === 'user') {
          const content = message.message?.content
          if (typeof content === 'string') title = content
          else if (Array.isArray(content)) {
            title = content
              .filter(part => part && typeof part === 'object' && (part as { type?: string }).type === 'text')
              .map(part => String((part as { text?: unknown }).text ?? ''))
              .join(' ')
          }
        }
        if (title && createdAt !== undefined) break
      }
    } catch {
      // 头部不可读时按无标题处理；重建仍继续。
    } finally {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
    }
    return { title, createdAt }
  }

  /**
   * 从 agent-sessions 目录的 jsonl 重建最小索引（id/标题/时间/来源）。
   *
   * 来源只据“校验过的 Pi 证据”填写：同目录 harness 账本首条事件必须是真实 Pi harness 事件，
   * 且精确归属本会话（共用 pi-harness-ownership 校验：version/type 白名单、非符号链接、非空）。
   * 仅存在文件、空账本或指向别的会话都不算证据；无证据时留空（缺省），既不推断成 Claude，
   * 也不推断成 Pi，留给宿主/读取方按 unknown 只读辨认。
   */
  const rebuildIndexFromJsonl = (): AgentSessionsIndex => {
    const filePath = getPath()
    const root = join(dirname(filePath), 'agent-sessions')
    const sessions: AgentSessionMeta[] = []
    if (!existsSync(root)) return emptyIndex()
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop()!
      let entries
      try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) { stack.push(full); continue }
        if (!entry.name.endsWith('.jsonl')) continue
        if (entry.name.endsWith('-pi-harness.jsonl') || entry.name.endsWith('-graph.jsonl')) continue
        const id = entry.name.slice(0, -'.jsonl'.length)
        if (!id) continue
        let info
        try { info = statSync(full) } catch { continue }
        const head = readSessionHead(full)
        const title = (head.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 30) || '未命名会话'
        const harness = join(dirname(full), `${id}-pi-harness.jsonl`)
        sessions.push({
          id,
          title,
          createdAt: head.createdAt ?? Math.round(info.birthtimeMs || info.mtimeMs),
          updatedAt: Math.round(info.mtimeMs),
          // 只有账本首条事件精确归属本会话时才写入 Pi；否则留缺省，绝不推断成 Claude。
          ...(harnessFileOwnsSession(harness, id, root) ? { agentRuntime: 'pi' as const } : {}),
        })
      }
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt)
    return { version: 1, sessions }
  }

  const getStatus = (): SessionIndexStatus => {
    const checked = readChecked()
    if (checked.status === 'corrupted') corruption = checked.error ?? 'Agent 会话索引损坏'
    else if (checked.status === 'ok') corruption = null
    return {
      status: checked.status,
      path: getPath(),
      error: checked.status === 'corrupted' ? checked.error : undefined,
      backups: listBackups(),
    }
  }

  /** 显式修复：从备份恢复或从 jsonl 重建；修复后清除损坏状态。 */
  const repair = (input: SessionIndexRepairInput): SessionIndexRepairResult => {
    if (options.readOnly?.()) throw new Error('会话索引由Core管理，桌面不能修复')
    const filePath = getPath()
    let data: AgentSessionsIndex
    let source: string
    if (input.strategy === 'restore-backup') {
      if (!input.backupPath) throw new Error('缺少备份文件路径')
      const backupPath = resolve(input.backupPath)
      const dir = dirname(filePath)
      const base = basename(filePath)
      if (dirname(backupPath) !== dir || !basename(backupPath).startsWith(`${base}.`)) {
        throw new Error('备份文件不在会话索引目录内')
      }
      const parsed = parseIndexFile(backupPath)
      if (!parsed) throw new Error('备份文件不是有效的会话索引')
      data = parsed
      source = backupPath
    } else if (input.strategy === 'rebuild-from-jsonl') {
      data = rebuildIndexFromJsonl()
      source = join(dirname(filePath), 'agent-sessions')
    } else {
      throw new Error('未知的修复策略')
    }

    // 修复写入不复制损坏的主文件到 .bak（skipBackup=true），避免污染唯一备份。
    try { rmSync(`${filePath}.tmp`, { force: true }) } catch { /* ignore */ }
    writeAtomic(filePath, data, true)
    cache = null
    corruption = null
    dirty = false
    piReferences = null
    lastPiStateWriteAt = 0
    piStatePending = false
    if (piStateTimer) { clearTimeout(piStateTimer); piStateTimer = undefined }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
    return { status: 'ok', sessions: data.sessions.length, source }
  }

  return {
    read,
    write,
    flushSync,
    getStatus,
    isCorrupted: () => corruption !== null,
    repair,
    list: (includeArchived = false) => read().sessions
      .filter((session) => includeArchived || !session.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt),
    countArchived: () => read().sessions.filter((session) => session.archived && !session.draft).length,
    get: (sessionId) => read().sessions.find((session) => session.id === sessionId),
  }
}

export type { AgentSessionMeta }
