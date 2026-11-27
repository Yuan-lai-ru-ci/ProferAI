import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { SDKMessage } from '@profer/shared'
import { readSessionMessagesFromString } from '@profer/session-core'
import type { SessionMessagePage, SessionMessageStore, SessionStorePaths, SyncSessionMessageStoreOptions } from './contracts'
import { createAgentPayloadCodec, type PayloadWriteContext } from './payload-codec'
import { writeBlobSync, readBlob, sessionBlobPaths } from './blob-store'
import { sessionMessagesDir, sessionMessagesPath } from './paths'

export function createSessionMessageStore(paths: SessionStorePaths, options: SyncSessionMessageStoreOptions = {}): SessionMessageStore {
  const codec = options.payloadCodec ?? createAgentPayloadCodec({ write: (owner, content) => writeBlobSync(sessionBlobPaths(paths, owner.id), content), read: (owner, ref) => readBlob(sessionBlobPaths(paths, owner.id), ref.hash) })
  const serialize = (id: string, message: SDKMessage, context?: PayloadWriteContext) => codec.externalizeLine({ kind: 'agent', id }, options.serializeMessage?.(id, message, context) ?? JSON.stringify(message), context)
  const parse = (id: string, line: string, index: number, issues: NonNullable<SessionMessagePage['issues']>) => {
    const result = codec.parseStored({ kind: 'agent', id }, line)
    for (const issue of result.issues) { const indexed = { ...issue, index }; issues.push(indexed); options.onIssue?.(id, indexed) }
    if (result.ok) return [options.parseMessage?.(id, line) ?? result.message]
    const legacy = readSessionMessagesFromString(line)[0]
    return legacy && (legacy as { _legacy?: boolean })._legacy ? [legacy] : []
  }
  const read = async (sessionId: string): Promise<SDKMessage[]> => {
    const messages: SDKMessage[] = []
    let index = 0
    for await (const line of readLines(sessionMessagesPath(paths, sessionId))) {
      messages.push(...parse(sessionId, line, index++, []))
    }
    return messages
  }

  const readPage = async (sessionId: string, options: { tail?: number; before?: number }): Promise<SessionMessagePage> => {
    if (options.tail !== undefined && (!Number.isSafeInteger(options.tail) || options.tail < 1) || options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0)) throw new Error('INVALID_PAGE')
    const issues: NonNullable<SessionMessagePage['issues']> = []
    const pageSize = Math.max(1, options.tail ?? 60)
    const before = options.before === undefined ? Number.POSITIVE_INFINITY : Math.max(0, options.before)
    const selected: string[] = []
    let total = 0
    for await (const line of readLines(sessionMessagesPath(paths, sessionId))) {
      if (total < before) {
        selected.push(line)
        if (selected.length > pageSize) selected.shift()
      }
      total += 1
    }
    const end = Math.min(total, before)
    const startIndex = Math.max(0, end - selected.length)
    const messages = selected.flatMap((line, index) => parse(sessionId, line, startIndex + index, issues))
    return { messages, total, startIndex, endIndex: end - 1, hasMore: startIndex > 0, ...(issues.length ? { issues } : {}) }
  }

  const append = async (sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): Promise<void> => {
    if (messages.length === 0) return
    const filePath = sessionMessagesPath(paths, sessionId)
    await mkdir(sessionMessagesDir(paths, sessionId), { recursive: true })
    await appendFile(filePath, `${messages.map((message) => serialize(sessionId, message, context)).join('\n')}\n`, 'utf8')
  }

  const replace = async (sessionId: string, messages: readonly SDKMessage[], context?: PayloadWriteContext): Promise<void> => {
    const filePath = sessionMessagesPath(paths, sessionId)
    await mkdir(sessionMessagesDir(paths, sessionId), { recursive: true })
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tempPath, messages.length > 0 ? `${messages.map((message) => serialize(sessionId, message, context)).join('\n')}\n` : '', 'utf8')
    await rename(tempPath, filePath)
  }

  const clear = async (sessionId: string, context?: PayloadWriteContext): Promise<void> => replace(sessionId, [], context)

  return { append, read, readPage, replace, clear }
}

async function* readLines(filePath: string): AsyncGenerator<string> {
  let stream: ReturnType<typeof createReadStream>
  try {
    stream = createReadStream(filePath, { encoding: 'utf8' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }

  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (line.trim()) yield line
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  } finally {
    lines.close()
    stream.destroy()
  }
}
