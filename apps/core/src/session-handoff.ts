import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { groupIntoTurns, renderTranscriptMarkdown, selectTurns, toTranscript, type TranscriptTurn } from '../../../packages/session-core/src/index'
import {
  assertPiExecution,
  classifyAgentHistory,
  HANDOFF_DOCUMENT_PROMPT,
  type AgentSessionHandoffResult,
  type AgentSessionMeta,
  type SDKMessage,
} from '@profer/shared'

/** 取转录尾部多少条消息用于提炼（够覆盖最近若干轮，又不至于整份大文件读盘） */
export const HANDOFF_TAIL_MESSAGES = 60
/** 等源会话撰写文档的上限；超时后停止该轮并改用转录摘要兜底 */
export const HANDOFF_AGENT_TIMEOUT_MS = 240_000
/** 兜底摘要取最近多少轮 */
const HANDOFF_FALLBACK_TURNS = 12
/** 少于这个长度视为模型没真正写出文档，走兜底 */
const HANDOFF_MIN_DOC_CHARS = 200
/** 文档上限：超长截断，避免把一份巨型文档塞进新会话首轮 */
const HANDOFF_MAX_DOC_CHARS = 60_000

interface HandoffDocument {
  body: string
  source: 'agent' | 'transcript'
}

/** 取最后一次「长得像交接文档」的助手回复；光有长度不够，还要有 Markdown 小节标题。 */
function captureAgentDocument(turns: TranscriptTurn[]): string | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (!turn || turn.role !== 'assistant') continue
    const text = turn.text.trim()
    if (text.length >= HANDOFF_MIN_DOC_CHARS && text.includes('## ')) return text
  }
  return null
}

/** 只保留本次撰写开始后产生的消息；没有时间戳的旧消息不能当作本轮产物。 */
function messagesSince(messages: SDKMessage[], since: number): SDKMessage[] {
  return messages.filter(message => {
    const createdAt = (message as { _createdAt?: unknown })._createdAt
    return typeof createdAt === 'number' && createdAt >= since
  })
}

/** 确定性兜底：把最近若干轮渲染成 Markdown，质量低于模型撰写但不会失败。 */
function buildTranscriptDocument(sessionId: string, turns: TranscriptTurn[]): string {
  const recent = selectTurns(turns, { tail: HANDOFF_FALLBACK_TURNS })
  return [
    '> 本文件由 Core 按会话转录自动生成（模型撰写未成功）。',
    '> 它只保留最近若干轮的原始对话，请据此自行判断哪些信息仍然有效。',
    '',
    renderTranscriptMarkdown(recent, { sessionId, header: false }),
  ].join('\n')
}

/** 拼出落盘内容：带来源头，便于以后回溯这份文档是怎么来的。 */
function composeDocumentFile(meta: AgentSessionMeta, document: HandoffDocument): string {
  const body = document.body.length > HANDOFF_MAX_DOC_CHARS
    ? `${document.body.slice(0, HANDOFF_MAX_DOC_CHARS)}\n\n…（超长已截断）`
    : document.body
  return [
    '# 会话交接文档',
    '',
    `- 源会话：${meta.title}（${meta.id}）`,
    `- 生成时间：${new Date().toISOString()}`,
    `- 文档来源：${document.source === 'agent' ? '源会话模型撰写' : '转录自动摘要（兜底）'}`,
    '',
    '---',
    '',
    body,
    '',
  ].join('\n')
}

function buildHandoffTitle(sourceTitle: string): string {
  return `${sourceTitle.trim() || '新 Agent 会话'} · 交接`
}

/**
 * Core 侧会话交接：撰写文档 → 落盘 → 新建会话并沿用执行前提。
 *
 * 与桌面旧链一致：新会话不写入任何消息，首轮 prompt 由渲染层发出；
 * 交接文档所在目录会并入新会话的附加目录，下一轮才有权读取这份文档。
 */
export function createCoreSessionHandoff(ports: {
  configDir: string
  getMeta(id: string): AgentSessionMeta | undefined
  /** 读取会话转录尾部（已 hydrate），复用运行期的 payload reader。 */
  readTail(id: string): Promise<SDKMessage[]>
  /** 让源会话产出一份交接文档正文；失败抛出，由本层兜底。 */
  writeDocument(source: AgentSessionMeta): Promise<void>
  createSession(input: { title: string; channelId?: string; modelId?: string; workspaceId: string; runtime: AgentSessionMeta['agentRuntime']; presetId?: string }): AgentSessionMeta
  updateMeta(id: string, patch: Partial<AgentSessionMeta>): AgentSessionMeta
}) {
  async function handoff(sessionId: string): Promise<AgentSessionHandoffResult> {
    const source = ports.getMeta(sessionId)
    if (!source || !source.workspaceId) throw new Error('SESSION_NOT_FOUND')
    // 只有可执行的 Pi 源会话才能起模型撰写；旧引擎/未知来源历史仍可导出，但交接不得复用旧引擎或沿用旧渠道模型。
    try {
      assertPiExecution(undefined, classifyAgentHistory(source.agentRuntime))
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : '此历史会话仅可查看或导出。请新建 Pi 会话继续。')
    }
    let body: string | null = null
    // 没有可用渠道时直接走转录兜底；模型撰写失败也绝不阻塞交接按钮。
    if (source.channelId) {
      const startedAt = Date.now()
      try {
        await ports.writeDocument(source)
        // 运行终态不代表最后一条回复已落盘：短窗口重试，且只认本轮开始后的消息。
        for (let attempt = 0; attempt < 4 && !body; attempt++) {
          if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 250))
          body = captureAgentDocument(toTranscript(groupIntoTurns(messagesSince(await ports.readTail(sessionId), startedAt))))
        }
      } catch (error) {
        console.warn('[会话交接] 模型撰写交接文档失败，改用转录摘要:', error)
      }
    }
    const document: HandoffDocument = body
      ? { body, source: 'agent' }
      : { body: buildTranscriptDocument(sessionId, toTranscript(groupIntoTurns(await ports.readTail(sessionId)))), source: 'transcript' }
    const handoffDir = join(ports.configDir, 'agent-handoffs')
    mkdirSync(handoffDir, { recursive: true, mode: 0o700 })
    const handoffPath = join(handoffDir, `${sessionId}-${Date.now()}.md`)
    writeFileSync(handoffPath, composeDocumentFile(source, document), { encoding: 'utf8', mode: 0o600 })

    const created = ports.createSession({
      title: buildHandoffTitle(source.title),
      channelId: source.channelId, modelId: source.modelId, workspaceId: source.workspaceId,
      runtime: 'pi', presetId: source.presetId,
    })
    const patch: Partial<AgentSessionMeta> = {}
    if (source.permissionMode !== undefined) patch.permissionMode = source.permissionMode
    if (source.attachedFiles?.length) patch.attachedFiles = [...source.attachedFiles]
    // 接手者要能读取交接文档本身：目录必须进入附加目录，才能通过 Core 的文件根校验。
    patch.attachedDirectories = [...new Set([...(source.attachedDirectories ?? []), handoffDir])]
    patch.handoffPath = handoffPath
    const session = ports.updateMeta(created.id, patch)
    return { session, fromSessionId: sessionId, handoffPath, handoffDir, handoffSource: document.source }
  }
  return { handoff, prompt: HANDOFF_DOCUMENT_PROMPT }
}
