import { constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isValidProjectSessionId } from '@profer/session-store/project-session-paths'

import type { CoreRetentionWritePorts, RetentionLease, RetentionWriteContext } from '../../../packages/session-store/src/retention-coordinator'

export const CORE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const CORE_ATTACHMENT_BODY_MAX_BYTES = 14 * 1024 * 1024 + 4096
export interface CoreSavedAttachment { filename: string; path: string; size: number }

function assertFilename(filename: string): void {
  // 不净化为另一个名字；Windows保留名/ADS/尾部点在Linux Core上同样拒绝，保持跨平台身份。
  if (!filename || filename.length > 180 || filename.trim() !== filename || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(filename)
    || filename === '.' || filename === '..' || /[. ]$/.test(filename)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)) throw new Error('附件文件名无效')
}
function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
function assertPrivatePath(root: string, path: string): void {
  if (!inside(root, path)) throw new Error('附件写入路径越界')
  let cursor = resolve(root)
  for (const segment of relative(resolve(root), resolve(path)).split(sep)) {
    cursor = join(cursor, segment)
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error('附件写入路径包含符号链接') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  if (existsSync(path) && !inside(realpathSync(root), realpathSync(path))) throw new Error('附件真实写入路径越界')
}
function writeExclusive(root: string, path: string, bytes: Buffer): void {
  assertPrivatePath(root, path)
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
  assertPrivatePath(root, path)
}

function assertConfigRoot(configRoot: string): void {
  if (!existsSync(configRoot) || !statSync(configRoot).isDirectory()) throw new Error('Core配置目录不可用')
}

/** 文件名与 base64 的统一校验；附件与会话文件导入共用，避免两套边界。 */
function decodeAttachment(filename: string, base64: string): Buffer {
  assertFilename(filename)
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(CORE_ATTACHMENT_MAX_BYTES / 3) * 4
    || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new Error('附件Base64数据无效或超过10MB')
  const bytes = Buffer.from(base64, 'base64')
  if (!bytes.length || bytes.length > CORE_ATTACHMENT_MAX_BYTES || bytes.toString('base64') !== base64) throw new Error('附件数据为空、损坏或超过10MB')
  return bytes
}

/** 保留pin登记；pin先于对象落盘，部分失败留下的保护副本仍在回收账本内。 */
function pinObjects(retention: CoreRetentionWritePorts, lease: RetentionLease, ownerId: string, paths: readonly string[], bytes: Buffer): void {
  retention.pins.create({ owner: { kind: 'agent', id: ownerId }, writerId: retention.writerId,
    objects: paths.map(path => ({ objectId: path, path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length })) }, lease.token)
}

/** Core单会话工作台写入；不接收客户端授权根，不覆盖用户附件，不移动既有数据。 */
export function saveCoreAttachment(configRoot: string, sessionId: string, filename: string, base64: string, retention?: CoreRetentionWritePorts, context?: RetentionWriteContext): CoreSavedAttachment {
  const lease = retention?.coordinator.enterWriter(retention.writerId, context?.retentionToken ?? retention.token)
  try {
    if (!isValidProjectSessionId(sessionId)) throw new Error('附件会话身份无效')
    const bytes = decodeAttachment(filename, base64)
    assertConfigRoot(configRoot)
    const uploadId = randomUUID()
    const directory = join(configRoot, 'session-workspaces', sessionId, 'attachments', uploadId)
    const backupDirectory = join(configRoot, 'agent-attachment-backups', sessionId, uploadId)
    const path = join(directory, filename)
    if (retention && lease) pinObjects(retention, lease, sessionId, [path, join(backupDirectory, filename)], bytes)
    for (const path of [backupDirectory, directory]) {
      assertPrivatePath(configRoot, path)
      mkdirSync(path, { recursive: true, mode: 0o700 })
      assertPrivatePath(configRoot, path)
    }
    // 任何部分失败均保留已写的保护副本，不返回成功、不做范围不明的自动清理。
    writeExclusive(configRoot, join(backupDirectory, filename), bytes)
    writeExclusive(configRoot, path, bytes)
    return { filename, path, size: bytes.length }
  } finally { lease?.release() }
}

/** 同名文件追加序号：`data.csv` → `data-1.csv`；没有扩展名则直接在末尾追加。 */
function withOrdinal(filename: string, ordinal: number): string {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? `${filename.slice(0, dot)}-${ordinal}${filename.slice(dot)}` : `${filename}-${ordinal}`
}

/**
 * 会话文件导入：直接写入会话工作台根目录，用户与 Agent 都能在会话文件区看到。
 *
 * 与 saveCoreAttachment 的区别：一次导入就是一个用户可见的会话文件，不再套按批次隔离的
 * UUID 子目录；同名文件自动避让（`name-1.ext`），仍保留工作台外的保护副本。
 */
export function saveCoreSessionFile(configRoot: string, sessionId: string, filename: string, base64: string, retention?: CoreRetentionWritePorts, context?: RetentionWriteContext): CoreSavedAttachment {
  const lease = retention?.coordinator.enterWriter(retention.writerId, context?.retentionToken ?? retention.token)
  try {
    if (!isValidProjectSessionId(sessionId)) throw new Error('会话身份无效')
    const bytes = decodeAttachment(filename, base64)
    assertConfigRoot(configRoot)
    const workbench = join(configRoot, 'session-workspaces', sessionId)
    assertPrivatePath(configRoot, workbench)
    mkdirSync(workbench, { recursive: true, mode: 0o700 })
    assertPrivatePath(configRoot, workbench)

    for (let ordinal = 0; ordinal < 1000; ordinal++) {
      const candidate = join(workbench, ordinal === 0 ? filename : withOrdinal(filename, ordinal))
      if (existsSync(candidate)) continue
      const backupDirectory = join(configRoot, 'agent-attachment-backups', sessionId, `import-${randomUUID()}`)
      if (retention && lease) pinObjects(retention, lease, sessionId, [candidate, join(backupDirectory, basename(candidate))], bytes)
      try {
        writeExclusive(configRoot, candidate, bytes)
      } catch (error) {
        // 并发导入同名文件：让出这一轮，继续尝试下一个序号。
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      mkdirSync(backupDirectory, { recursive: true, mode: 0o700 })
      assertPrivatePath(configRoot, backupDirectory)
      try {
        writeExclusive(configRoot, join(backupDirectory, basename(candidate)), bytes)
      } catch (error) {
        // 保护副本失败不应留下一个没有备份的用户文件。
        try { unlinkSync(candidate) } catch { /* 文件已不可清理时保留原错误 */ }
        throw error
      }
      return { filename: basename(candidate), path: candidate, size: bytes.length }
    }
    throw new Error('同名文件过多，无法导入')
  } finally { lease?.release() }
}