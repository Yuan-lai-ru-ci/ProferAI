/**
 * Shadow Git 编辑集采集的「本轮受控写入」账本。
 *
 * Pi 每轮全量 walk 工作区（本机真机 4.3 万文件 ≈ 2–4s）只为拿到「这一轮改了什么」，
 * 代价与收益完全不成比例。provider 的 `onFileMutation` 已经给出了受控写入的前后字节，
 * 把这些字节按路径收起来，轮末一次 `captureEdits` 就够——成本只跟改了几个文件有关。
 *
 * 边界（与 Core 的 Pi 编辑集一致）：
 * - 只收 `controlled-write` 且已完成的写入；Bash / 外部进程的变更没有可信前后字节，
 *   不进入编辑集（它们本来也只能算 unconfirmed）。
 * - 同一路径多次写：before 保留最早的一份，after 用最新的一份；写后又被删掉时
 *   after 清空，让 captureEdits 把它当删除处理。
 */

import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isWithinPath, type ShadowFileEdit, type ShadowRoot } from '@profer/session-store'

/** 一条编辑集事实：绝对路径 + 受控写入前后的字节（缺席表示新建/删除）。 */
export interface ShadowEditFact {
  path: string
  observed?: boolean
  before?: Uint8Array
  after?: Uint8Array
}

export interface ShadowEditSink {
  /** 记一次受控写入；同一路径会合并。 */
  record(fact: ShadowEditFact): void
  /** 按首次出现顺序导出。 */
  list(): ShadowEditFact[]
  size(): number
}

export function createShadowEditSink(): ShadowEditSink {
  const byPath = new Map<string, ShadowEditFact>()
  return {
    record(fact) {
      const key = resolve(fact.path)
      const existing = byPath.get(key)
      if (!existing) {
        byPath.set(key, { ...fact, path: key })
        return
      }
      if (fact.observed) existing.observed = true
      // before 只认第一次（本轮之前的真实状态）；after 跟最新；undefined 表示最终被删除。
      if (fact.after !== undefined) existing.after = fact.after
      else delete existing.after
    },
    list: () => [...byPath.values()],
    size: () => byPath.size,
  }
}

/**
 * 把「绝对路径 + 前后字节」映射成仓库需要的 `ShadowFileEdit`。
 *
 * 只认落在本轮根集合内的路径；同一路径多次出现仍按 before 最早 / after 最新合并
 * （sink 已按绝对路径合并过，这里再兜一层根映射带来的重复）。
 */
/**
 * 把绝对路径规范到与根同一形态（macOS 的 /var 是 /private/var 的链接）。
 *
 * 文件已被删除时 realpath 会失败：退到「父目录 realpath + 文件名」，
 * 这样删除事实也能映射回根，而不是因为路径写法不同被静默丢弃。
 */
function canonicalizeLoose(pathValue: string): string {
  const absolute = resolve(pathValue)
  try {
    return realpathSync(absolute)
  } catch {
    try {
      return join(realpathSync(dirname(absolute)), basename(absolute))
    } catch {
      return absolute
    }
  }
}

/** 会话中的普通产物可恢复；与文件端口相同的私有路径继续受保护。 */
export function isSessionRecoveryFile(storageDir: string, path: string): boolean {
  const local = relative(storageDir, path)
  return !!local && !isAbsolute(local) && !local.split(/[\\/]/).some(part =>
    ['..', '.git', '.runtime', '.profer', '.context', '.claude'].includes(part.toLowerCase()))
}

export function mapEditFactsToShadowEdits(
  roots: readonly ShadowRoot[],
  facts: readonly ShadowEditFact[],
): ShadowFileEdit[] {
  const edits = new Map<string, ShadowFileEdit>()
  for (const fact of facts) {
    if (fact.before === undefined && fact.after === undefined) continue
    const absolute = canonicalizeLoose(fact.path)
    const root = roots.find(candidate => candidate.rootPath !== absolute && isWithinPath(candidate.rootPath, absolute))
    if (!root) continue
    const relativePath = relative(root.rootPath, absolute)
    if (!relativePath || isAbsolute(relativePath) || relativePath.startsWith('..')) continue
    const normalized = relativePath.replace(/\\/g, '/')
    const key = `${root.rootId}\u0000${normalized}`
    const existing = edits.get(key)
    if (!existing) {
      edits.set(key, {
        rootId: root.rootId,
        rootPath: root.rootPath,
        relativePath: normalized,
        ...(fact.before !== undefined ? { before: fact.before } : {}),
        ...(fact.after !== undefined ? { after: fact.after } : {}),
      })
      continue
    }
    if (fact.after !== undefined) existing.after = fact.after
    else delete existing.after
  }
  return [...edits.values()]
}
