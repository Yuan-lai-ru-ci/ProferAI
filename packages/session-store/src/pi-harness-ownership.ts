/**
 * Pi harness 账本归属校验（只读、宿主无关）。
 *
 * “存量缺 agentRuntime 标记”的会话只有在受管目录内的 harness 账本首条事件是真实 Pi harness 事件、
 * 且 `sessionId` 精确等于本会话 ID 时，才算是可据以推断为 Pi 的证据。
 * 只读、不改文件；空文件、别的会话的账本、非法 version/type、symlink 出界都不算。
 */
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

/** 与 packages/agent-provider-pi/src/harness/types.ts 的 PI_HARNESS_EVENT_VERSION 一致。 */
const PI_HARNESS_EVENT_VERSION = 1 as const

/** 与 PiHarnessEvent.type 联合逐项一致；未知类型不算真实事件。 */
const PI_HARNESS_EVENT_TYPES = [
  'goal_created',
  'task_focus_changed',
  'turn_started',
  'turn_state_changed',
  'tool_fact_recorded',
  'verification_state_changed',
  'governor_candidate_recorded',
  'manual_candidate_continued',
  'goal_paused',
  'goal_settled',
] as const
const EVENT_KINDS: ReadonlySet<string> = new Set<string>(PI_HARNESS_EVENT_TYPES)

/** 真实事件的结构校验：version/type 白名单 + 必要字段类型。 */
function isPiHarnessEvent(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return event.version === PI_HARNESS_EVENT_VERSION
    && typeof event.eventId === 'string' && event.eventId.length > 0
    && typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
    && typeof event.sessionId === 'string' && event.sessionId.length > 0
    && typeof event.goalId === 'string' && event.goalId.length > 0
    && typeof event.type === 'string' && EVENT_KINDS.has(event.type)
    && !!event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
}

/** 文件路径的 realpath 必须仍在给定根内（防止 symlink / 祖先目录指向根外）。 */
function isWithinRoot(root: string, file: string): boolean {
  let realRoot: string
  let realFile: string
  try {
    realRoot = realpathSync(root)
    realFile = realpathSync(file)
  } catch {
    return false
  }
  const rel = relative(realRoot, realFile)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
}

/** 读取文件首行（跳过空行）并解析为 JSON；损坏或读不到返回 undefined。只读前 64KB。 */
function readFirstJsonLine(filePath: string): unknown {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.alloc(64 * 1024)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    for (const line of buffer.toString('utf8', 0, bytes).replace(/^\uFEFF/, '').split('\n')) {
      if (!line.trim()) continue
      try { return JSON.parse(line) as unknown } catch { return undefined }
    }
    return undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
  }
}

/**
 * 给定 harness 账本文件路径，核验它是否属于 `sessionId`：
 * - 必须是普通文件；不允许是符号链接（含根内指向，避免边界绕过）；
 * - 给了 `root` 时，realpath 必须仍在根内；
 * - 非空；首条非空行必须是合法 Pi harness 事件，且 `sessionId === sessionId`。
 */
export function harnessFileOwnsSession(filePath: string, sessionId: string, root?: string): boolean {
  try {
    if (root !== undefined && !isWithinRoot(root, filePath)) return false
    if (lstatSync(filePath).isSymbolicLink()) return false
    const info = statSync(filePath)
    if (!info.isFile() || info.size === 0) return false
  } catch {
    return false
  }
  const first = readFirstJsonLine(filePath)
  if (!isPiHarnessEvent(first)) return false
  return (first as { sessionId: string }).sessionId === sessionId
}

/** 真实布局：`<dataDir>/<id>-pi-harness.jsonl`（项目 dataDir 为 `.profer/sessions/<id>`，managed 为 harnessDir）。 */
function sessionHarnessFile(dataDir: string, sessionId: string): string {
  return join(dataDir, `${sessionId}-pi-harness.jsonl`)
}

/** 项目会话自己的目录：`<root>/.profer/sessions/<id>` → 其下 `<id>-pi-harness.jsonl`（对照 paths.ts:92）。 */
export function existingHarnessOwnsSession(dataDir: string, sessionId: string, root?: string): boolean {
  const file = sessionHarnessFile(dataDir, sessionId)
  if (!existsSync(file)) return false
  return harnessFileOwnsSession(file, sessionId, root)
}
