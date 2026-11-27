/**
 * 会话存储中「大载荷外部化」的字段契约。
 *
 * 落盘时，超过行上限的消息里的大字符串会被搬到 blob（内容寻址存储），
 * 行内只留片段，并在消息顶层写一份引用表。渲染层在用户点击「加载全文」时，
 * 按这份引用表把片段换回原文。
 *
 * 字段名必须两边共用**同一个常量**：历史上「同一套规则散在多处、各自漏一处」
 * 已经造成过一次事故（落盘截断的 4 个覆盖缺口），这里不重蹈。
 */

/** 消息顶层的引用表字段名 */
export const SESSION_BLOB_REFS_FIELD = '_proferBlobs'

/**
 * Chat 写入当前不做外部化：Chat 还没有 payload resolve /「加载全文」通道，
 * 一旦把正文换成预览，普通读取、搜索、迁移和后续模型历史都会静默丢内容。
 * Agent 有 hydrate 读路径，继续按各自预算外部化。
 */
export const CHAT_INLINE_PAYLOAD_MAX_LENGTH = Number.MAX_SAFE_INTEGER

/** 还原失败时记录缺失引用的字段名（渲染层据此提示「原文不可用」） */
export const SESSION_BLOB_MISSING_FIELD = '_proferBlobsMissing'

/** 引用表里的一条 */
export interface SessionBlobRef {
  /** 相对消息根的对象路径，如 `tool_use_result.content[0].text` */
  path: string
  /** 内容哈希，形如 `sha256:<hex>` */
  hash: string
  /** 原始字符串长度（chars） */
  chars: number
  /** 原始字符串字节数 */
  bytes: number
}

/** 从消息里读出引用表；没有或形状不对时返回空数组 */
export function readSessionBlobRefs(message: unknown): SessionBlobRef[] {
  if (typeof message !== 'object' || message === null) return []
  const refs = (message as Record<string, unknown>)[SESSION_BLOB_REFS_FIELD]
  if (!Array.isArray(refs)) return []
  return refs.filter(
    (ref): ref is SessionBlobRef =>
      typeof ref === 'object' && ref !== null
      && typeof (ref as SessionBlobRef).path === 'string'
      && typeof (ref as SessionBlobRef).hash === 'string',
  )
}

export interface SessionPayloadIssue { path: string; code: string }
export type StrictSessionBlobRefs =
  | { ok: true; refs: readonly SessionBlobRef[] }
  | { ok: false; issues: readonly SessionPayloadIssue[] }

/** Fully consumes the legacy dotted/bracket grammar. Never traverses prototypes. */
export function parseSessionBlobPath(path: string): readonly string[] | undefined {
  if (!path || /^[.\[]/.test(path) || path.length > 4096 || /[\u0000-\u001f\u007f:]/.test(path)) return undefined
  const parts: string[] = []
  const pattern = /(?:^|\.)([^.\[\]\s/\\]+)|\[(0|[1-9]\d*)\]/gy
  let end = 0
  while (end < path.length) {
    pattern.lastIndex = end
    const match = pattern.exec(path)
    if (!match) return undefined
    const part = match[1] ?? match[2]!
    if (['__proto__', 'prototype', 'constructor'].includes(part) || (match[2] && !Number.isSafeInteger(Number(part)))) return undefined
    parts.push(part); end = pattern.lastIndex
    if (parts.length > 64) return undefined
  }
  return parts
}

/** Unlike the compatibility reader, malformed presence is never treated as no refs. */
export function validateSessionBlobRefs(message: unknown): StrictSessionBlobRefs {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return { ok: false, issues: [{ path: '', code: 'INVALID_MESSAGE' }] }
  if (!Object.hasOwn(message, SESSION_BLOB_REFS_FIELD)) return { ok: true, refs: [] }
  const refs = (message as Record<string, unknown>)[SESSION_BLOB_REFS_FIELD]
  if (!Array.isArray(refs)) return { ok: false, issues: [{ path: SESSION_BLOB_REFS_FIELD, code: 'INVALID_REFS' }] }
  const issues: SessionPayloadIssue[] = [], valid: SessionBlobRef[] = []
  const seen: string[][] = []
  for (const item of refs) {
    if (!item || typeof item !== 'object') { issues.push({ path: '', code: 'INVALID_REF' }); continue }
    const ref = item as SessionBlobRef, tokens = typeof ref.path === 'string' ? parseSessionBlobPath(ref.path) : undefined
    if (!tokens || tokens[0] === SESSION_BLOB_REFS_FIELD || tokens[0] === SESSION_BLOB_MISSING_FIELD
      || typeof ref.hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.hash)
      || !Number.isSafeInteger(ref.chars) || ref.chars < 0 || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
      issues.push({ path: typeof ref.path === 'string' ? ref.path : '', code: 'INVALID_REF' }); continue
    }
    if (seen.some(other => other.slice(0, Math.min(other.length, tokens.length)).every((part, i) => tokens[i] === part))) {
      issues.push({ path: ref.path, code: 'OVERLAPPING_REF' }); continue
    }
    seen.push([...tokens]); valid.push(ref)
  }
  return issues.length ? { ok: false, issues } : { ok: true, refs: valid }
}
