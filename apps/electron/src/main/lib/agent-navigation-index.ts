/**
 * agent-navigation-index — 会话「消息导航」的全量轮次索引（主进程只读）。
 *
 * 背景：渲染层只加载会话尾部一页消息（DESKTOP_AGENT_PAGE_SIZE=60），本地还会再切一刀
 * 渲染窗口（HISTORY_GROUP_PAGE_SIZE=30）。所以渲染层手里的分组天然只是「已加载的尾巴」，
 * 用它当导航总数，就会出现「会话越长、总数越少」——翻页/折叠看起来像在改计数。
 *
 * 产出给渲染层的是一份紧凑的**全量轮次索引**：一轮一行，只带滚动锚点 id / 角色 / 预览 / 模型。
 *
 * 实现（与文档保持一致）：逐行解析复用渲染层读消息同一条规则
 * （`parseSDKMessageLine` 跳过坏行 + `dropRecoveredEphemeralTransportErrors` 丢弃已恢复的
 * 瞬时断流），分组复用 session-core 的 `buildNavigationEntries`，因此「哪些行算消息」
 * 「怎么分组」「一行是什么样」与渲染层完全一致，不会出现两侧行数不同。
 *
 * 缓存与增量（性能 P0-5a）：
 * - 首次请求按文件 (size, mtimeMs, inode) 建立索引并缓存；同一版本重复请求不重算。
 * - 同一文件只是**追加**（inode/dev 未变、size 变大、前缀哈希未变、追加区以换行结束）时，
 *   只读并解析新增字节，只重算「尾部窗口」的条目（不再重读历史字节）。
 * - 结果与「整份重新 buildNavigationEntries」严格一致：切分点都落在真实用户输入
 *   （groupIntoTurns / mergeAdjacentSameModelTurns 的硬边界，阻断跨轮合并）之前，
 *   后面新增的消息不可能改动更早的条目。
 * - 文件被替换 / 截断 / 重写 / 回退（变小）/ 末尾半行 → 整份重建。
 * - 常驻内存不随历史长度增长：每个会话只保留「已封闭条目 + 尾部窗口的原始消息」，
 *   载入新会话时按总消息预算淘汰最久未用的会话。
 */

import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { buildNavigationEntries, isUserInputMessage, type NavigationEntry } from '@profer/session-core'
import { isGoalIterationMessage, type SDKMessage } from '@profer/shared'
import { getAgentSessionMessagesPath } from './config-paths'
import { dropRecoveredEphemeralTransportErrors, parseSDKMessageLine } from './agent-session-manager'

/**
 * 导航索引条目：与 session-core 的 NavigationEntry 同构（已含 id / 回退键），
 * 这里只作为主进程对外类型别名。
 */
export type NavigationIndexEntry = NavigationEntry

export interface NavigationIndex {
  /** 全会话轮次索引，按时间顺序（最早在前） */
  entries: NavigationIndexEntry[]
  /** 全会话轮次总数（= entries.length；单独给出便于渲染层直接展示） */
  total: number
  /** 该索引构建自的文件版本；文件被外部改写会导致变化 */
  revision: string
}

interface CacheEntry {
  /** `${size}:${mtimeMs}`（与旧实现同形；inode 变化另由 stat 比对强制重建） */
  revision: string
  index: NavigationIndex
  /** 增量状态所属的 inode / dev */
  ino: number
  dev: number
  /** 已解析到的字节偏移，总在最后一个完整行之后 */
  processedBytes: number
  /**
   * 已解析前缀「尾部校验窗口」的哈希：确认已解析内容没有被原地改写。
   * 只读窗口而不是整份前缀 → 追加时读量是 O(窗口)，不随历史长度增长。
   */
  prefixWindowHash: string
  /** 校验窗口长度（<= PREFIX_WINDOW_BYTES；前缀更短时就是整个前缀） */
  prefixWindowBytes: number
  /**
   * 尾部窗口：从最后一个「安全切分点」（真实用户输入）开始的原始消息。
   * 它的条目每次由 `buildNavigationEntries` 重算；之前的条目全部沉淀在 closedEntries。
   */
  tailMessages: SDKMessage[]
  /** 尾部窗口之前（所有已封闭消息）的导航条目。 */
  closedEntries: NavigationEntry[]
}

/**
 * 内存上限：常驻「尾部窗口」的消息条数预算。
 * 每个会话只留最后一个 turn 的消息（常见几十条），因此这里限制的是「同时活跃的会话」，
 * 而不是单个会话的历史长度——历史再长，缓存也只会留最后几十条。
 */
const MAX_TAIL_MESSAGES = 4096
/** 单次追加读入的字节上限：超过则走整份重建，避免一次性大块分配 */
const MAX_APPEND_BYTES = 8 * 1024 * 1024
/**
 * 前缀完整性校验窗口：只读「已解析前缀的最后这么多字节」做哈希比对。
 * 追加只写文件尾部，前缀若被原地改写（同 size 重写、mtime 回拨）会在这段窗口里露出马脚；
 * 读量 O(64KB) 而非 O(会话大小)。
 */
const PREFIX_WINDOW_BYTES = 64 * 1024
/** 尾部窗口最多保留的消息条数（追加时超过就把最早的整单元折叠进 closedEntries） */
const MAX_TAIL_WINDOW = 256

/** 每个会话只保留最近一次索引结果与增量状态；按插入顺序做 LRU 淘汰。 */
const cache = new Map<string, CacheEntry>()

interface Stamp {
  revision: string
  size: number
  mtimeMs: number
  ino: number
  dev: number
}

function fileStamp(path: string): Stamp | null {
  try {
    const stat = statSync(path)
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      dev: stat.dev,
      revision: `${stat.size}:${stat.mtimeMs}`,
    }
  } catch {
    return null
  }
}

/** 读取文件中指定区间；读不满（文件被动过）返回 null，由调用方决定是否重建。 */
function readRange(path: string, start: number, length: number): Buffer | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const bytesRead = readSync(fd, buffer, offset, length - offset, start + offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    if (offset !== length) return null
    return buffer
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 忽略关闭失败 */ }
    }
  }
}

/**
 * 读取单个会话的全量导航索引。
 *
 * 会话不存在或读取失败时返回空索引（导航整体隐藏），不抛错——会话文件可能正被写入或已被删除。
 * 结果按 (size, mtimeMs) 缓存；只有文件确实变化才重新解析，且同一文件的纯追加只解析新增字节。
 */
export function getAgentSessionNavigationIndex(sessionId: string): NavigationIndex {
  return loadNavigationIndex(sessionId)
}

function loadNavigationIndex(sessionId: string): NavigationIndex {
  const path = getAgentSessionMessagesPath(sessionId)
  const stamp = fileStamp(path)
  if (stamp === null) {
    // 文件被删除：返回空索引且不留缓存（下次文件再出现会重新读取），与旧实现语义一致。
    cache.delete(sessionId)
    return { entries: [], total: 0, revision: 'missing' }
  }

  const cached = cache.get(sessionId)
  if (cached && cached.revision === stamp.revision) {
    // 命中同一版本：按 LRU 刷新位置后直接复用（同一个 index 对象）。
    cache.delete(sessionId)
    cache.set(sessionId, cached)
    return cached.index
  }

  let next: CacheEntry | null = null
  if (cached && cached.ino === stamp.ino && cached.dev === stamp.dev) {
    next = tryAppend(sessionId, path, cached, stamp)
  }
  if (!next) next = rebuild(sessionId, path, stamp)

  cache.delete(sessionId)
  if (next.index.revision !== 'missing') cache.set(sessionId, next)
  evictOverBudget()
  return next.index
}

/** 同一文件、纯追加：校验文件身份与前缀后再增量；不满足条件返回 null（走整份重建）。 */
function tryAppend(sessionId: string, path: string, cached: CacheEntry, stamp: Stamp): CacheEntry | null {
  const addedBytes = stamp.size - cached.processedBytes
  if (addedBytes <= 0 || addedBytes > MAX_APPEND_BYTES) return null

  // 前缀完整性校验：只读「前缀最后 PREFIX_WINDOW_BYTES 字节」（前缀更短则读整个前缀）。
  const windowLen = Math.min(cached.prefixWindowBytes, cached.processedBytes)
  const windowStart = cached.processedBytes - windowLen
  const window = windowLen > 0 ? readRange(path, windowStart, windowLen) : Buffer.alloc(0)
  if (!window || sha256(window) !== cached.prefixWindowHash) return null

  const appended = readRange(path, cached.processedBytes, addedBytes)
  if (!appended) return null
  // 追加区必须以换行结束：末尾没换行说明写入只进行到一半（半截 JSON 或多字节字符被截断），
  // 交给下次读取或整份重建，避免把半行当坏行永久吞掉。
  if (appended[appended.length - 1] !== 0x0a) return null

  const addedRaw = parseLines(splitLines(appended), sessionId)
  // 旧尾部里可能留着「当时位于尾部所以保留」的瞬时断流错误卡；追加后它不再是尾部，
  // 需要按整份文档的 drop 语义重新判定一次（只对「旧尾部 + 新消息」重做，不重读历史）。
  const combined = dropRecoveredEphemeralTransportErrors(cached.tailMessages.concat(addedRaw))

  // 尾部窗口可能变得太大：把最早的整单元折叠进 closedEntries（切点必在用户输入硬边界上）。
  let closedEntries = cached.closedEntries
  let tailMessages = combined
  while (tailMessages.length > MAX_TAIL_WINDOW) {
    const tailStart = lastTurnStart(tailMessages)
    if (tailStart <= 0) break
    closedEntries = appendEntries(closedEntries, entriesPrefix(tailMessages, tailStart))
    tailMessages = tailMessages.slice(tailStart)
  }

  const tailEntries = entriesOf(tailMessages)
  const entries = closedEntries.concat(tailEntries)

  return {
    revision: stamp.revision,
    index: { entries, total: entries.length, revision: stamp.revision },
    ino: stamp.ino,
    dev: stamp.dev,
    processedBytes: cached.processedBytes + appended.length,
    prefixWindowHash: sha256(prefixWindowOf(path, cached.processedBytes + appended.length)),
    prefixWindowBytes: Math.min(PREFIX_WINDOW_BYTES, cached.processedBytes + appended.length),
    tailMessages,
    closedEntries,
  }
}

/** 读「文件最后 window 字节」并哈希；读失败返回空哈希（调用方下次会走重建）。 */
function prefixWindowOf(path: string, size: number): Buffer {
  const windowLen = Math.min(PREFIX_WINDOW_BYTES, size)
  const window = windowLen > 0 ? readRange(path, size - windowLen, windowLen) : Buffer.alloc(0)
  return window ?? Buffer.alloc(0)
}

/** `messages.slice(0, upto)` 的已封闭条目（upto 落在用户输入硬边界上）。 */
function entriesPrefix(messages: SDKMessage[], upto: number): NavigationEntry[] {
  return buildNavigationEntries(messages.slice(0, upto))
}

/** 把新封闭的条目接在旧前缀后面。 */
function appendEntries(previous: NavigationEntry[], newlyClosed: NavigationEntry[]): NavigationEntry[] {
  return previous.concat(newlyClosed)
}

function entriesOf(messages: SDKMessage[]): NavigationEntry[] {
  return buildNavigationEntries(messages)
}

/** 整份重建（首读 / 重写 / 回退 / 追加校验失败）。 */
function rebuild(sessionId: string, path: string, stamp: Stamp): CacheEntry {
  const bytes = readRange(path, 0, stamp.size)
  if (!bytes) {
    // 读取失败：与旧实现一致返回空索引；不写缓存（下次会重试，避免把瞬时失败固化）。
    return {
      revision: stamp.revision,
      index: { entries: [], total: 0, revision: stamp.revision },
      ino: stamp.ino,
      dev: stamp.dev,
      processedBytes: 0,
      prefixWindowHash: '',
      prefixWindowBytes: 0,
      tailMessages: [],
      closedEntries: [],
    }
  }
  const messages = droppedMessagesOfLines(splitLines(bytes), sessionId)
  const tailStart = lastTurnStart(messages)
  const tailMessages = messages.slice(tailStart)
  const closedEntries = tailStart > 0 ? entriesPrefix(messages, tailStart) : []
  const entries = closedEntries.concat(entriesOf(tailMessages))
  return {
    revision: stamp.revision,
    index: { entries, total: entries.length, revision: stamp.revision },
    ino: stamp.ino,
    dev: stamp.dev,
    processedBytes: stamp.size,
    prefixWindowHash: sha256(bytes.subarray(Math.max(0, bytes.length - PREFIX_WINDOW_BYTES))),
    prefixWindowBytes: Math.min(PREFIX_WINDOW_BYTES, stamp.size),
    tailMessages,
    closedEntries,
  }
}

/** 最后一个 turn 单元的起点（真实用户输入）。 */
function lastTurnStart(messages: SDKMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type !== 'user') continue
    if (isGoalIterationMessage(message)) continue
    if (!isUserInputMessage(message as Parameters<typeof isUserInputMessage>[0])) continue
    return i
  }
  return 0
}

/** 逐行解析：空行跳过、坏行跳过，不丢弃任何消息。 */
function parseLines(lines: Buffer[], sessionId: string): SDKMessage[] {
  const messages: SDKMessage[] = []
  for (const line of lines) {
    const parsed = parseSDKMessageLine(line.toString('utf-8'), sessionId)
    if (parsed) messages.push(parsed)
  }
  return messages
}

/** 逐行解析并丢弃已恢复的瞬时断流（整份文档口径）。 */
function droppedMessagesOfLines(lines: Buffer[], sessionId: string): SDKMessage[] {
  return dropRecoveredEphemeralTransportErrors(parseLines(lines, sessionId))
}

/** 按字节切行（只认 \n），跳过空行（保留原行内容，多字节字符整行解码）。 */
function splitLines(bytes: Buffer): Buffer[] {
  const lines: Buffer[] = []
  let start = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      if (i > start) lines.push(bytes.subarray(start, i))
      start = i + 1
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start))
  return lines
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const MAX_CACHED_SESSIONS = 32

/** 淘汰最久未用的会话，同时约束常驻会话数与尾部消息预算（至少保留最近使用的一个）。 */
function evictOverBudget(): void {
  const total = (): number => {
    let n = 0
    for (const entry of cache.values()) n += entry.tailMessages.length
    return n
  }
  while (cache.size > 1 && (cache.size > MAX_CACHED_SESSIONS || total() > MAX_TAIL_MESSAGES)) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) return
    cache.delete(oldest)
  }
}

/** 显式失效（会话被删除/清空时调用，避免占用内存）。 */
export function invalidateAgentSessionNavigationIndex(sessionId: string): void {
  cache.delete(sessionId)
}

/** 供测试或“整理会话”场景整体清空。 */
export function clearAgentSessionNavigationIndexCache(): void {
  cache.clear()
}
