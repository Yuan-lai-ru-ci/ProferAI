import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ResourceApproval } from './acp-resources'

// Pi 会把特殊空格转换为 ASCII 空格，不能让检查和实际执行指向不同路径。
const ambiguous = /[\x00-\x1f\x7f\u00a0\u2000-\u200a\u202f\u205f\u3000]/u

export function directoryCandidates(cwd: string, requested: readonly string[]) {
  const seen = new Set([realpathSync(cwd)])
  const result: string[] = []
  for (const path of requested) {
    if (!isAbsolute(path) || !statSync(path).isDirectory()) throw new Error('额外目录必须是存在的绝对目录')
    const root = realpathSync(path)
    if (ambiguous.test(root)) throw new Error('额外目录路径含歧义字符')
    if (!seen.has(root)) { seen.add(root); result.push(root) }
  }
  return result
}

// 对尚不存在的写入目标，从最近的真实父目录还原。悬空链接、非目录父级、异常路径均拒绝。
function resolveTarget(path: string, write: boolean) {
  const suffix: string[] = []
  let existing = path
  while (write && !lstatSync(existing, { throwIfNoEntry: false })) {
    if (existing === dirname(existing)) throw new Error('目录不可用')
    suffix.unshift(basename(existing))
    existing = dirname(existing)
  }
  const actual = realpathSync(existing)
  if (suffix.length && !statSync(actual).isDirectory()) throw new Error('父目录不可用')
  return join(actual, ...suffix)
}

function unchanged(root: string) {
  try { return realpathSync(root) === root && statSync(root).isDirectory() }
  catch { return false }
}

/** 候选已在 new/load/resume 时规范化。每轮单独确认，不把上轮批准当作本轮权限。 */
export async function authorizeDirectories(cwd: string, candidates: readonly string[], approve: ResourceApproval, signal: AbortSignal) {
  const roots = [cwd]
  for (const root of candidates) {
    signal.throwIfAborted()
    if (!unchanged(root)) continue
    const allowed = await approve(`本轮访问额外目录 · ${root}`, signal)
    signal.throwIfAborted()
    if (allowed && unchanged(root)) roots.push(root)
  }
  // 即使客户端未提供目录或全部拒绝，也必须保留主目录边界。
  return {
    additional: roots.slice(1),
    target(path: string, write: boolean) {
      signal.throwIfAborted()
      const target = resolveTarget(resolve(cwd, path), write)
      if (ambiguous.test(target) || !roots.some(root => {
        const tail = relative(root, target)
        return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep) && unchanged(root)
      })) throw new Error('不在本轮授权目录内')
      return target
    },
  }
}
