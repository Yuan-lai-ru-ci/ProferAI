/**
 * JSONL 文件的「倒读尾部」工具（同步分块读取，不读整份文件）。
 *
 * 会话消息文件按行追加，最常见的读法是「只要尾部最近一页」。
 * 旧实现先 readFileSync 整份文件再 split，I/O 与内存拷贝都是 O(文件大小)：
 * 几十 MB 的会话每次切页都要拷贝整份字符串，主进程 GC 抖动明显。
 * 这里按块（默认 64KB）从文件尾向前读，只保留窗口内需要的行。
 *
 * 与 `raw.split('\n').filter((line) => line.trim())` 的语义严格对齐：
 * - 行分隔只看 '\n'（0x0A），'\r'（0x0D）留给后续 trim 处理，所以 CRLF 文件与旧实现一致；
 * - 文件末尾没有换行时，最后一段仍算一行（末尾换行不产生额外空行）；
 * - 空行 / 纯空白行不算「非空行」，不进入行号计数；
 * - 逐行 toString('utf8') 与整份解码再 split 等价：'\n' 不会出现在 UTF-8 多字节序列内部，
 *   多字节字符不会因为 64KB 块边界被拆成两行。
 *
 * 行号从 0 开始，按文件顺序递增，只统计非空行。
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'

/** 倒读块大小（字节）；与 agent-context-usage-store 的 reverseLines 保持一致。 */
export const JSONL_TAIL_CHUNK_BYTES = 64 * 1024

const NEWLINE = 0x0a

/** 一条 JSONL 行是否是非空行（旧实现 filter(line => line.trim())）。 */
export function isNonEmptyJsonlLine(line: string): boolean {
  return line.trim().length > 0
}

/**
 * 统计 JSONL 文件非空行总数。
 *
 * 纯字节扫描（正读、分块），不逐行解码整行文本：绝大多数 JSONL 行含 ASCII 非空白字节，
 * 扫到第一个就确定「非空」；只有「全是 ASCII 空白/控制字节 + 非 ASCII 字节」的行才
 * 需要解码一次按 String.trim() 精确判断（处理 U+00A0 / U+3000 这类 Unicode 空白行）。
 * 与旧实现 `raw.split('\n').filter((line) => line.trim()).length` 严格等价。
 */
export function countJsonlNonEmptyLines(filePath: string): number {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    if (size <= 0) return 0
    const buffer = Buffer.allocUnsafe(JSONL_TAIL_CHUNK_BYTES)
    let total = 0
    // 当前行的状态（跨块保持）：
    // hasAsciiContent → 行内存在 0x21..0x7F → 确定非空
    // hasNonAscii → 行内含 >= 0x80 字节，可能只是 Unicode 空白
    let hasAsciiContent = false
    let hasNonAscii = false
    // 仅当「没有 ASCII 内容但含非 ASCII」时才需要保留整行字节以精确 trim；一旦出现 ASCII 内容即丢弃。
    let pendingParts: Buffer[] = []
    let offset = 0
    while (offset < size) {
      const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset)
      if (bytesRead <= 0) break
      offset += bytesRead
      let start = 0
      while (start < bytesRead) {
        const found = buffer.indexOf(NEWLINE, start)
        // 注意：buffer 可能复用且 bytesRead 小于 buffer.length，indexOf 可能找到上次内容的 '\n'。
        const nl = found >= 0 && found < bytesRead ? found : -1
        const lineEnd = nl < 0 ? bytesRead : nl
        const segment = buffer.subarray(start, lineEnd)
        if (!hasAsciiContent) {
          // 逐字节看这一段：有 ASCII 非空白 → 确定非空并丢弃 pending；有非 ASCII → 记下片段。
          let segmentHasAscii = false
          let segmentHasNonAscii = false
          for (let i = 0; i < segment.length; i += 1) {
            const byte = segment[i]!
            if (byte > 0x20 && byte < 0x80) { segmentHasAscii = true; break }
            if (byte >= 0x80) segmentHasNonAscii = true
          }
          if (segmentHasAscii) {
            hasAsciiContent = true
            pendingParts = []
          } else if (segmentHasNonAscii) {
            hasNonAscii = true
            // 拷贝：buffer 会被下一次 readSync 覆盖，subarray 只是视图。
            pendingParts.push(Buffer.from(segment))
          }
        }
        if (nl < 0) break
        // 行结束：结算
        if (hasAsciiContent) total += 1
        else if (hasNonAscii) {
          const text = pendingParts.length === 1
            ? pendingParts[0]!.toString('utf8')
            : Buffer.concat(pendingParts).toString('utf8')
          if (text.trim().length > 0) total += 1
        }
        hasAsciiContent = false
        hasNonAscii = false
        pendingParts = []
        start = nl + 1
      }
      // 文件末尾没有换行：最后一次循环后 flushLine 由下面统一处理
    }
    // 文件头/跨块最后一条没有末尾换行的行（或者整份文件无 '\n' 的唯一一行）
    if (hasAsciiContent) total += 1
    else if (hasNonAscii) {
      const text = pendingParts.length === 1
        ? pendingParts[0]!.toString('utf8')
        : Buffer.concat(pendingParts).toString('utf8')
      if (text.trim().length > 0) total += 1
    }
    return total
  } finally {
    closeSync(fd)
  }
}

export interface JsonlTailPageOptions<T> {
  /** 窗口长度（tail）。 */
  tail: number
  /** 窗口上界（不含）；缺省为 total。语义同旧实现 Math.max(0, Math.min(before, total))。 */
  before?: number
  /** 把行映射为结果；返回 null 表示跳过该行（对应旧实现 JSON.parse 失败跳过坏行）。 */
  map: (line: string) => T | null
}

export interface JsonlTailPage<T> {
  /** 窗口内解析结果，按文件顺序（最早在前）。 */
  items: T[]
  /** 文件内非空行总数。 */
  total: number
  /** 窗口起始非空行行号（含）。 */
  startIndex: number
  /** 窗口结束行号（不含）；恒等于 before 截断后的值。 */
  endIndex: number
  /** 窗口前是否还有非空行（startIndex > 0）。 */
  hasMore: boolean
}

/**
 * tail 模式：从尾部倒读并统计非空行总数，返回窗口 [startLine, before) 内各行 map 的结果。
 *
 * 与旧实现逐行等价：
 * ```
 * total = lines.length
 * before = opts.before !== undefined ? max(0, min(opts.before, total)) : total
 * startLine = max(0, before - tail)
 * messages = lines[startLine, before).map(parse).filter(Boolean)
 * ```
 * 行号（全局）= total - 1 - reverseIndex。total 需先统计（一遍纯计数），
 * 然后第二遍只读窗口内的行；before 小于 total 时跳过更新的 skip 行，不保留其字符串。
 */
export function readJsonlTailPage<T>(filePath: string, options: JsonlTailPageOptions<T>): JsonlTailPage<T> {
  const tail = Math.max(0, Math.floor(options.tail))
  const total = countJsonlNonEmptyLines(filePath)
  // 与旧实现一致：before 只截断到 [0, total]，不再额外取整（分页游标接口约定为整数）。
  const before = options.before === undefined
    ? total
    : Math.max(0, Math.min(options.before, total))
  const start = Math.max(0, before - tail)
  if (total === 0 || before <= start) {
    return { items: [], total, startIndex: start, endIndex: before, hasMore: start > 0 }
  }
  const skip = total - before // 行号 >= before（比窗口更新）的行数，跳过不保留
  const want = before - start // 窗口内行数
  const itemsReversed: T[] = []
  let seen = 0
  for (const entry of nonEmptyLinesBackwards(filePath)) {
    if (entry.reverseIndex < skip) continue
    const mapped = options.map(entry.text)
    if (mapped !== null) itemsReversed.push(mapped)
    seen += 1
    if (seen >= want) break
  }
  itemsReversed.reverse()
  return { items: itemsReversed, total, startIndex: start, endIndex: before, hasMore: start > 0 }
}

export interface JsonlTailScanOptions<T> {
  /** 窗口上界（不含）；缺省为 total。 */
  before?: number
  /** 需要命中的第 N 个（对应旧实现 remaining 逻辑：从 before-1 向前，命中 N 次即停）。 */
  needed: number
  /** 行命中判定：返回非 null 表示命中（旧实现 parsed && type==='user' && isUserInput）。 */
  match: (line: string) => T | null
}

export interface JsonlTailScan<T> {
  /** 命中项，按文件顺序（最早在前）。 */
  matches: T[]
  /** 文件内非空行总数。 */
  total: number
  /** 命中项中最早一条所在行号；不足 needed / 无命中时为 0（与旧实现 startLine 缺省值 0 一致）。 */
  startIndex: number
}

/**
 * turns 模式：从尾部（before 截断后）向前扫，命中第 N 个时停下；返回命中项与最早命中行号。
 *
 * 与旧实现完全等价：
 * ```
 * let remaining = max(1, min(20, floor(turns))); startLine = 0
 * for (let i = before - 1; i >= 0; i--) {
 *   const parsed = parse(lines[i])
 *   if (parsed && isUserInput(parsed)) { remaining--; if (remaining === 0) { startLine = i; break } }
 * }
 * ```
 * 命中达 needed 时 startIndex = 最早命中行号；不足则 startIndex = 0（旧实现没 break，缺省 0）。
 */
export function scanJsonlTailMatches<T>(filePath: string, options: JsonlTailScanOptions<T>): JsonlTailScan<T> {
  const needed = Math.max(1, Math.min(20, Math.floor(options.needed)))
  const total = countJsonlNonEmptyLines(filePath)
  const before = options.before === undefined
    ? total
    : Math.max(0, Math.min(options.before, total))
  if (total === 0 || before <= 0) return { matches: [], total, startIndex: 0 }
  const skip = total - before // 行号 >= before 的行先跳过（不在扫描范围）
  const hits: Array<{ value: T; reverseIndex: number }> = []
  let remaining = needed
  for (const entry of nonEmptyLinesBackwards(filePath)) {
    if (entry.reverseIndex < skip) continue
    const hit = options.match(entry.text)
    if (hit !== null) {
      hits.push({ value: hit, reverseIndex: entry.reverseIndex })
      remaining -= 1
      if (remaining === 0) break
    }
  }
  const reached = remaining === 0
  const matches = hits.map((item) => item.value).reverse()
  const startIndex = reached ? total - 1 - hits[hits.length - 1]!.reverseIndex : 0
  return { matches, total, startIndex }
}

/**
 * 从尾向前逐条产出非空行（最新在前，reverseIndex 0 起），按块批量读出后从块尾向块头切行。
 *
 * 每块只读一次、一次性在内存里找 '\n'，跨块行（块头无换行）缓存到最后拼接；
 * 消费者提前 break 时不读更早的字节。
 */
function* nonEmptyLinesBackwards(filePath: string): Generator<{ text: string; reverseIndex: number }> {
  const fd = openSync(filePath, 'r')
  try {
    let remaining = statSync(filePath).size
    if (remaining <= 0) return
    // 跳过文件末尾换行（分隔符不算空行），与 split('\n').filter(trim) 一致。
    const tail = Buffer.allocUnsafe(1)
    if (readSync(fd, tail, 0, 1, remaining - 1) === 1 && tail[0] === NEWLINE) remaining -= 1
    let reverseIndex = 0
    // 跨块行的「更靠后部分」，按文件顺序保存（下一块找到的片段要拼在它前面）。
    let carry: Buffer[] = []
    const buffer = Buffer.allocUnsafe(JSONL_TAIL_CHUNK_BYTES)
    while (remaining > 0) {
      const readStart = Math.max(0, remaining - buffer.length)
      const length = remaining - readStart
      const bytesRead = readSync(fd, buffer, 0, length, readStart)
      if (bytesRead !== length) throw new Error('JSONL 文件在读取期间被截断')
      let end = length
      for (;;) {
        const nl = buffer.lastIndexOf(NEWLINE, end - 1)
        if (nl < 0) {
          // 本块更前部分与 carry 属于同一行，等下一块（或文件头）再合。
          // 必须拷贝：buffer 会被下一块读覆盖，subarray 只是视图。
          carry.push(Buffer.from(buffer.subarray(0, end)))
          break
        }
        const part = buffer.subarray(nl + 1, end)
        // carry 是「更靠后的片段」，按文件顺序拼接：本块片段在前，carry 倒序在后。
        const text = (carry.length === 0
          ? part
          : Buffer.concat([part, ...carry.slice().reverse()])).toString('utf8')
        carry = []
        if (isNonEmptyJsonlLine(text)) {
          yield { text, reverseIndex }
          reverseIndex += 1
        }
        end = nl
        if (end === 0) break
      }
      remaining = readStart
    }
    if (carry.length > 0) {
      const text = Buffer.concat(carry.slice().reverse()).toString('utf8')
      if (isNonEmptyJsonlLine(text)) yield { text, reverseIndex }
    }
  } finally {
    closeSync(fd)
  }
}
