import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { getSessionStorageLayout } from './session-layout'
import { dirname, join, parse, resolve, sep } from 'node:path'
import type { SessionStorePaths } from './contracts'

export interface StoredBlobRef { hash: string; bytes: number }
/** Resolves only the registered local layout. This is storage routing, not read authorization. */
export function sessionBlobPaths(paths: Pick<SessionStorePaths, 'blobsDir'>, sessionId: string): Pick<SessionStorePaths, 'blobsDir'> {
  const layout = getSessionStorageLayout(sessionId)
  return layout?.kind === 'project' && layout.dataDir ? { blobsDir: resolve(layout.dataDir, '..', '..', 'blobs') } : paths
}
export function hashBlob(content: string): string { return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}` }
/** Root is host-selected, not authorization. Reject symlinks (apart from macOS OS root aliases). */
function safePath(path: string): void {
  const target = resolve(path)
  let cursor = parse(target).root
  for (const part of target.slice(cursor.length).split(sep)) {
    cursor = join(cursor, part)
    try {
      const stat = lstatSync(cursor)
      if (stat.isSymbolicLink() && !(process.platform === 'darwin' && ['/tmp', '/var', '/etc'].includes(cursor) && realpathSync(cursor) === `/private${cursor}`)) throw new Error('UNSAFE_BLOB_PATH')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
export function blobPath(paths: Pick<SessionStorePaths, 'blobsDir'>, hash: string): string {
  if (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error('INVALID_BLOB_HASH')
  const hex = hash.slice(7), path = join(paths.blobsDir, hex.slice(0, 2), hex.slice(2, 4), hex)
  safePath(path); return path
}
export function writeBlobSync(paths: Pick<SessionStorePaths, 'blobsDir'>, content: string): StoredBlobRef {
  if (Buffer.from(content, 'utf8').toString('utf8') !== content) throw new Error('NON_LOSSLESS_UTF8')
  const hash = hashBlob(content), destination = blobPath(paths, hash)
  if (existsSync(destination)) {
    if (readBlobSync(paths, hash) !== content) throw new Error('BLOB_CORRUPT')
  } else {
    mkdirSync(dirname(destination), { recursive: true }); safePath(destination)
    const temp = `${destination}.tmp-${process.pid}-${randomUUID()}`
    try { writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); renameSync(temp, destination) }
    finally { if (existsSync(temp)) unlinkSync(temp) }
  }
  return { hash, bytes: Buffer.byteLength(content, 'utf8') }
}
export function readBlobSync(paths: Pick<SessionStorePaths, 'blobsDir'>, hash: string): string | null {
  const path = blobPath(paths, hash)
  try {
    if (!lstatSync(path).isFile()) throw new Error('INVALID_BLOB_FILE')
    const bytes = readFileSync(path), content = bytes.toString('utf8')
    return Buffer.from(content, 'utf8').equals(bytes) && hashBlob(content) === hash ? content : null
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
export async function writeBlob(paths: Pick<SessionStorePaths, 'blobsDir'>, content: string): Promise<StoredBlobRef> { return writeBlobSync(paths, content) }
export async function readBlob(paths: Pick<SessionStorePaths, 'blobsDir'>, hash: string): Promise<string | null> {
  const path = blobPath(paths, hash)
  try {
    if (!lstatSync(path).isFile()) throw new Error('INVALID_BLOB_FILE')
    const bytes = await readFile(path), content = bytes.toString('utf8')
    return Buffer.from(content, 'utf8').equals(bytes) && hashBlob(content) === hash ? content : null
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
