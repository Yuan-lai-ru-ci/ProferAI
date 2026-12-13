/**
 * 崩溃安全的 JSON 文件读写工具
 *
 * 解决系统强制关机/崩溃时 JSON 索引文件被截断导致数据丢失的问题。
 * - 写入：write-to-temp → rename（POSIX 原子操作）+ .bak 备份
 * - 读取：主文件 → .tmp 残留 → .bak 回退，多层容错
 */

import { writeFileSync, renameSync, existsSync, copyFileSync, readFileSync, unlinkSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'

export interface AtomicWriteOptions {
  /**
   * 关键配置才开启：写入临时文件与 .bak 后执行 fsync。
   * 普通高频状态文件保持默认，避免 Windows 上每次写盘都等待 FlushFileBuffers。
   */
  durable?: boolean
}

/**
 * 原子写入 JSON 文件：write-to-temp → rename
 * 写入前自动保留 .bak 备份
 */
export function writeJsonFileAtomic(
  filePath: string,
  data: object,
  skipBackup = false,
  options: AtomicWriteOptions = {},
): void {
  const tmpPath = filePath + '.tmp'
  const bakPath = filePath + '.bak'

  // 只把「能解析的当前文件」轮换为 .bak。
  // 断电/崩溃后 NTFS 可能留下“长度正确、内容全 0”的文件；如果无条件 copy，
  // 上一次的好备份会被这份零填充内容覆盖，恢复链就断了。
  if (!skipBackup && existsSync(filePath) && isParseableJsonFile(filePath)) {
    try {
      copyFileSync(filePath, bakPath)
      // .bak 也要 FlushFileBuffers：只 copy 不落盘时，断电后备份可能同样是零填充。
      if (options.durable) flushFile(bakPath)
    } catch {
      // 备份失败不阻塞写入
    }
  }

  // 写入临时文件并 FlushFileBuffers：Windows 上只 rename 不保证数据页落盘，
  // 突然断电会出现“文件长度在、内容全 0”的零填充文件。
  const json = JSON.stringify(data, null, 2)
  const fd = openSync(tmpPath, 'w')
  try {
    writeFileSync(fd, json, { encoding: 'utf-8' })
    if (options.durable) fsyncSync(fd)
  } finally {
    closeSync(fd)
  }

  // 原子重命名（POSIX rename 是原子操作）
  renameSync(tmpPath, filePath)

  // POSIX 目录项也要落盘；Windows 没有等价的可移植目录 fsync，失败不阻塞。
  if (options.durable && process.platform !== 'win32') {
    let dirFd: number | undefined
    try {
      dirFd = openSync(dirname(filePath), 'r')
      fsyncSync(dirFd)
    } catch {
      // 目录 fsync 只影响崩溃后的可见性，失败不阻塞业务
    } finally {
      if (dirFd !== undefined) {
        try { closeSync(dirFd) } catch { /* ignore */ }
      }
    }
  }
}

/** 尽力把文件数据刷到磁盘；失败不影响业务。 */
function flushFile(filePath: string): void {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r+')
    fsyncSync(fd)
  } catch {
    // 只读介质/权限受限等场景忽略
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** 判断文件内容是否是完整可解析的 JSON；零填充/截断/空文件一律视为不可用。 */
function isParseableJsonFile(filePath: string): boolean {
  try {
    const raw = readFileSync(filePath, 'utf-8')
    if (!raw.trim() || raw.includes('\0')) return false
    JSON.parse(raw)
    return true
  } catch {
    return false
  }
}

/**
 * 安全读取 JSON 索引文件
 * 优先读主文件，损坏则尝试 .tmp / .bak，都失败返回 null
 */
export function readJsonFileSafe<T>(
  filePath: string,
  readOnly = false,
  validate?: (value: T) => boolean,
): T | null {
  const accept = (value: T): boolean => !validate || validate(value)
  const tmpPath = filePath + '.tmp'
  const bakPath = filePath + '.bak'

  // 1. 尝试读取主文件
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf-8')
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T
        if (accept(parsed)) return parsed
        console.warn(`[数据恢复] 主文件结构无效，尝试回退: ${filePath}`)
      }
    } catch {
      console.warn(`[数据恢复] 主索引文件损坏: ${filePath}`)
    }
  }

  // 2. 检查是否有未完成的 .tmp 文件（上次 rename 前崩溃）
  if (existsSync(tmpPath)) {
    try {
      const raw = readFileSync(tmpPath, 'utf-8')
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T
        if (accept(parsed)) {
          // .tmp 有效 → 提升为主文件
          if (!readOnly) renameSync(tmpPath, filePath)
          console.log(`[数据恢复] 从 .tmp 文件恢复: ${filePath}`)
          return parsed
        }
      }
    } catch {
      // .tmp 也损坏，继续 fallback
    }
    // 清理无效的 .tmp
    if (!readOnly) try { unlinkSync(tmpPath) } catch { /* ignore */ }
  }

  // 3. Fallback 到 .bak
  if (existsSync(bakPath)) {
    try {
      const raw = readFileSync(bakPath, 'utf-8')
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T
        if (accept(parsed)) {
          // 用 .bak 恢复主文件（跳过备份，避免用损坏的主文件覆盖好的 .bak）
          if (!readOnly) writeJsonFileAtomic(filePath, parsed as object, true, { durable: true })
          console.log(`[数据恢复] 从 .bak 文件恢复: ${filePath}`)
          return parsed
        }
      }
    } catch {
      console.error(`[数据恢复] .bak 文件也损坏: ${bakPath}`)
    }
  }

  return null // 全部失败，需要上层从 JSONL 重建
}
