import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, open, rename, stat } from 'node:fs/promises'
import { TextDecoder } from 'node:util'
import type { SDKMessage } from '@profer/shared'
import { readSessionMessagesFromString } from '@profer/session-core'
import type { SessionFileStore, SessionStorePaths, SyncSessionMessageStoreOptions } from './contracts'
import { removeFileIfExists } from './safe-json'
import { removeSessionEventFiles } from './event-store'
import { createAgentPayloadCodec, getPayloadStringAtPath, MAX_SESSION_PAYLOAD_LENGTH, type PayloadWriteContext } from './payload-codec'
import { readBlob, writeBlobSync, sessionBlobPaths } from './blob-store'
import { validateSessionBlobRefs } from '../../shared/src/constants/session-storage'
import { sessionMessagesPath } from './paths'

export function createSessionFileStore(paths: SessionStorePaths, storeOptions: SyncSessionMessageStoreOptions = {}): SessionFileStore {
  const codec = storeOptions.payloadCodec ?? createAgentPayloadCodec({ write: (owner, content) => writeBlobSync(sessionBlobPaths(paths, owner.id), content), read: (owner, ref) => readBlob(sessionBlobPaths(paths, owner.id), ref.hash) })
  const remove = async (sessionId: string): Promise<void> => {
    await Promise.all([
      removeFileIfExists(sessionMessagesPath(paths, sessionId)),
      removeSessionEventFiles(paths, sessionId),
    ])
  }

  const copy = async (
    sourceSessionId: string,
    destinationSessionId: string,
    options: {
      writeContext?: PayloadWriteContext
      upToMessageUuid?: string
      transformMessage?: (message: SDKMessage) => SDKMessage
      serializeMessage?: (message: SDKMessage, context?: PayloadWriteContext) => string
      onProgress?: (completed: number) => void
    } = {},
  ): Promise<number> => {
    const sourcePath = sessionMessagesPath(paths, sourceSessionId)
    const destinationPath = sessionMessagesPath(paths, destinationSessionId)
    const endIndex = options.upToMessageUuid
      ? await findMessageIndex(sourcePath, options.upToMessageUuid)
      : (await lineCount(sourcePath)) - 1
    await mkdir(dirname(destinationPath), { recursive: true })
    const tempPath = `${destinationPath}.tmp-${process.pid}-${randomUUID()}`
    const output = await open(tempPath, 'wx', 0o600)
    const input = createReadStream(sourcePath)
    let lineIndex = 0
    let copied = 0
    try {
      for await (const line of rawLines(input)) {
        if (!line.trim()) { if (lineIndex <= endIndex) await output.writeFile(line); continue }
        if (lineIndex > endIndex) break
        lineIndex += 1
        const rawChecked = validateSessionBlobRefs(JSON.parse(line))
        if (!rawChecked.ok) throw new Error('INVALID_COPY_REFS')
        const parsed = readSessionMessagesFromString(line)[0]
        const legacy = !!(parsed as { _legacy?: boolean } | undefined)?._legacy
        if (legacy && rawChecked.refs.length) throw new Error('LEGACY_COPY_REFS_REQUIRE_MIGRATION')
        if (!parsed) throw new Error('CORRUPT_COPY_SOURCE')
        const checked = validateSessionBlobRefs(parsed)
        if (!checked.ok) throw new Error('INVALID_COPY_REFS')
        if (checked.refs.length) {
          if (storeOptions.prepareCopy) await storeOptions.prepareCopy(sourceSessionId, destinationSessionId, checked.refs, options.writeContext)
          else if (storeOptions.payloadCodec || sessionBlobPaths(paths, sourceSessionId).blobsDir !== sessionBlobPaths(paths, destinationSessionId).blobsDir) throw new Error('COPY_SOURCE_MANIFEST_REQUIRED')
          else for (const ref of checked.refs) {
            const content = await readBlob(sessionBlobPaths(paths, sourceSessionId), ref.hash)
            if (content === null || content.length !== ref.chars || Buffer.byteLength(content) !== ref.bytes) throw new Error('CORRUPT_COPY_BLOB')
          }
        }
        const sourceRefs = checked.refs.map(ref => ({ ...ref }))
        const beforeValues = new Map(sourceRefs.map(ref => [ref.path, getPayloadStringAtPath(parsed, ref.path)]))
        const message = options.transformMessage ? options.transformMessage(parsed) : parsed
        const changed = !!(options.serializeMessage || storeOptions.serializeMessage || options.transformMessage)
        const preserveLegacy = legacy && !changed && line.length <= MAX_SESSION_PAYLOAD_LENGTH
        const candidate = options.serializeMessage?.(message, options.writeContext) ?? storeOptions.serializeMessage?.(destinationSessionId, message, options.writeContext) ?? (options.transformMessage || legacy ? JSON.stringify(message) : line)
        const candidateParsed = codec.parseStored({ kind: 'agent', id: destinationSessionId }, candidate)
        if (!candidateParsed.ok || candidateParsed.issues.length) throw new Error('INVALID_COPY_PAYLOAD')
        const retained = validateSessionBlobRefs(candidateParsed.message)
        if (!retained.ok) throw new Error('INVALID_COPY_REFS')
        for (const ref of sourceRefs) {
          if (!retained.refs.some(item => item.path === ref.path) && beforeValues.get(ref.path) === getPayloadStringAtPath(candidateParsed.message, ref.path)) throw new Error('COPY_REF_CONTENT_CHANGED')
        }
        for (const ref of retained.refs) {
          const previous = sourceRefs.find(item => item.path === ref.path)
          if (!previous || previous.hash !== ref.hash || previous.chars !== ref.chars || previous.bytes !== ref.bytes || beforeValues.get(ref.path) !== getPayloadStringAtPath(candidateParsed.message, ref.path)) throw new Error('COPY_REF_CONTENT_CHANGED')
        }
        const serialized = preserveLegacy ? line : codec.externalizeLine({ kind: 'agent', id: destinationSessionId }, candidate, options.writeContext) + (legacy && !changed ? (line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '') : '')
        await output.writeFile(changed ? `${serialized}\n` : serialized)
        copied += 1
        options.onProgress?.(copied)
      }
      await output.close()
      await rename(tempPath, destinationPath)
    } catch (error) {
      input.destroy()
      await output.close().catch(() => {})
      await removeFileIfExists(tempPath)
      throw error
    }
    return copied
  }

  return { remove, copy }
}

/** Fatal streaming UTF-8 validation before JSON/codec see text; LF-only framing retains CR bytes. */
async function* rawLines(input: ReturnType<typeof createReadStream>): AsyncGenerator<string> {
  // Keep an initial BOM in the decoded text instead of silently removing source bytes.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let pending = ''
  for await (const chunk of input) {
    pending += decoder.decode(chunk as Buffer, { stream: true })
    let end: number
    while ((end = pending.indexOf('\n')) !== -1) { yield pending.slice(0, end + 1); pending = pending.slice(end + 1) }
  }
  pending += decoder.decode() // Reject incomplete multibyte sequences at EOF, even without a final LF.
  if (pending) yield pending
}

async function lineCount(filePath: string): Promise<number> {
  let count = 0
  try {
    for await (const line of rawLines(createReadStream(filePath))) if (line.trim()) count += 1
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return count
}

async function findMessageIndex(filePath: string, uuid: string): Promise<number> {
  let index = 0, found = -1
  try {
    for await (const line of rawLines(createReadStream(filePath))) {
      if (!line.trim()) continue
      const message = readSessionMessagesFromString(line)[0] as { uuid?: string } | undefined
      if (found === -1 && message?.uuid === uuid) found = index
      index += 1
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Complete strict source validation even after finding a prefix, including a malformed EOF suffix.
  return found
}

export async function copySessionArtifactFile(sourcePath: string, destinationPath: string): Promise<void> {
  await mkdir(dirname(destinationPath), { recursive: true })
  await cp(sourcePath, destinationPath, { recursive: true, force: true })
}

export async function getSessionFileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}
