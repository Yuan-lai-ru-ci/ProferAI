/**
 * 会话落盘的载荷收敛：超限行截断、大字符串外部化到 blob，以及引用表读取。
 *
 * 写入路径（agent-session-manager 的 appendSDKMessages）与存量整理（agent-session-compaction）
 * 共用这里的入口。还原（resolveMessageBlobs）仍在 manager，因为它需要 blob 读取。
 */
import type { SDKMessage } from '@profer/shared'
import { SESSION_BLOB_REFS_FIELD, SESSION_BLOB_MISSING_FIELD, readSessionBlobRefs } from '@profer/shared'
import { writeBlobSync } from './blob-store'
import { createSessionPayloadCodec, setPayloadStringAtPath } from '../../../../../packages/session-store/src/payload-codec'

/** 单条 SDKMessage 序列化后最大长度（UTF-16 code units，超出则截断内容） */
/** 落盘规则：单条消息序列化后的字符上限。写入路径与存量迁移共用此常量。 */
export const MAX_SDK_MESSAGE_LENGTH = 256 * 1024 // ~256K chars
/** 截断后保留的预览文本长度 */
const TRUNCATED_PREVIEW_LENGTH = 2000

/**
 * 按落盘规则收敛一条**已序列化**的会话行；未超限则原样返回。
 *
 * 写入路径（`appendSDKMessages` / `serializeSDKMessageForStorage`）与存量迁移
 * （`oversized-session-migration`）共用这一个入口。此前同一套规则散在两处内联，
 * 正是「各自漏一处」的温床——补 4 个覆盖缺口时已吃过一次这个亏。
 */
export function sanitizeSerializedSessionLine(line: string, sessionId?: string): string {
  if (line.length <= MAX_SDK_MESSAGE_LENGTH) return line

  let message: SDKMessage
  try {
    message = JSON.parse(line) as SDKMessage
  } catch {
    // 损坏行不在这里处理（迁移侧会记为 skipped）；原样返回，避免二次破坏
    return line
  }

  const sanitized = JSON.stringify(sanitizeOversizedMessage(message, line.length))
  if (sanitized.length > MAX_SDK_MESSAGE_LENGTH) {
    console.warn(
      `[Agent 会话] 消息截断后仍超限 (${(sanitized.length / 1024).toFixed(0)}K chars)${sessionId ? `, session=${sessionId}` : ''}`,
    )
  }
  return sanitized
}

// ===== 大载荷外部化（把载荷搬出 JSONL 行，而不是删掉） =====

/**
 * 消息级引用表字段名。放在消息顶层，不影响任何已有字段。
 * 为什么不把字段本身换成对象：那会把类型从 string 变成联合类型，
 * 老版本读到新数据会渲染成 `[object Object]` 甚至崩；
 * 保持 string（值为片段）则老代码只是显示得短一点——降级而非崩坏。
 */
export const BLOB_REFS_FIELD = SESSION_BLOB_REFS_FIELD
/** 还原失败时记录缺失引用，供上层提示「原文不可用」 */
export const BLOB_REFS_MISSING_FIELD = SESSION_BLOB_MISSING_FIELD

/** Compatibility alias; the shared codec owns extraction and safe path application. */
export type StoredBlobRef = import('@profer/shared').SessionBlobRef
export function setStringAtPath(root: unknown, path: string, value: string): boolean {
  return !!root && typeof root === 'object' && setPayloadStringAtPath(root, path, value)
}

/**
 * 把超限行里的超大字符串搬到 blob，行内只留片段 + 引用。
 *
 * 规则（用户 2026-09-17 确认）：
 * 1. 行未超限 → 原样返回，**一个字节都不动**
 * 2. 超了 → 从最大字符串开始抽，原位留前 2000 字片段，再量一次，还超就继续抽
 * 3. 无法完整收敛或 blob 写失败 → 明确失败；正常写入绝不截断兜底
 *
 * 为什么「从最大开始抽」：抽一个 12 MB 的字符串就解决问题，不需要动其他字段，干预面最小。
 */
export function externalizeSerializedSessionLine(
  line: string, sessionId?: string, _options: { strict?: boolean } = {},
): string {
  const codec = createSessionPayloadCodec<Record<string, unknown>>({
    write: (_owner, content) => writeBlobSync(content, sessionId),
    read: async () => null, // hydration remains host-owned
  }, { isMessage: (value): value is Record<string, unknown> => isPlainRecord(value) })
  return codec.externalizeLine({ kind: 'agent', id: sessionId ?? '' }, line)
}

/**
 * 从一条**已序列化**的会话行里读出引用表。
 * 供存量迁移统计「本次搬了多少载荷」使用；解析失败返回空数组（不抛异常）。
 * 复用 shared 的 readSessionBlobRefs，避免同一形状在两处各自实现。
 */
export function readSerializedBlobRefs(line: string): StoredBlobRef[] {
  try {
    return readSessionBlobRefs(JSON.parse(line)) as StoredBlobRef[]
  } catch {
    return []
  }
}

/** 递归收敛 tool_use_result 时的最大深度，防止异常结构导致栈过深 */
const MAX_TOOL_RESULT_SANITIZE_DEPTH = 8

/**
 * 逐级收紧时的字符串阈值下限。
 * 低于它就不再继续收紧，避免把正常长度的内容也切碎。
 */
const MIN_SANITIZE_STRING_THRESHOLD = 4000

/** 逐级收紧的最大轮数（128K → 32K → 8K → 4K） */
const MAX_SANITIZE_ATTEMPTS = 4

/** 仅普通对象（排除数组与 null），供结构化载荷遍历使用 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 递归收敛结构化的工具结果载荷。
 *
 * Pi runtime 会把 tool_result 的完整 details 作为顶层 `tool_use_result` 落盘
 * （见 pi-message-adapter.ts），它与 message.content 等量，实测单条最大约 12 MB
 * （整页 HTML、PDF 的 base64、内嵌图片）。这里用与 message.content 同一套规则处理：
 * 超过阈值的字符串截断为预览 + 说明。
 *
 * 渲染侧只有 parseAgentImageAttachmentDetails 会读它，而该函数提取的是
 * localPath / filename / mediaType 这类路径型标记，不依赖超长字符串，因此截断安全。
 */
function sanitizeToolResultPayload(
  payload: unknown,
  truncationThreshold: number,
  truncationNote: string,
  depth = 0,
): unknown {
  if (depth > MAX_TOOL_RESULT_SANITIZE_DEPTH) return payload
  if (typeof payload === 'string') {
    return payload.length > truncationThreshold
      ? payload.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote
      : payload
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeToolResultPayload(item, truncationThreshold, truncationNote, depth + 1))
  }
  if (!isPlainRecord(payload)) return payload

  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    sanitized[key] = sanitizeToolResultPayload(value, truncationThreshold, truncationNote, depth + 1)
  }
  return sanitized
}

/**
 * 按给定字符串阈值就地收敛一份消息副本（调用方保证 clone 是可安全修改的深拷贝）。
 * 处理四类膨胀源：超长 text block、超大 tool_result、内嵌 base64 图片、
 * 以及顶层 tool_use_result 副本（message.content 的等量拷贝）。
 */
function applyOversizedSanitization(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  clone: any,
  truncationNote: string,
  truncationThreshold: number,
): SDKMessage {
  // 顶层 tool_use_result 是 tool_result 正文的完整副本，必须与 message.content 同规则处理，
  // 否则即使正文被截断，整行依然超限（实测 161/250 条巨型行涉此，72 条仅副本就超限）。
  if (clone.tool_use_result !== undefined) {
    clone.tool_use_result = sanitizeToolResultPayload(clone.tool_use_result, truncationThreshold, truncationNote)
  }
  if (clone.toolUseResult !== undefined) {
    clone.toolUseResult = sanitizeToolResultPayload(clone.toolUseResult, truncationThreshold, truncationNote)
  }

  const content = clone.message?.content
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const block = content[i]
      if (!block || typeof block !== 'object') continue

      // 截断超长 text block
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > truncationThreshold) {
        block.text = block.text.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote
      }

      // 截断超大 tool_result
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string' && block.content.length > truncationThreshold) {
          block.content = block.content.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote
        }
        if (Array.isArray(block.content)) {
          block.content = block.content.map((item: Record<string, unknown>) => {
            // 剥离 base64 图片数据。两种结构并存：Anthropic 风格 { source: { data } }
            // 与 Pi 风格 { data } —— 后者此前漏处理，实测约 95 MB 未收敛。
            if (item?.type === 'image') {
              const source = item.source as Record<string, unknown> | undefined
              const data = typeof item.data === 'string'
                ? item.data
                : typeof source?.data === 'string'
                  ? String(source.data)
                  : undefined
              if (data) {
                return { type: 'image', _truncated: true, _originalLength: data.length }
              }
            }
            // 嵌套在数组里的 text block 此前不受限，同样按阈值截断
            if (item?.type === 'text' && typeof item.text === 'string' && item.text.length > truncationThreshold) {
              return { ...item, text: item.text.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote }
            }
            return item
          })
        }
      }
    }
  }

  // 截断 error.message
  if (clone.error && typeof clone.error === 'object' && typeof clone.error.message === 'string' && clone.error.message.length > truncationThreshold) {
    clone.error.message = clone.error.message.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote
  }

  return clone as SDKMessage
}

/**
 * 截断超大 SDKMessage 的内容，保留元数据结构。
 *
 * 字符串的“原文长度”与“序列化长度”可能严重不等：含大量控制字符的内容会被 JSON
 * 转义为 \\uXXXX（最多膨胀 6 倍，实测 49K 原文 → 279K JSON）。所以这里不以原文长度
 * 一次定稿，而是按**实际序列化结果**逐级收紧阈值，直到落入上限或到达下限。
 */
function sanitizeOversizedMessage(msg: SDKMessage, originalLength: number): SDKMessage {
  const truncationNote = `\n[内容已截断: 原始 ${(originalLength / 1024).toFixed(0)}K chars 超出存储限制]`

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const original: any = JSON.parse(JSON.stringify(msg))
  let threshold = MAX_SDK_MESSAGE_LENGTH / 2
  let result = applyOversizedSanitization(JSON.parse(JSON.stringify(original)), truncationNote, threshold)

  for (let attempt = 1; attempt < MAX_SANITIZE_ATTEMPTS; attempt++) {
    if (JSON.stringify(result).length <= MAX_SDK_MESSAGE_LENGTH) return result
    if (threshold <= MIN_SANITIZE_STRING_THRESHOLD) return result
    threshold = Math.max(MIN_SANITIZE_STRING_THRESHOLD, Math.floor(threshold / 4))
    result = applyOversizedSanitization(JSON.parse(JSON.stringify(original)), truncationNote, threshold)
  }

  return result
}
