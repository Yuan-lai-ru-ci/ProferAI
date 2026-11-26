import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readSessionBlobRefs, type AgentSessionMeta } from '@profer/shared'
import { createAgentPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import type { CoreAgentPayloadHost } from './core-agent-payload-host'
import { assertResourcePath } from './resource-paths'

const digest = (raw: Buffer | string) => createHash('sha256').update(raw).digest('hex')
const MAX_FILE_BYTES = 128 * 1024 * 1024
/** Lossless externalization through the existing Core-owned codec and pin/transfer writer. */
export function createCoreSessionCompaction(ports: {
  host: CoreAgentPayloadHost
  configDir: string
  listSessions(): readonly AgentSessionMeta[]
  busy(sessionId: string): boolean
}) {
  function compact(apply: boolean) {
    const result = { scannedFiles: 0, rewrittenFiles: 0, rewrittenLines: 0, skippedFiles: 0, failedFiles: 0,
      charsBefore: 0, charsAfter: 0, blobRefs: 0, blobCount: 0, blobBytes: 0, errors: [] as string[], backupDir: undefined as string | undefined }
    const blobs = new Map<string, number>()
    for (const { id, storageLayout, workspaceId } of ports.listSessions()) {
      if (ports.busy(id)) { result.skippedFiles++; continue }
      let operation: ReturnType<CoreAgentPayloadHost['begin']> | undefined, tmp: string | undefined
      try {
        const path = assertResourcePath(ports.host.messagePath(id))
        let stat
        try { stat = lstatSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('UNSAFE_COMPACTION_SOURCE')
        if (stat.size > MAX_FILE_BYTES) { result.skippedFiles++; continue }
        result.scannedFiles++
        const raw = readFileSync(path), text = raw.toString('utf8')
        if (!Buffer.from(text).equals(raw)) throw new Error('NON_LOSSLESS_UTF8')
        if (apply) operation = ports.host.begin(id)
        const owner = { kind: 'agent' as const, id }
        const fileBlobs = new Map<string, number>()
        const codec = apply ? ports.host.codec : createPreviewCodec()
        let lines = 0, charsBefore = 0, charsAfter = 0, blobRefs = 0
        const next = text.split(/(?<=\n)/).map(line => {
          if (!line.trim()) return line
          const output = codec.externalizeLine(owner, line, operation?.context)
          if (output !== line) {
            lines++; charsBefore += line.length; charsAfter += output.length
            const prior = new Set(readRefs(line).map(ref => ref.path))
            for (const ref of readRefs(output)) if (!prior.has(ref.path)) { blobRefs++; fileBlobs.set(ref.hash, ref.bytes) }
          }
          return output
        }).join('')
        if (!lines) continue
        if (apply) {
          tmp = `${path}.core-compaction-${randomUUID()}`
          const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, stat.mode & 0o777)
          try { writeFileSync(fd, next); fsyncSync(fd) } finally { closeSync(fd) }
          const current = lstatSync(assertResourcePath(path))
          if (ports.busy(id) || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1 || digest(readFileSync(path)) !== digest(raw)) throw new Error('COMPACTION_REVISION_CONFLICT')
          result.backupDir ??= createBackupDirectory(ports.configDir)
          const backup = join(result.backupDir, `${id}.jsonl`)
          const backupFd = openSync(backup, 'wx', 0o600)
          try { writeFileSync(backupFd, raw); fsyncSync(backupFd) } finally { closeSync(backupFd) }
          syncDirectory(result.backupDir)
          renameSync(tmp, path); tmp = undefined
          syncDirectory(dirname(path))
          operation!.complete()
        }
        result.rewrittenFiles++; result.rewrittenLines += lines; result.charsBefore += charsBefore; result.charsAfter += charsAfter
        result.blobRefs += blobRefs
        for (const [hash, bytes] of fileBlobs) blobs.set(`${storageLayout === 'project' ? workspaceId : 'managed'}:${hash}`, bytes)
      } catch (error) {
        result.failedFiles++; result.errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (tmp) { try { unlinkSync(tmp) } catch { /* preserve original failure */ } }
        operation?.release()
      }
    }
    result.blobCount = blobs.size
    result.blobBytes = [...blobs.values()].reduce((sum, bytes) => sum + bytes, 0)
    return result
  }
  return { preview: () => compact(false), apply: () => compact(true) }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function createBackupDirectory(configDir: string): string {
  const root = assertResourcePath(join(configDir, 'migrations'))
  mkdirSync(root, { mode: 0o700, recursive: true })
  const directory = join(root, `core-compaction-${randomUUID()}`)
  mkdirSync(directory, { mode: 0o700 })
  syncDirectory(root); syncDirectory(configDir)
  return directory
}
function readRefs(line: string) { return readSessionBlobRefs(JSON.parse(line)) }
function createPreviewCodec() {
  return createAgentPayloadCodec({
    write: (_owner, text) => ({ hash: `sha256:${digest(text)}`, bytes: Buffer.byteLength(text) }),
    read: async () => null,
  })
}
