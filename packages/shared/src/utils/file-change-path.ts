import { normalizePathForCompare } from './normalize-path'

/** 调用方先按执行目录解析相对路径。会话目录本身可承载交付物，只隐藏内部子目录。 */
export function isInternalChipPath(path: string, storageDir?: string): boolean {
  const normalized = normalizePathForCompare(path)
  const root = storageDir && normalizePathForCompare(storageDir)
  const windows = /^(?:[a-z]:\/|\/\/)/i.test(normalized)
  const target = windows ? normalized.toLowerCase() : normalized
  const prefix = windows ? root?.toLowerCase() : root
  // managed 的绝对路径本身可能含 ~/.profer；不要把祖先目录或其他工作区误当作草稿。
  const inside = !!prefix && target.startsWith(`${prefix}/`)
  const local = inside ? target.slice(prefix.length + 1) : target
  const sibling = !!prefix && target.startsWith(`${prefix}-`)
  return !sibling && /(?:^|\/)(?:\.context|\.claude|\.runtime|\.git|\.profer-pi-checkpoints)(?:\/|$)/i.test(local)
    || (inside && /(?:^|\/)\.profer(?:\/|$)/i.test(local))
    || /(?:^|\/)\.profer\/sessions\//i.test(local)
}
