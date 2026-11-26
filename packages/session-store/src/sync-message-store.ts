import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import type { SessionMessagePage, SyncSessionMessageStore, SyncSessionMessageStoreOptions } from './contracts'
import { readSessionMessagesFromString } from '@profer/session-core'
import { createAgentPayloadCodec, type PayloadWriteContext } from './payload-codec'
import { writeBlobSync, readBlob, sessionBlobPaths } from './blob-store'
import { sessionMessagesPath } from './paths'

export function createSyncSessionMessageStore(
  getPaths: () => { sessionsDir: string },
  options: SyncSessionMessageStoreOptions = {},
): SyncSessionMessageStore {
  const codec = options.payloadCodec ?? createAgentPayloadCodec({
    write: (owner, content) => writeBlobSync(sessionBlobPaths({ blobsDir: (getPaths() as { blobsDir?: string }).blobsDir ?? join(getPaths().sessionsDir, '..', 'blobs') }, owner.id), content),
    read: (owner, ref) => readBlob(sessionBlobPaths({ blobsDir: (getPaths() as { blobsDir?: string }).blobsDir ?? join(getPaths().sessionsDir, '..', 'blobs') }, owner.id), ref.hash),
  })
  const parseLine = (sessionId: string, line: string, index: number, issues: NonNullable<SessionMessagePage['issues']>): SDKMessage | undefined => {
    // Preserve legacy conversion, but never let it hide malformed JSON/ref diagnostics.
    const parsed = codec.parseStored({ kind: 'agent', id: sessionId }, line)
    if (!parsed.ok || parsed.issues.length) {
      for (const issue of parsed.issues) { const indexed = { ...issue, index }; issues.push(indexed); options.onIssue?.(sessionId, indexed) }
    }
    if (parsed.ok) return options.parseMessage?.(sessionId, line) ?? parsed.message
    const legacy = readSessionMessagesFromString(line)[0]
    if (legacy && (legacy as { _legacy?: boolean })._legacy) return legacy
    return undefined
  }
  const serialize = (id: string, message: SDKMessage, context?: PayloadWriteContext) => {
    const line = options.serializeMessage?.(id, message, context) ?? JSON.stringify(message)
    return codec.externalizeLine({ kind: 'agent', id }, line, context)
  }
  const messagePath = (sessionId: string): string => options.messagePath
    ? options.messagePath(sessionId) : sessionMessagesPath(getPaths(), sessionId)
  const readLines = (sessionId: string): string[] => {
    const path = messagePath(sessionId)
    if (!existsSync(path)) return []
    try {
      return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  const read = (sessionId: string): SDKMessage[] => readLines(sessionId)
    .map((line, index) => parseLine(sessionId, line, index, []))
    .filter((message): message is SDKMessage => message !== undefined)

  const readPage = (sessionId: string, optionsPage: { tail?: number; before?: number }): SessionMessagePage => {
    if (optionsPage.tail !== undefined && (!Number.isSafeInteger(optionsPage.tail) || optionsPage.tail < 1) || optionsPage.before !== undefined && (!Number.isSafeInteger(optionsPage.before) || optionsPage.before < 0)) throw new Error('INVALID_PAGE')
    const issues: NonNullable<SessionMessagePage['issues']> = []
    const lines = readLines(sessionId)
    const total = lines.length
    const before = optionsPage.before === undefined ? total : Math.max(0, Math.min(optionsPage.before, total))
    const pageSize = optionsPage.tail ?? 60
    const startIndex = Math.max(0, before - pageSize)
    const messages = lines.slice(startIndex, before)
      .map((line, index) => parseLine(sessionId, line, startIndex + index, issues))
      .filter((message): message is SDKMessage => message !== undefined)
    return { messages, total, startIndex, endIndex: before - 1, hasMore: startIndex > 0, ...(issues.length ? { issues } : {}) }
  }

  const append = (sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): void => {
    if (messages.length === 0) return
    const filePath = messagePath(sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const content = messages.map((message) => serialize(sessionId, message, context)).join('\n') + '\n'
    appendFileSync(filePath, content, 'utf8')
  }

  const replace = (sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): void => {
    const filePath = messagePath(sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tempPath, messages.length > 0
      ? `${messages.map((message) => serialize(sessionId, message, context)).join('\n')}\n`
      : '', 'utf8')
    renameSync(tempPath, filePath)
  }

  return { append, read, readPage, replace, clear: (sessionId, context) => replace(sessionId, [], context) }
}
