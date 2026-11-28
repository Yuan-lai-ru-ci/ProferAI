import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { SDKMessage, SDKUserMessage } from '@profer/shared'
import { readSessionMessagesFromString } from '../../../packages/session-core/src/read'
import { isUserInputMessage } from '../../../packages/session-core/src/group'
import { createAgentPayloadCodec, type PayloadIssue } from '../../../packages/session-store/src/payload-codec'
import { readBlob } from '../../../packages/session-store/src/blob-store'
import { resolveOwnedSessionLayout } from '../../../packages/session-store/src/owned-session-layout'
import { assertValidProjectSessionId } from '../../../packages/session-store/src/project-session-paths'
import type { CoreSessionStore } from './runtime'
import type { CoreWorkspaceStore } from './workspaces'

type IndexedIssue = PayloadIssue & { index: number }
const hash = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}
function keys(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('INVALID_PAYLOAD_REQUEST')
}
/** 明确所属根的普通文件；不跟随根内任一symlink。不是descriptor-relative OS沙箱。 */
function readStoredFile(root: string, path: string): { bytes: Buffer; identity: string } {
  const canonicalRoot = realpathSync(root)
  const rootStat = lstatSync(canonicalRoot)
  if (!rootStat.isDirectory()) throw new Error('INVALID_PAYLOAD_ROOT')
  const rel = relative(resolve(root), path)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('INVALID_PAYLOAD_ROOT')
  const identity = `${canonicalRoot}:${rootStat.dev}:${rootStat.ino}`
  let current = canonicalRoot
  try {
    for (const part of rel.split(sep)) {
      current = join(current, part)
      if (lstatSync(current).isSymbolicLink()) throw new Error('INVALID_PAYLOAD_PATH')
    }
    const fd = openSync(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      if (!fstatSync(fd).isFile()) throw new Error('INVALID_PAYLOAD_FILE')
      return { bytes: readFileSync(fd), identity }
    } finally { closeSync(fd) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: Buffer.alloc(0), identity }
    throw error
  }
}

/** Core-owned Agent正文reader。读取stored投影，不hydrate整历史，也不接受客户端blob身份。 */
export function createCorePayloadReader(options: {
  configDir: string
  sessions: Pick<CoreSessionStore, 'getMeta'>
  workspaces: Pick<CoreWorkspaceStore, 'list'>
  assertReadable?(sessionId: string): void
}) {
  function snapshot(sessionId: string) {
    assertValidProjectSessionId(sessionId)
    options.assertReadable?.(sessionId)
    const meta = options.sessions.getMeta(sessionId)
    if (!meta) throw new Error('SESSION_NOT_FOUND')
    const workspace = options.workspaces.list().find(item => item.id === meta.workspaceId)
    // bindProject 已持久化 canonical 路径；已绑定根不能在读时被快捷换向。
    // OS 的 /tmp、/var 等 aliases 只影响 config 临时根，不作为项目重新授权。
    if (workspace?.storageMode === 'project' && workspace.rootPath) {
      let canonical: string
      try { canonical = realpathSync(workspace.rootPath) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('项目会话根目录不可用')
        throw error
      }
      if (canonical !== resolve(workspace.rootPath)) throw new Error('INVALID_PAYLOAD_ROOT')
    }
    const layout = resolveOwnedSessionLayout(meta, workspace)
    // 使用该Core当次显式layout，绝不按进程级raw-session-ID注册表猜blob根。
    const root = layout.kind === 'project' ? workspace!.rootPath! : options.configDir
    const file = layout.kind === 'project' ? join(layout.dataDir!, 'messages.jsonl') : join(root, 'agent-sessions', `${sessionId}.jsonl`)
    const blobsDir = layout.kind === 'project' ? join(root, '.profer', 'blobs') : join(root, 'blobs')
    const raw = readStoredFile(root, file)
    const codec = createAgentPayloadCodec({
      write() { throw new Error('PAYLOAD_READER_READ_ONLY') },
      read: (_owner, ref) => readBlob({ blobsDir }, ref.hash),
    })
    // 先按原始 LF 切槽位；每行单独验证，坏 UTF-8 不能替换成 U+FFFD 后当成功消息。
    const lines: Buffer[] = []
    let start = 0
    for (let end = 0; end <= raw.bytes.length; end++) {
      if (end !== raw.bytes.length && raw.bytes[end] !== 10) continue
      const line = raw.bytes.subarray(start, end)
      if (line.toString('utf8').trim()) lines.push(line)
      start = end + 1
    }
    const revision = hash(JSON.stringify([meta, layout, raw.identity, hash(raw.bytes)]))
    const parse = (bytes: Buffer, index: number): { message?: SDKMessage; issues: IndexedIssue[] } => {
      const line = bytes.toString('utf8')
      if (!Buffer.from(line, 'utf8').equals(bytes)) return { issues: [{ path: '', code: 'INVALID_UTF8', index }] }
      const parsed = codec.parseStored({ kind: 'agent', id: sessionId }, line)
      if (parsed.ok) return { message: parsed.message, issues: parsed.issues.map(issue => ({ ...issue, index })) }
      const legacy = readSessionMessagesFromString(line)[0]
      if (legacy && (legacy as { _legacy?: boolean })._legacy) return { message: legacy, issues: [] }
      return { issues: parsed.issues.map(issue => ({ ...issue, index })) }
    }
    return { lines, revision, codec, parse }
  }
  return {
    /** Same message projection and revision as paginated history, without a renderer page cap. */
    history(sessionId: string) {
      const stored = snapshot(sessionId)
      return {
        revision: stored.revision,
        *messages() {
          for (const [index, line] of stored.lines.entries()) {
            const item = stored.parse(line, index)
            if (!item.message || item.issues.length) throw new Error('SESSION_HISTORY_INCOMPLETE')
            yield item.message
          }
        },
        async hydrate(message: SDKMessage) {
          const result = await stored.codec.hydrate({ kind: 'agent', id: sessionId }, message)
          if (result.issues.length) throw new Error('SESSION_HISTORY_INCOMPLETE')
          return result.message
        },
        assertCurrent() {
          if (snapshot(sessionId).revision !== stored.revision) throw new Error('PAYLOAD_REVISION_CONFLICT')
        },
      }
    },
    // 当前实现仍完整读取JSONL字节以计算revision；只解析/返回所选页，不宣称bounded I/O。
    page(sessionId: string, input: unknown = {}) {
      keys(input, ['tail', 'before', 'turns'])
      const tail = input.tail ?? 60
      const turns = input.turns
      // turns 与 tail 二选一：前者按“用户+助手对话组”分页，后者是消息条数窗口。
      if (turns !== undefined && input.tail !== undefined) throw new Error('INVALID_PAYLOAD_REQUEST')
      if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 1 || turns > 20)) throw new Error('INVALID_PAYLOAD_REQUEST')
      if (!Number.isSafeInteger(tail) || typeof tail !== 'number' || tail < 1 || tail > 1000
        || input.before !== undefined && (typeof input.before !== 'number' || !Number.isSafeInteger(input.before) || input.before < 0)) throw new Error('INVALID_PAYLOAD_REQUEST')
      const stored = snapshot(sessionId)
      const endIndex = Math.min(input.before as number | undefined ?? stored.lines.length, stored.lines.length)
      // 对话组模式：从尾部向前找第 N 条“真实用户输入”，那是本页开始；tool_result 等 user 消息不算。
      let turnStart: number | undefined
      if (turns !== undefined) {
        let remaining = turns
        for (let index = endIndex - 1; index >= 0; index -= 1) {
          const item = stored.parse(stored.lines[index]!, index)
          if (item.message && item.message.type === 'user' && isUserInputMessage(item.message as SDKUserMessage)) {
            remaining -= 1
            if (remaining === 0) { turnStart = index; break }
          }
        }
        if (turnStart === undefined) turnStart = 0
      }
      const startIndex = turnStart ?? Math.max(0, endIndex - tail)
      const messages: SDKMessage[] = [], messageIndexes: number[] = [], issues: IndexedIssue[] = []
      stored.lines.slice(startIndex, endIndex).forEach((line, index) => {
        const item = stored.parse(line, startIndex + index)
        if (item.message) { messages.push(item.message); messageIndexes.push(startIndex + index) }
        issues.push(...item.issues)
      })
      return { messages, messageIndexes, total: stored.lines.length, startIndex, endIndex, hasMore: startIndex > 0, revision: stored.revision, issues }
    },
    async resolve(input: unknown) {
      keys(input, ['sessionId', 'messageUuid', 'expectedRevision'])
      if (typeof input.sessionId !== 'string' || typeof input.messageUuid !== 'string' || !input.messageUuid || input.messageUuid.length > 256
        || typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision)) throw new Error('INVALID_PAYLOAD_REQUEST')
      const stored = snapshot(input.sessionId)
      if (stored.revision !== input.expectedRevision) throw new Error('PAYLOAD_REVISION_CONFLICT')
      const matches = stored.lines.map((line, index) => stored.parse(line, index))
        .filter(item => item.message && (item.message as { uuid?: string }).uuid === input.messageUuid)
      if (!matches.length) throw new Error('MESSAGE_NOT_FOUND')
      if (matches.length !== 1) throw new Error('PAYLOAD_MESSAGE_ID_CONFLICT')
      const hydrated = await stored.codec.hydrate({ kind: 'agent', id: input.sessionId }, matches[0]!.message!)
      if (snapshot(input.sessionId).revision !== stored.revision) throw new Error('PAYLOAD_REVISION_CONFLICT')
      return { ...hydrated, revision: stored.revision }
    },
  }
}
