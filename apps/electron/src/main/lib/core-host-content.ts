import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface CoreHostContent { name: string; base64: string; sha256: string; byteLength: number }
interface StagedContent { filePath: string; sha256: string }

/**
 * 暂存内容的保留时长。
 *
 * 为什么不是"会话删除时立即清"：预览 Tab 可能仍开着一个指向暂存文件的路径，
 * 删早了会把用户正在看的预览弄成空白。用 TTL 更安全，也覆盖了
 * "会话没被删除、进程被杀" 的残留。
 */
const STAGED_TTL_MS = 24 * 60 * 60 * 1000
/** 扫描节流：每个 store 实例最多半小时扫一次，避免每次预览都遍历目录。 */
const SWEEP_INTERVAL_MS = 30 * 60 * 1000

/** 桌面仅接收经 Core 授权传输的内容，绝不把远端路径解析为本地路径。 */
export class CoreHostContentStore {
  private readonly staged = new Map<string, StagedContent>()
  private lastSweepAt = 0
  constructor(private readonly cacheRoot: string) {}

  async stage(coreId: string, sessionId: string, content: CoreHostContent): Promise<StagedContent> {
    if (!coreId || !sessionId || !content || typeof content.name !== 'string' || !content.name
      || content.name.length > 240 || /[\\/:\x00-\x1f]/.test(content.name) || content.name === '.' || content.name === '..'
      || typeof content.base64 !== 'string' || content.base64.length > 24 * 1024 * 1024
      || !Number.isInteger(content.byteLength) || content.byteLength < 0 || content.byteLength > 16 * 1024 * 1024
      || !/^[a-f0-9]{64}$/.test(content.sha256)) throw new Error('Core 预览内容无效')
    const bytes = Buffer.from(content.base64, 'base64')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (bytes.byteLength !== content.byteLength || digest !== content.sha256) throw new Error('Core 预览内容校验失败')
    const scope = createHash('sha256').update(JSON.stringify([coreId, sessionId])).digest('hex')
    const key = `${scope}:${digest}:${content.name}`
    const existing = this.staged.get(key)
    if (existing) return existing
    const dir = join(this.cacheRoot, scope, digest)
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, content.name)
    await writeFile(filePath, bytes, { mode: 0o600 })
    const entry = { filePath, sha256: digest }
    this.staged.set(key, entry)
    // 回收失败不能影响本次预览：后台执行、异常吞掉。
    void this.sweepStale()
    return entry
  }

  /** 仅清除此实例管理的传输缓存；cacheRoot 必须由桌面提供独立临时目录。 */
  async clearSession(coreId: string, sessionId: string): Promise<void> {
    const scope = createHash('sha256').update(JSON.stringify([coreId, sessionId])).digest('hex')
    await rm(join(this.cacheRoot, scope), { recursive: true, force: true })
    for (const key of this.staged.keys()) if (key.startsWith(`${scope}:`)) this.staged.delete(key)
  }

  /**
   * 清理超过 TTL 的暂存目录。
   *
   * 之前 `clearSession` 全仓无调用方，暂存文件只增不减（每次预览都在临时目录里留一份
   * 16MB 上限的副本）。这里不按会话删除而是按时间回收，避免删掉用户正在看的预览。
   */
  async sweepStale(now = Date.now()): Promise<void> {
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return
    this.lastSweepAt = now
    const cutoff = now - STAGED_TTL_MS
    let scopes
    try {
      scopes = await readdir(this.cacheRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const scope of scopes) {
      if (!scope.isDirectory()) continue
      const scopeDir = join(this.cacheRoot, scope.name)
      let digests
      try {
        digests = await readdir(scopeDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const digest of digests) {
        if (!digest.isDirectory()) continue
        const dir = join(scopeDir, digest.name)
        try {
          const info = await stat(dir)
          if (info.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true })
        } catch {
          // 已被并发删除或不可读：跳过，不影响其它目录。
        }
      }
      // 子目录全被回收后把空的 scope 目录也删掉，避免临时目录里堆空壳。
      try {
        const remaining = await readdir(scopeDir)
        if (remaining.length === 0) await rm(scopeDir, { recursive: true, force: true })
      } catch {
        // 不存在或不可读：忽略。
      }
    }
    // 进程内缓存同步失效：文件可能已不存在，下次调用会重新暂存。
    for (const key of this.staged.keys()) {
      const filePath = this.staged.get(key)?.filePath
      if (!filePath) continue
      try { await stat(filePath) } catch { this.staged.delete(key) }
    }
  }
}
