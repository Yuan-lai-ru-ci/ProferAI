import { buildNavigationEntries } from '../../../packages/session-core/src/group'
import { getMessageAuthor, readMessageProvenance, readSessionBlobRefs } from '@profer/shared'
import type { AgentMessageSearchResult, AgentSessionMeta, AgentSessionReferenceSearchInput, AgentSessionReferenceSearchResult, ConversationMeta, SDKMessage } from '@profer/shared'
import type { createCorePayloadReader } from './payload-read-service'

const MAX_QUERY_CHARS = 512
function normalizeQuery(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_QUERY_CHARS) throw new Error('INVALID_DOMAIN_REQUEST')
  return value.trim()
}
function termMatcher(query: string): RegExp { return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') }
function excerpt(text: string, matchStart: number, length: number, width: number) {
  const start = Math.max(0, matchStart - width), end = Math.min(text.length, matchStart + length + width)
  return { snippet: (start ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : ''), matchStart: matchStart - start + (start ? 3 : 0) }
}
function messageText(msg: SDKMessage): string {
  const record = msg as { type?: string; subtype?: string; content?: unknown; message?: string | { content?: unknown } }
  if (typeof record.content === 'string') return record.content
  if (typeof record.message === 'string') return record.type === 'system' && record.subtype === 'task_trigger' ? record.message : ''
  const content = record.message?.content
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : ''
}
function messageRole(message: SDKMessage): AgentMessageSearchResult['role'] {
  switch (message.type) {
    case 'user': case 'assistant': return message.type
    case 'tool_progress': case 'tool_use_summary': return 'tool'
    default: return 'status'
  }
}

type History = ReturnType<ReturnType<typeof createCorePayloadReader>['history']>
/** Operates on Core's owned catalog and payload projection, never a desktop index. */
export function createCoreSessionDiscovery(ports: {
  listSessions(): readonly AgentSessionMeta[]
  listConversations(): readonly ConversationMeta[]
  history(sessionId: string): History
}) {
  const list = () => [...ports.listSessions()].filter(meta => !meta.draft).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  async function firstMatch(session: AgentSessionMeta, pattern: RegExp) {
    const history = ports.history(session.id)
    for (const stored of history.messages()) {
      // Stored previews can end in an ellipsis and are not the source of truth for text search.
      const message = readSessionBlobRefs(stored).some(ref => ref.path === 'content' || ref.path === 'message' || ref.path === 'message.content' || /^message\.content\[\d+\]\.text$/.test(ref.path)) ? await history.hydrate(stored) : stored
      const text = messageText(message), match = pattern.exec(text)
      if (match) {
        history.assertCurrent()
        return { message, text, offset: match.index, length: match[0].length }
      }
    }
    history.assertCurrent()
  }
  return {
    archivedCounts() {
      return { conversations: ports.listConversations().filter(item => item.archived).length, agentSessions: list().filter(item => item.archived).length }
    },
    navigation(sessionId: string) {
      const history = ports.history(sessionId)
      const entries = buildNavigationEntries([...history.messages()])
      return { entries, total: entries.length, revision: history.revision }
    },
    async searchMessages(value: unknown): Promise<AgentMessageSearchResult[]> {
      const query = normalizeQuery(value)
      if (query.length < 2) return []
      const pattern = termMatcher(query), result: AgentMessageSearchResult[] = []
      for (const session of list()) {
        if (result.length === 30) break
        const hit = await firstMatch(session, pattern)
        if (!hit) continue
        const source = hit.message as { uuid?: unknown; id?: unknown; _provenance?: unknown }
        const id = source.uuid ?? source.id
        if (typeof id !== 'string' || !id) continue
        const provenance = readMessageProvenance(source._provenance), author = getMessageAuthor(source._provenance)
        result.push({ sessionId: session.id, sessionTitle: session.title, archived: session.archived, messageId: id, role: messageRole(hit.message), matchLength: hit.length,
          ...excerpt(hit.text, hit.offset, hit.length, 40), ...(provenance ? { provenance } : {}), ...(author ? { author } : {}) })
      }
      return result
    },
    async searchReferences(value: unknown): Promise<AgentSessionReferenceSearchResult[]> {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_DOMAIN_REQUEST')
      const input = value as AgentSessionReferenceSearchInput
      if (typeof input.workspaceId !== 'string' || !input.workspaceId || input.workspaceId.length > 256
        || (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50))
        || (input.excludeSessionId !== undefined && typeof input.excludeSessionId !== 'string')) throw new Error('INVALID_DOMAIN_REQUEST')
      const query = input.query === undefined ? '' : normalizeQuery(input.query)
      const pattern = termMatcher(query), result: AgentSessionReferenceSearchResult[] = []
      for (const session of list()) {
        if (result.length === (input.limit ?? 20)) break
        if (session.workspaceId !== input.workspaceId || session.archived || session.id === input.excludeSessionId) continue
        const base = { sessionId: session.id, title: session.title, updatedAt: session.updatedAt }
        if (!query || pattern.test(session.title)) {
          result.push({ ...base, matchSource: query ? 'title' : 'recent' })
        } else {
          const hit = await firstMatch(session, pattern)
          if (hit) result.push({ ...base, matchSource: 'message', snippet: excerpt(hit.text, hit.offset, hit.length, 48).snippet })
        }
      }
      return result
    },
  }
}
