import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { preparePiNativeRewind, replacePiNativeTranscript } from '@profer/agent-provider-pi'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'
import { nativeFile } from './embedded-history'
import { sessionImages } from './embedded-images'

/**
 * ACP 会话历史（fork / rewind / 侧聊）的纯规则与原生 Pi 分支操作。
 *
 * SDK 内部用户消息定位规则（客户端分叉另外使用助手回复 ID）：
 * - `messageFingerprint` 是用户文本 UTF-8 的 `sha256:<hex>`；
 * - `messageOccurrence` 是从 1 开始、在该会话相同指纹的用户消息中的出现次序。
 */

export type AcpOrigin = {
  id: string
  configRoot: string
  cwd: string
  /** 侧聊专属临时分支：parentId 是创建它的主会话 ID。 */
  side?: { parentId: string }
}

export type AcpMessagePoint = {
  messageFingerprint: string
  messageOccurrence: number
}

export type NativeBranch = {
  file: string
  sessionId: string
  entryIds: Set<string>
}

type ContentBlock = Record<string, unknown>
type MessageMeta = SDKMessage & {
  message?: { content?: unknown }
  uuid?: unknown
  parent_tool_use_id?: unknown
  isSynthetic?: unknown
  isReplay?: unknown
  _partial?: unknown
  _provenance?: { runId?: unknown }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export function acpOriginOf(session: AgentSessionMeta): AcpOrigin | undefined {
  const origin = asRecord((session as AgentSessionMeta & { acpOrigin?: unknown }).acpOrigin)
  if (!origin || typeof origin.id !== 'string' || typeof origin.configRoot !== 'string' || typeof origin.cwd !== 'string') return undefined
  const side = asRecord(origin.side)
  if (origin.side !== undefined && (!side || typeof side.parentId !== 'string' || !side.parentId.trim() || side.parentId.length > 128 || side.parentId === origin.id)) {
    return undefined
  }
  return {
    id: origin.id,
    configRoot: origin.configRoot,
    cwd: origin.cwd,
    ...(side ? { side: { parentId: side.parentId as string } } : {}),
  }
}

export function isAcpSide(session: AgentSessionMeta): boolean {
  return acpOriginOf(session)?.side !== undefined
}

export function validateMessagePoint(value: unknown): AcpMessagePoint {
  const point = asRecord(value)
  if (!point) throw new Error('消息定位参数无效')
  const { messageFingerprint, messageOccurrence } = point
  if (typeof messageFingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(messageFingerprint)) {
    throw new Error('消息指纹无效')
  }
  if (typeof messageOccurrence !== 'number' || !Number.isSafeInteger(messageOccurrence) || messageOccurrence < 1) {
    throw new Error('消息出现次序无效')
  }
  return { messageFingerprint, messageOccurrence }
}

function contentOf(message: SDKMessage): unknown {
  return (message as MessageMeta).message?.content
}

function hasOnlyToolResults(content: unknown): boolean {
  return Array.isArray(content) && content.length > 0
    && content.every(block => asRecord(block)?.type === 'tool_result')
}

/** 用户发出的文本投影：按内容顺序拼接文本块，图片等非文本块不参与（与 ACP prompt 的 prompt 投影一致）。 */
export function userMessageText(message: SDKMessage): string {
  const content = contentOf(message)
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    const record = asRecord(block)
    return record?.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).join('')
}

/** 被截掉的「用户消息」：排除纯工具结果，保留所有用户输入（含合成/注入标记）。 */
export function isUserPromptMessage(message: SDKMessage): boolean {
  if (message.type !== 'user') return false
  const content = contentOf(message)
  if (typeof content === 'string') return true
  if (!Array.isArray(content)) return false
  return !hasOnlyToolResults(content)
}

/** 参与指纹匹配和回合划分的可见用户消息：排除工具结果、子消息和合成/回放消息。 */
export function isVisibleUserMessage(message: SDKMessage): boolean {
  if (!isUserPromptMessage(message)) return false
  const meta = message as MessageMeta
  if (meta.parent_tool_use_id || meta.isSynthetic || meta.isReplay) return false
  return true
}

export function messageUuid(message: SDKMessage): string | undefined {
  const uuid = (message as MessageMeta).uuid
  return typeof uuid === 'string' && uuid ? uuid : undefined
}

export function textFingerprint(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/** 找到 point 指向的用户消息下标；找不到（指纹不符或出现次数耗尽）直接报错。 */
export function findUserMessageIndex(messages: readonly SDKMessage[], point: AcpMessagePoint): number {
  const target = validateMessagePoint(point)
  let occurrence = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!isVisibleUserMessage(message)) continue
    if (textFingerprint(userMessageText(message)) !== target.messageFingerprint) continue
    occurrence += 1
    if (occurrence === target.messageOccurrence) return index
  }
  throw new Error('找不到对应的用户消息')
}

function provenanceRunId(message: SDKMessage): string | undefined {
  const runId = (message as MessageMeta)._provenance?.runId
  return typeof runId === 'string' && runId ? runId : undefined
}

/** 回合起点：包含紧邻该用户消息、属于同一 run 的触发/系统提示（例如「外部请求」）。 */
export function turnStartIndex(messages: readonly SDKMessage[], userIndex: number): number {
  const runId = provenanceRunId(messages[userIndex]!)
  let start = userIndex
  if (!runId) return start
  while (start > 0) {
    const previous = messages[start - 1]!
    if (isVisibleUserMessage(previous) || provenanceRunId(previous) !== runId) break
    start -= 1
  }
  return start
}

/** 回合终点（不含）：下一条可见用户消息所在回合的起点，或消息末尾。 */
export function turnEndIndex(messages: readonly SDKMessage[], userIndex: number): number {
  let next = userIndex + 1
  while (next < messages.length && !isVisibleUserMessage(messages[next]!)) next += 1
  return next < messages.length ? turnStartIndex(messages, next) : messages.length
}

export interface ForkSelection {
  retained: SDKMessage[]
  anchor?: { uuid: string; entryId: string }
}

export function lastAssistantAnchor(
  messages: readonly SDKMessage[],
  bindings: Readonly<Record<string, string>>,
  from = 0,
  to = messages.length,
): { uuid: string; entryId: string } | undefined {
  for (let index = to - 1; index >= from; index -= 1) {
    const message = messages[index]!
    if (message.type !== 'assistant' || (message as MessageMeta)._partial) continue
    const uuid = messageUuid(message)
    const entryId = uuid ? bindings[uuid] : undefined
    if (uuid && entryId) return { uuid, entryId }
  }
  return undefined
}

/** 默认完整分叉：保留全部消息，但最后一轮必须已有可绑定到原生历史的回复。 */
export function selectFullFork(messages: readonly SDKMessage[], bindings: Readonly<Record<string, string>>): ForkSelection {
  if (messages.length === 0) return { retained: [] }
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isVisibleUserMessage(messages[index]!)) { lastUser = index; break }
  }
  if (lastUser < 0) {
    const anchor = lastAssistantAnchor(messages, bindings)
    if (!anchor) throw new Error('会话还没有可分叉的回复')
    return { retained: [...messages], anchor }
  }
  const anchor = lastAssistantAnchor(messages, bindings, lastUser + 1, messages.length)
  if (!anchor) throw new Error('会话有未完成的回合，无法分叉')
  return { retained: [...messages], anchor }
}

/** 指定用户消息分叉：保留到该消息所在回合的回复结束（包含完整回合）。 */
export function selectPointFork(messages: readonly SDKMessage[], bindings: Readonly<Record<string, string>>, point: AcpMessagePoint): ForkSelection {
  const index = findUserMessageIndex(messages, point)
  const end = turnEndIndex(messages, index)
  const anchor = lastAssistantAnchor(messages, bindings, index + 1, end)
  if (!anchor) throw new Error('该用户消息还没有完整回复，无法分叉')
  return { retained: messages.slice(0, end), anchor }
}

/**
 * 侧聊分支：未指定 point 时从主会话最近一个完整回合结束处分叉。
 * 主会话正在运行时也成立——末尾尚未落定回复的回合被自然排除。
 */
export function selectSideFork(messages: readonly SDKMessage[], bindings: Readonly<Record<string, string>>, point?: AcpMessagePoint): ForkSelection {
  if (point !== undefined) return selectPointFork(messages, bindings, point)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!isVisibleUserMessage(messages[index]!)) continue
    const end = turnEndIndex(messages, index)
    const anchor = lastAssistantAnchor(messages, bindings, index + 1, end)
    if (anchor) return { retained: messages.slice(0, end), anchor }
  }
  throw new Error('主会话还没有完整回合，无法创建侧聊')
}

/** 只保留仍在分支祖先链上的 assistant 绑定。 */
export function bindingsForBranch(
  messages: readonly SDKMessage[],
  sourceBindings: Readonly<Record<string, string>>,
  entryIds: ReadonlySet<string>,
): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const message of messages) {
    if (message.type !== 'assistant') continue
    const uuid = messageUuid(message)
    const entryId = uuid ? sourceBindings[uuid] : undefined
    if (uuid && entryId && entryIds.has(entryId)) kept[uuid] = entryId
  }
  return kept
}

/** 只保留消息前缀里 assistant 的绑定（用于运行中会话的侧聊校验，不信任尚未落盘的后续绑定）。 */
export function bindingsForMessages(messages: readonly SDKMessage[], sourceBindings: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const message of messages) {
    if (message.type !== 'assistant') continue
    const uuid = messageUuid(message)
    const entryId = uuid ? sourceBindings[uuid] : undefined
    if (uuid && entryId) kept[uuid] = entryId
  }
  return kept
}

/** 校验一份会话元数据 + 原生 Pi 文件是否自洽；fork / rewind 提交前复用同一套检查。 */
export function validateNativeHistory(
  configDir: string,
  session: AgentSessionMeta,
  cwd: string,
  nonEmpty: boolean,
  bindings: Readonly<Record<string, string>> | undefined = session.piEntryBindings,
): void {
  const file = nativeFile(configDir, session)
  if (!file) {
    if (session.piSessionFile || nonEmpty) throw new Error('缺少原生历史')
    return
  }
  if (!session.piSessionFile || realpathSync(session.piSessionFile) !== file || dirname(file) !== join(realpathSync(configDir), 'pi-sessions')) {
    throw new Error('原生历史归属不匹配')
  }
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  const header = JSON.parse(lines.shift() ?? '')
  if (header.type !== 'session' || header.id !== session.sdkSessionId || header.cwd !== cwd) throw new Error('原生会话不匹配')
  const ids = new Set<string>()
  const images = sessionImages(configDir, session.id)
  let hasUser = false, hasAssistant = false
  for (const line of lines) {
    const entry = JSON.parse(line)
    if (!entry.type || !entry.id || ids.has(entry.id) || (entry.parentId && !ids.has(entry.parentId))) throw new Error('原生会话链损坏')
    ids.add(entry.id)
    if (entry.type !== 'message') continue
    if (entry.message.role === 'user') {
      hasUser = true
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block.type === 'image' && block.proferImageRef) images.load(block.proferImageRef)
        }
      }
    }
    if (entry.message.role === 'assistant') hasAssistant = true
  }
  if (nonEmpty ? !hasUser || !hasAssistant : hasUser || hasAssistant) throw new Error('原生历史不完整')
  for (const entry of Object.values(bindings ?? {})) if (!ids.has(entry)) throw new Error('缺少原生会话锚点')
}

/**
 * 从源原生会话的 entryId 截出一条新的独立 Pi 会话分支。
 *
 * 只新建一个文件：拿 Pi SDK `preparePiNativeRewind` 算出的祖先链内容，换新会话 id 与时间戳。
 * 分叉时将源文件记为父会话，回退时沿用原有父链，不把被替换的旧文件当作父会话。
 */
export async function branchNativeSession(
  configDir: string,
  session: AgentSessionMeta,
  cwd: string,
  entryId: string,
  kind: 'fork' | 'rewind',
): Promise<NativeBranch> {
  const file = nativeFile(configDir, session)
  if (!file) throw new Error('缺少原生历史')
  if (dirname(file) !== join(realpathSync(configDir), 'pi-sessions')) throw new Error('原生历史归属不匹配')
  const prepared = await preparePiNativeRewind({ file, sessionDir: dirname(file), cwd, entryId })
  const rows = prepared.content.split('\n')
  const headerLine = rows.shift()
  const header = asRecord(headerLine ? JSON.parse(headerLine) : undefined)
  if (!header || header.type !== 'session') throw new Error('原生会话文件头无效')
  const sessionId = randomUUID()
  const timestamp = new Date().toISOString()
  const nextHeader: Record<string, unknown> = { ...header, id: sessionId, cwd, timestamp }
  if (kind === 'fork') nextHeader.parentSession = file
  const destination = join(dirname(file), `${timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`)
  if (existsSync(destination)) throw new Error('原生会话文件已存在')
  replacePiNativeTranscript(destination, [JSON.stringify(nextHeader), ...rows].join('\n'))
  return { file: destination, sessionId, entryIds: new Set(prepared.entryIds) }
}

export function removeCreatedNativeFile(file: string): void {
  try { unlinkSync(file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export function buildForkMeta(
  source: AgentSessionMeta,
  origin: AcpOrigin,
  branch: NativeBranch | undefined,
  bindings: Record<string, string>,
  side: boolean,
): AgentSessionMeta & { acpOrigin: AcpOrigin } {
  const now = Date.now()
  const meta: AgentSessionMeta & { acpOrigin: AcpOrigin } = {
    id: origin.id,
    acpOrigin: origin,
    workspaceId: source.workspaceId,
    title: `${side ? '侧聊' : '分叉'} · ${source.title}`,
    agentRuntime: 'pi',
    agentRuntimeLocked: true,
    storageLayout: 'managed',
    presetId: source.presetId,
    presetReference: source.presetReference,
    channelId: source.channelId,
    modelId: source.modelId,
    permissionMode: side ? 'plan' : source.permissionMode,
    ...(source.permissionModeSource !== undefined && !side && { permissionModeSource: source.permissionModeSource }),
    ...(source.agentCwdMode !== undefined && { agentCwdMode: source.agentCwdMode }),
    ...(source.sessionWorkbenchLayout !== undefined && { sessionWorkbenchLayout: source.sessionWorkbenchLayout }),
    ...(source.agentEffort !== undefined && { agentEffort: source.agentEffort }),
    ...(source.openAIThinkingLevel !== undefined && { openAIThinkingLevel: source.openAIThinkingLevel }),
    ...(source.codexFastMode !== undefined && { codexFastMode: source.codexFastMode }),
    createdAt: now,
    updatedAt: now,
    revision: 0,
    ...(branch ? { sdkSessionId: branch.sessionId, piSessionFile: branch.file } : {}),
    ...(branch && Object.keys(bindings).length > 0 ? { piEntryBindings: bindings } : {}),
    ...(source.sdkSessionId ? { forkSourceSdkSessionId: source.sdkSessionId } : {}),
  }
  return meta
}

/** 删除侧聊前定位它的专属原生文件：只认配置根 pi-sessions 内、header.id 与会话 sdkSessionId 一致的普通文件。 */
export function sideNativeFile(configDir: string, session: AgentSessionMeta): string | undefined {
  const sdkSessionId = session.sdkSessionId
  if (!sdkSessionId) {
    if (session.piSessionFile) throw new Error('原生历史归属不匹配')
    return undefined
  }
  const file = nativeFile(configDir, session)
  if (!file || dirname(file) !== join(realpathSync(configDir), 'pi-sessions') || !session.piSessionFile
    || lstatSync(session.piSessionFile).isSymbolicLink() || realpathSync(session.piSessionFile) !== file) {
    throw new Error('原生历史归属不匹配')
  }
  const header = JSON.parse(readFileSync(file, 'utf8').split('\n', 1)[0] ?? '')
  if (header.type !== 'session' || header.id !== sdkSessionId || header.cwd !== acpOriginOf(session)?.cwd) {
    throw new Error('原生历史归属不匹配')
  }
  return file
}
