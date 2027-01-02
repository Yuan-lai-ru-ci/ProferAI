import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FileWriteFact, PiFileMutationEvidence, PiFileVersion } from '@profer/agent-provider-pi'

/**
 * ACP 主 cwd 的逐轮文件安全回退。
 *
 * 只使用 Pi 受控 write/edit 的 onFileMutation 事实（写前/写后字节证据），
 * 不做工作区扫描，也不依据 Bash 变更观测推断写入归属。
 * 观察阶段把字节备份与会话轮次清单同步落到配置根下的私有目录；
 * 回退前先完整校验备份、路径和磁盘现状，全部通过后才修改文件并提交历史。
 */

const STORE_VERSION = 1
const STORAGE_DIR_NAME = 'acp-file-rewind'
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const SHA256_RE = /^[a-f0-9]{64}$/

type StoredVersion =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string; size: number; mode?: number }

type DiskState = StoredVersion

interface BlockedObservation {
  kind: 'unbacked' | 'unsupported'
  reason: string
  toolCallId?: string
  relativePath?: string
  source?: string
}

interface TurnFileEntry {
  relativePath: string
  status: 'recorded'
  before: StoredVersion
  after: StoredVersion
  toolCallIds: string[]
  sources: Array<'write' | 'edit'>
  updatedAt: number
}

interface TurnManifest {
  version: 1
  userUuid: string
  cwd: string
  createdAt: number
  updatedAt: number
  entries: TurnFileEntry[]
  blocked: BlockedObservation[]
}

interface SessionStorage {
  rootReal: string
  storageRoot: string
  sessionDir: string
  blobsDir: string
  turnsDir: string
}

interface RewindStep {
  relativePath: string
  before: StoredVersion
  after: StoredVersion
}

export interface AcpFileRecorder {
  readonly userUuid: string
  /** 直接适配 Pi onFileMutation(fact)。 */
  observe(fact: PiFileMutationEvidence): void
  /** 适配 (toolCallId, fact)：完整受控写入证据用于备份；轻量事实仅作未备份阻断标记。 */
  observe(toolCallId: string, fact: PiFileMutationEvidence | FileWriteFact): void
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hashKey(value: string): string {
  return sha256Hex(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
}

function canonicalDirectory(path: string, label: string): string {
  if (typeof path !== 'string' || !path.trim()) throw new Error(`${label}无效`)
  let real: string
  try {
    real = realpathSync(path)
  } catch {
    throw new Error(`${label}不存在`)
  }
  if (!statSync(real).isDirectory()) throw new Error(`${label}不是目录`)
  return real
}

/** 创建或校验私有目录：拒绝软链接与非目录，并确认真实路径仍在父目录内。 */
function ensurePrivateDir(path: string, parentReal: string, label: string): string {
  let info = lstatOrUndefined(path)
  if (!info) {
    mkdirSync(path, { mode: 0o700 })
    info = lstatSync(path)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label}不是安全的目录`)
  const real = realpathSync(path)
  if (real !== join(parentReal, basename(path))) throw new Error(`${label}越出所属目录`)
  return real
}

function checkExistingDir(path: string, parentReal: string, label: string): string | undefined {
  const info = lstatOrUndefined(path)
  if (!info) return undefined
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label}不是安全的目录`)
  const real = realpathSync(path)
  if (real !== join(parentReal, basename(path))) throw new Error(`${label}越出所属目录`)
  return real
}

function resolveSessionStorage(dir: string, id: string, create: boolean): SessionStorage | undefined {
  const rootReal = canonicalDirectory(dir, '配置根')
  const storageRootPath = join(rootReal, STORAGE_DIR_NAME)
  const storageRoot = create
    ? ensurePrivateDir(storageRootPath, rootReal, '文件备份目录')
    : checkExistingDir(storageRootPath, rootReal, '文件备份目录')
  if (!storageRoot) return undefined
  const sessionPath = join(storageRoot, hashKey(id))
  const sessionDir = create
    ? ensurePrivateDir(sessionPath, storageRoot, '会话文件备份目录')
    : checkExistingDir(sessionPath, storageRoot, '会话文件备份目录')
  if (!sessionDir) return undefined
  const blobsPath = join(sessionDir, 'blobs')
  const turnsPath = join(sessionDir, 'turns')
  if (create) {
    ensurePrivateDir(blobsPath, sessionDir, '文件备份内容目录')
    ensurePrivateDir(turnsPath, sessionDir, '文件备份清单目录')
  } else {
    checkExistingDir(blobsPath, sessionDir, '文件备份内容目录')
    checkExistingDir(turnsPath, sessionDir, '文件备份清单目录')
  }
  return { rootReal, storageRoot, sessionDir, blobsDir: blobsPath, turnsDir: turnsPath }
}

function manifestPathFor(storage: SessionStorage, userUuid: string): string {
  return join(storage.turnsDir, `${hashKey(userUuid)}.json`)
}

function readRegularFileNoFollow(path: string, label: string, maxBytes?: number): Buffer | undefined {
  const info = lstatOrUndefined(path)
  if (!info) return undefined
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label}不是安全的普通文件`)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw new Error(`${label}无法安全读取`)
  }
  try {
    const current = fstatSync(fd)
    if (!current.isFile()) throw new Error(`${label}不是普通文件`)
    if (maxBytes !== undefined && current.size > maxBytes) throw new Error(`${label}超出大小限制`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function writePrivateFileAtomic(dir: string, name: string, data: string | Uint8Array, label: string): void {
  const temp = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
    renameSync(temp, join(dir, name))
  } catch (error) {
    try { unlinkSync(temp) } catch { /* 清理失败不掩盖原始错误 */ }
    throw new Error(`${label}写入失败：${messageOf(error)}`)
  }
}

function writeBlob(storage: SessionStorage, sha256: string, content: Buffer): void {
  if (!SHA256_RE.test(sha256)) throw new Error('文件备份内容哈希无效')
  const target = join(storage.blobsDir, sha256)
  const existing = lstatOrUndefined(target)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('文件备份内容损坏')
    try {
      const bytes = readRegularFileNoFollow(target, '文件备份内容')
      if (bytes && bytes.byteLength === content.byteLength && sha256Hex(bytes) === sha256) return
    } catch {
      // 现有备份不可信时用本次已验证的内容原子覆盖。
    }
  }
  writePrivateFileAtomic(storage.blobsDir, sha256, content, '文件备份内容')
}

function saveManifest(storage: SessionStorage, manifest: TurnManifest): void {
  manifest.updatedAt = Date.now()
  const name = `${hashKey(manifest.userUuid)}.json`
  writePrivateFileAtomic(storage.turnsDir, name, JSON.stringify(manifest), '文件备份清单')
}

function isValidRelativePath(value: string): boolean {
  if (typeof value !== 'string' || !value || value.includes('\0') || isAbsolute(value)) return false
  const segments = value.split(sep)
  return segments.length > 0 && segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

function classifyPath(cwdReal: string, rawPath: string): { relativePath: string } | { error: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { error: '路径为空' }
  let abs: string
  try {
    abs = resolve(cwdReal, rawPath)
  } catch {
    return { error: '路径无效' }
  }
  const rel = relative(cwdReal, abs)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !isValidRelativePath(rel)) {
    return { error: '写入路径越出主工作目录' }
  }
  return { relativePath: rel }
}

/** 逐段检查目标链：父级必须是真实目录，目标必须是普通文件或尚不存在，任何软链接都拒绝。 */
function inspectTargetChain(cwdReal: string, relativePath: string, allowMissingLeaf: boolean): { abs: string; exists: boolean } {
  if (!isValidRelativePath(relativePath)) throw new Error('路径无效')
  const segments = relativePath.split(sep)
  let current = cwdReal
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!
    current = join(current, segment)
    const info = lstatOrUndefined(current)
    const last = index === segments.length - 1
    if (!info) {
      if (last && allowMissingLeaf) return { abs: current, exists: false }
      throw new Error(last ? '目标路径不存在' : '目标父目录不存在')
    }
    if (info.isSymbolicLink()) throw new Error('路径包含软链接')
    if (last) {
      if (!info.isFile()) throw new Error('目标不是普通文件')
      return { abs: current, exists: true }
    }
    if (!info.isDirectory()) throw new Error('目标父路径不是目录')
  }
  throw new Error('路径无效')
}

function readDiskState(cwdReal: string, relativePath: string): DiskState {
  const target = inspectTargetChain(cwdReal, relativePath, true)
  if (!target.exists) return { kind: 'absent' }
  const info = lstatSync(target.abs)
  const bytes = readRegularFileNoFollow(target.abs, '目标文件')
  if (!bytes) throw new Error('目标文件已消失')
  return {
    kind: 'file',
    sha256: sha256Hex(bytes),
    size: bytes.byteLength,
    mode: info.mode & 0o7777,
  }
}

function versionsMatch(expected: StoredVersion, actual: StoredVersion): boolean {
  if (expected.kind === 'absent') return actual.kind === 'absent'
  if (actual.kind !== 'file') return false
  if (expected.sha256 !== actual.sha256 || expected.size !== actual.size) return false
  if (expected.mode !== undefined && actual.mode !== undefined && expected.mode !== actual.mode) return false
  return true
}

function normalizePiVersion(
  version: PiFileVersion | undefined,
  content: Uint8Array | undefined,
  label: string,
): { version: StoredVersion; content?: Buffer } {
  if (!version || typeof version !== 'object') throw new Error(`${label}缺少版本证据`)
  if (version.kind === 'absent') {
    if (content !== undefined) throw new Error(`${label}不存在却携带文件内容`)
    return { version: { kind: 'absent' } }
  }
  if (version.kind !== 'file') throw new Error(`${label}版本类型无效`)
  if (typeof version.sha256 !== 'string' || !SHA256_RE.test(version.sha256)) throw new Error(`${label}哈希无效`)
  if (!Number.isSafeInteger(version.size) || version.size < 0) throw new Error(`${label}大小无效`)
  if (content === undefined || !(content instanceof Uint8Array)) throw new Error(`${label}缺少文件内容备份`)
  const bytes = Buffer.from(content)
  if (bytes.byteLength !== version.size) throw new Error(`${label}内容大小与版本不一致`)
  if (sha256Hex(bytes) !== version.sha256) throw new Error(`${label}内容哈希与版本不一致`)
  let mode: number | undefined
  if (version.mode !== undefined) {
    if (!Number.isInteger(version.mode) || version.mode < 0) throw new Error(`${label}权限位无效`)
    mode = version.mode & 0o7777
  }
  return {
    version: { kind: 'file', sha256: version.sha256, size: version.size, ...(mode !== undefined ? { mode } : {}) },
    content: bytes,
  }
}

function validateStoredVersion(value: unknown, label: string): StoredVersion {
  if (!isPlainObject(value)) throw new Error(`${label}格式无效`)
  if (value.kind === 'absent') {
    if (Object.keys(value).some(key => key !== 'kind')) throw new Error(`${label}格式无效`)
    return { kind: 'absent' }
  }
  if (value.kind !== 'file') throw new Error(`${label}类型无效`)
  if (typeof value.sha256 !== 'string' || !SHA256_RE.test(value.sha256)) throw new Error(`${label}哈希无效`)
  if (!Number.isSafeInteger(value.size) || (value.size as number) < 0) throw new Error(`${label}大小无效`)
  let mode: number | undefined
  if (value.mode !== undefined) {
    if (!Number.isInteger(value.mode) || (value.mode as number) < 0 || (value.mode as number) > 0o7777) {
      throw new Error(`${label}权限位无效`)
    }
    mode = value.mode as number
  }
  return {
    kind: 'file',
    sha256: value.sha256,
    size: value.size as number,
    ...(mode !== undefined ? { mode } : {}),
  }
}

function loadBlob(storage: SessionStorage, sha256: string, size: number, cache: Map<string, Buffer>): Buffer {
  const cached = cache.get(sha256)
  if (cached) {
    if (cached.byteLength !== size) throw new Error('文件备份内容大小不一致')
    return cached
  }
  const path = join(storage.blobsDir, sha256)
  const bytes = readRegularFileNoFollow(path, '文件备份内容')
  if (!bytes) throw new Error('文件备份内容缺失')
  if (bytes.byteLength !== size || sha256Hex(bytes) !== sha256) throw new Error('文件备份内容已损坏')
  cache.set(sha256, bytes)
  return bytes
}

function validateManifest(raw: unknown, storage: SessionStorage, userUuid: string, cwdReal: string, blobs: Map<string, Buffer>): TurnManifest {
  if (!isPlainObject(raw)) throw new Error('该轮文件备份清单格式无效')
  if (raw.version !== STORE_VERSION) throw new Error('该轮文件备份版本不支持')
  if (raw.userUuid !== userUuid || raw.cwd !== cwdReal) throw new Error('该轮文件备份归属不匹配')
  if (typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number') throw new Error('该轮文件备份时间无效')
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.blocked)) throw new Error('该轮文件备份清单不完整')
  const entries: TurnFileEntry[] = []
  const seen = new Set<string>()
  for (const item of raw.entries) {
    if (!isPlainObject(item) || typeof item.relativePath !== 'string' || !isValidRelativePath(item.relativePath)) {
      throw new Error('该轮文件备份路径无效')
    }
    if (seen.has(item.relativePath)) throw new Error('该轮文件备份路径重复')
    seen.add(item.relativePath)
    if (item.status !== 'recorded') throw new Error('该轮文件备份状态无效')
    const before = validateStoredVersion(item.before, '写前版本')
    const after = validateStoredVersion(item.after, '写后版本')
    if (before.kind === 'file') loadBlob(storage, before.sha256, before.size, blobs)
    if (after.kind === 'file') loadBlob(storage, after.sha256, after.size, blobs)
    const toolCallIds = Array.isArray(item.toolCallIds) ? item.toolCallIds.filter((value): value is string => typeof value === 'string') : []
    const sources = Array.isArray(item.sources)
      ? item.sources.filter((value): value is 'write' | 'edit' => value === 'write' || value === 'edit')
      : []
    if (typeof item.updatedAt !== 'number') throw new Error('该轮文件备份条目时间无效')
    entries.push({
      relativePath: item.relativePath,
      status: 'recorded',
      before,
      after,
      toolCallIds,
      sources,
      updatedAt: item.updatedAt,
    })
  }
  const blocked: BlockedObservation[] = []
  for (const item of raw.blocked) {
    if (!isPlainObject(item) || typeof item.reason !== 'string' || !item.reason) throw new Error('该轮文件阻断记录无效')
    const kind = item.kind === 'unbacked' ? 'unbacked' : 'unsupported'
    blocked.push({
      kind,
      reason: item.reason,
      ...(typeof item.toolCallId === 'string' ? { toolCallId: item.toolCallId } : {}),
      ...(typeof item.relativePath === 'string' && isValidRelativePath(item.relativePath) ? { relativePath: item.relativePath } : {}),
      ...(typeof item.source === 'string' ? { source: item.source } : {}),
    })
  }
  return {
    version: STORE_VERSION,
    userUuid,
    cwd: cwdReal,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    entries,
    blocked,
  }
}

function loadManifest(storage: SessionStorage, userUuid: string, cwdReal: string, blobs: Map<string, Buffer>): TurnManifest | undefined {
  const path = manifestPathFor(storage, userUuid)
  const data = readRegularFileNoFollow(path, '该轮文件备份清单', MAX_MANIFEST_BYTES)
  if (!data) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(data.toString('utf8'))
  } catch {
    throw new Error('该轮文件备份清单损坏')
  }
  return validateManifest(parsed, storage, userUuid, cwdReal, blobs)
}

function isMutationEvidence(value: unknown): value is PiFileMutationEvidence {
  return isPlainObject(value)
    && typeof value.path === 'string'
    && typeof value.source === 'string'
    && typeof value.evidence === 'string'
    && typeof value.toolCallId === 'string'
}

function isLightFileFact(value: unknown): value is FileWriteFact {
  return isPlainObject(value) && typeof value.path === 'string' && typeof value.source === 'string'
}

function blockedSignature(item: BlockedObservation): string {
  return [item.kind, item.toolCallId ?? '', item.relativePath ?? '', item.reason].join('\u0000')
}

/**
 * 为一轮 ACP 用户消息创建文件记录器。
 *
 * 父会话需要在启动该轮时用同一个 userUuid 既生成持久化用户消息 uuid，也创建记录器；
 * `onFileMutation` 直接接到 `observe`（拿到写前/写后字节）。
 * `onFileWrite` / `onFileChangeObserved` 可选接到 `(toolCallId, fact) => observe(toolCallId, fact)`，
 * 它们只留下未受控写入的阻断标记，不用于恢复归属。
 */
export function createAcpFileRecorder(dir: string, id: string, cwd: string, userUuid: string): AcpFileRecorder {
  if (typeof id !== 'string' || !id.trim() || id.length > 512) throw new Error('会话 ID 无效')
  if (typeof userUuid !== 'string' || !userUuid.trim() || userUuid.length > 512) throw new Error('用户消息 UUID 无效')
  const cwdReal = canonicalDirectory(cwd, '主工作目录')
  const storage = resolveSessionStorage(dir, id, true)!
  const existing = lstatOrUndefined(manifestPathFor(storage, userUuid))
  if (existing) throw new Error('该轮文件备份已存在，不能覆盖')
  const now = Date.now()
  const manifest: TurnManifest = {
    version: STORE_VERSION,
    userUuid,
    cwd: cwdReal,
    createdAt: now,
    updatedAt: now,
    entries: [],
    blocked: [],
  }
  // 立即落一份空清单：备份目录不可写时在启动阶段就安全失败。
  saveManifest(storage, manifest)

  function persist(): void {
    saveManifest(storage, manifest)
  }

  function addBlocked(item: BlockedObservation): void {
    const signature = blockedSignature(item)
    if (!manifest.blocked.some(existingItem => blockedSignature(existingItem) === signature)) {
      manifest.blocked.push(item)
    }
  }

  function removeMatchingUnbacked(toolCallId: string, relativePath: string): void {
    manifest.blocked = manifest.blocked.filter(item => !(
      item.kind === 'unbacked' && item.toolCallId === toolCallId && item.relativePath === relativePath
    ))
  }

  function recordLight(toolCallId: string, fact: FileWriteFact): void {
    const normalizedId = typeof toolCallId === 'string' && toolCallId ? toolCallId : ''
    if (!normalizedId) {
      addBlocked({ kind: 'unsupported', reason: '文件变更事实缺少工具调用 ID' })
      persist()
      return
    }
    const classified = classifyPath(cwdReal, fact.path)
    if ('error' in classified) {
      addBlocked({
        kind: 'unsupported',
        reason: `观察到主工作目录之外的写入（${classified.error}）`,
        toolCallId: normalizedId,
        source: fact.source,
      })
      persist()
      return
    }
    const relativePath = classified.relativePath
    if (manifest.entries.some(entry => entry.relativePath === relativePath && entry.toolCallIds.includes(normalizedId))) return
    addBlocked({
      kind: 'unbacked',
      reason: `工具 ${fact.source} 改动了文件但缺少受控写前/写后字节备份`,
      toolCallId: normalizedId,
      relativePath,
      source: fact.source,
    })
    persist()
  }

  function recordMutation(toolCallId: string, fact: PiFileMutationEvidence): void {
    const normalizedId = toolCallId || fact.toolCallId
    if (!normalizedId) {
      addBlocked({ kind: 'unsupported', reason: '受控写入事实缺少工具调用 ID' })
      persist()
      return
    }
    const classified = classifyPath(cwdReal, fact.path)
    if ('error' in classified) {
      addBlocked({
        kind: 'unsupported',
        reason: `受控写入路径越出主工作目录（${classified.error}）`,
        toolCallId: normalizedId,
        source: fact.source,
      })
      persist()
      return
    }
    const relativePath = classified.relativePath
    try {
      inspectTargetChain(cwdReal, relativePath, true)
    } catch (error) {
      removeMatchingUnbacked(normalizedId, relativePath)
      addBlocked({
        kind: 'unsupported',
        reason: `写入路径不安全：${messageOf(error)}`,
        toolCallId: normalizedId,
        relativePath,
        source: fact.source,
      })
      persist()
      return
    }
    if (fact.evidence !== 'controlled-write' || fact.status !== 'complete') {
      removeMatchingUnbacked(normalizedId, relativePath)
      addBlocked({
        kind: 'unsupported',
        reason: `受控写入证据不完整${fact.reason ? `：${fact.reason}` : ''}`,
        toolCallId: normalizedId,
        relativePath,
        source: fact.source,
      })
      persist()
      return
    }
    if (fact.source !== 'write' && fact.source !== 'edit') {
      removeMatchingUnbacked(normalizedId, relativePath)
      addBlocked({
        kind: 'unsupported',
        reason: `写入来源 ${fact.source} 不提供可回退的受控证据`,
        toolCallId: normalizedId,
        relativePath,
        source: fact.source,
      })
      persist()
      return
    }
    let before: { version: StoredVersion; content?: Buffer }
    let after: { version: StoredVersion; content?: Buffer }
    try {
      before = normalizePiVersion(fact.before, fact.beforeContent, '写前版本')
      after = normalizePiVersion(fact.after, fact.afterContent, '写后版本')
    } catch (error) {
      removeMatchingUnbacked(normalizedId, relativePath)
      addBlocked({
        kind: 'unsupported',
        reason: `文件写入缺少可验证备份：${messageOf(error)}`,
        toolCallId: normalizedId,
        relativePath,
        source: fact.source,
      })
      persist()
      return
    }
    if (before.version.kind === 'file' && before.content) writeBlob(storage, before.version.sha256, before.content)
    if (after.version.kind === 'file' && after.content) writeBlob(storage, after.version.sha256, after.content)
    removeMatchingUnbacked(normalizedId, relativePath)
    const existing = manifest.entries.find(entry => entry.relativePath === relativePath)
    if (existing) {
      if (!versionsMatch(existing.after, before.version)) {
        manifest.entries = manifest.entries.filter(entry => entry !== existing)
        addBlocked({
          kind: 'unsupported',
          reason: '同一轮内同一文件的写入链不连续，可能有外部修改',
          toolCallId: normalizedId,
          relativePath,
          source: fact.source,
        })
      } else {
        existing.after = after.version
        if (!existing.toolCallIds.includes(normalizedId)) existing.toolCallIds.push(normalizedId)
        if (!existing.sources.includes(fact.source)) existing.sources.push(fact.source)
        existing.updatedAt = Date.now()
      }
    } else {
      manifest.entries.push({
        relativePath,
        status: 'recorded',
        before: before.version,
        after: after.version,
        toolCallIds: [normalizedId],
        sources: [fact.source],
        updatedAt: Date.now(),
      })
    }
    persist()
  }

  function observeDispatch(first: string | PiFileMutationEvidence, second?: PiFileMutationEvidence | FileWriteFact): void {
    if (typeof first === 'string') {
      if (isMutationEvidence(second)) {
        if (second.toolCallId && first && second.toolCallId !== first) {
          addBlocked({ kind: 'unsupported', reason: '工具调用 ID 与写入证据不一致', relativePath: undefined })
          persist()
          return
        }
        recordMutation(first || second.toolCallId, second)
        return
      }
      if (isLightFileFact(second)) {
        recordLight(first, second)
        return
      }
      addBlocked({ kind: 'unsupported', reason: '无效的文件观察事实' })
      persist()
      return
    }
    if (isMutationEvidence(first)) {
      recordMutation(first.toolCallId, first)
      return
    }
    if (isLightFileFact(first)) {
      addBlocked({ kind: 'unsupported', reason: '文件观察事实缺少工具调用 ID' })
      persist()
      return
    }
    addBlocked({ kind: 'unsupported', reason: '无效的文件观察事实' })
    persist()
  }

  const observe = (first: string | PiFileMutationEvidence, second?: PiFileMutationEvidence | FileWriteFact): void => {
    try {
      observeDispatch(first, second)
    } catch (error) {
      // 观察者异常绝不能影响模型写入；尽量留下阻断标记让之后的安全回退拒绝。
      try {
        addBlocked({ kind: 'unsupported', reason: `记录文件写入备份失败：${messageOf(error)}` })
        persist()
      } catch { /* 存储不可用时已无法持久化阻断标记，只能保证不破坏本轮写入 */ }
    }
  }

  return { userUuid, observe: observe as AcpFileRecorder['observe'] }
}

function cleanTurnsBestEffort(dir: string, id: string, removedUserUuids: string[]): void {
  try {
    const storage = resolveSessionStorage(dir, id, false)
    if (!storage) return
    for (const userUuid of removedUserUuids) {
      const path = manifestPathFor(storage, userUuid)
      const info = lstatOrUndefined(path)
      if (!info) continue
      if (info.isSymbolicLink() || !info.isFile()) continue
      try { unlinkSync(path) } catch { /* 单个清单清理失败不撤销已提交回退 */ }
    }
    cleanUnreferencedBlobs(storage)
  } catch {
    // 清理是提交后的收尾，不能把成功回退变成失败。
  }
}

function cleanUnreferencedBlobs(storage: SessionStorage): void {
  const turnsInfo = lstatOrUndefined(storage.turnsDir)
  if (!turnsInfo || turnsInfo.isSymbolicLink() || !turnsInfo.isDirectory()) return
  const referenced = new Set<string>()
  for (const name of readdirSync(storage.turnsDir)) {
    if (!name.endsWith('.json')) continue
    try {
      const bytes = readRegularFileNoFollow(join(storage.turnsDir, name), '文件备份清单', MAX_MANIFEST_BYTES)
      if (!bytes) continue
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown
      if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) return
      for (const entry of parsed.entries) {
        if (!isPlainObject(entry)) return
        for (const key of ['before', 'after']) {
          const version = entry[key]
          if (isPlainObject(version) && version.kind === 'file' && typeof version.sha256 === 'string') referenced.add(version.sha256)
        }
      }
    } catch {
      return
    }
  }
  const blobsInfo = lstatOrUndefined(storage.blobsDir)
  if (!blobsInfo || blobsInfo.isSymbolicLink() || !blobsInfo.isDirectory()) return
  for (const name of readdirSync(storage.blobsDir)) {
    if (!SHA256_RE.test(name) || referenced.has(name)) continue
    const path = join(storage.blobsDir, name)
    const info = lstatOrUndefined(path)
    if (!info || info.isSymbolicLink() || !info.isFile()) continue
    try { unlinkSync(path) } catch { /* 忽略清理失败 */ }
  }
}

function contentForVersion(version: StoredVersion, blobs: Map<string, Buffer>): Buffer | undefined {
  if (version.kind === 'absent') return undefined
  const content = blobs.get(version.sha256)
  if (!content) throw new Error('文件备份内容缺失')
  return content
}

function applyVersionTarget(
  cwdReal: string,
  relativePath: string,
  target: StoredVersion,
  targetContent: Buffer | undefined,
  expectedCurrent: StoredVersion,
): boolean {
  const current = readDiskState(cwdReal, relativePath)
  if (!versionsMatch(expectedCurrent, current)) {
    throw new Error(`文件状态与记录不一致（可能已被后续修改）：${relativePath}`)
  }
  if (versionsMatch(target, current)) return false
  const chain = inspectTargetChain(cwdReal, relativePath, true)
  if (target.kind === 'absent') {
    if (!chain.exists) return false
    unlinkSync(chain.abs)
    return true
  }
  if (!targetContent) throw new Error('文件备份内容缺失')
  const parent = join(cwdReal, relativePath.split(sep).slice(0, -1).join(sep))
  // 父目录在 inspectTargetChain 中已逐段校验为真实目录。
  const temp = join(parent, `.profer-acp-rewind-${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, targetContent, { flag: 'wx', mode: 0o600 })
    chmodSync(temp, target.mode ?? 0o644)
    const beforeRename = lstatOrUndefined(chain.abs)
    if (beforeRename && (beforeRename.isSymbolicLink() || !beforeRename.isFile())) {
      throw new Error('目标路径在回退期间变成了非普通文件')
    }
    renameSync(temp, chain.abs)
    return true
  } catch (error) {
    try { unlinkSync(temp) } catch { /* 忽略临时文件清理失败 */ }
    throw new Error(`写入恢复文件失败（${relativePath}）：${messageOf(error)}`)
  }
}

function rollbackApplied(cwdReal: string, applied: RewindStep[], blobs: Map<string, Buffer>): string[] {
  const failures: string[] = []
  for (const step of [...applied].reverse()) {
    try {
      applyVersionTarget(
        cwdReal,
        step.relativePath,
        step.after,
        contentForVersion(step.after, blobs),
        step.before,
      )
    } catch (error) {
      failures.push(`${step.relativePath}: ${messageOf(error)}`)
    }
  }
  return failures
}

/**
 * 在会话锁内由 ACP 历史接口调用：按 removedUserUuids（旧→新）恢复被截掉轮次改动的文件，再提交历史。
 *
 * restoreFiles=false 时只提交历史并清理对应备份，不碰磁盘文件。
 * 任一校验、路径安全、备份完整性或磁盘现状不满足时，在修改文件前拒绝；
 * 恢复过程中失败或 commit 失败会回滚已改动的文件并保留备份清单。
 */
export async function rewindAcpFiles<T>(
  dir: string,
  id: string,
  cwd: string,
  removedUserUuids: string[],
  restoreFiles: boolean,
  commit: () => Promise<T>,
): Promise<T> {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('配置根无效')
  if (typeof id !== 'string' || !id.trim() || id.length > 512) throw new Error('会话 ID 无效')
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('主工作目录无效')
  if (!Array.isArray(removedUserUuids)) throw new Error('待回退用户消息列表无效')
  if (typeof restoreFiles !== 'boolean') throw new Error('文件恢复选项无效')
  if (typeof commit !== 'function') throw new Error('缺少历史提交函数')
  const seen = new Set<string>()
  for (const userUuid of removedUserUuids) {
    if (typeof userUuid !== 'string' || !userUuid.trim() || userUuid.length > 512) throw new Error('待回退用户消息 UUID 无效')
    if (seen.has(userUuid)) throw new Error('待回退用户消息 UUID 重复')
    seen.add(userUuid)
  }
  const cwdReal = canonicalDirectory(cwd, '主工作目录')

  if (!restoreFiles) {
    const result = await commit()
    cleanTurnsBestEffort(dir, id, removedUserUuids)
    return result
  }

  const storage = resolveSessionStorage(dir, id, false)
  const blobs = new Map<string, Buffer>()
  const steps: RewindStep[] = []
  if (storage) {
    for (const userUuid of [...removedUserUuids].reverse()) {
      const manifest = loadManifest(storage, userUuid, cwdReal, blobs)
      if (!manifest) continue
      if (manifest.blocked.length > 0) {
        const first = manifest.blocked[0]!
        throw new Error(`该轮存在无法安全回退的文件改动：${first.reason}`)
      }
      for (const entry of manifest.entries) steps.push({
        relativePath: entry.relativePath,
        before: entry.before,
        after: entry.after,
      })
    }
  }

  if (steps.length > 0) {
    // 预检：模拟逆序回退链，确认每步磁盘状态都与记录的写后状态一致，且路径无软链接/越界。
    const simulated = new Map<string, StoredVersion>()
    for (const step of steps) {
      let current = simulated.get(step.relativePath)
      if (!current) {
        current = readDiskState(cwdReal, step.relativePath)
        simulated.set(step.relativePath, current)
      }
      if (!versionsMatch(step.after, current)) {
        throw new Error(`文件已被后续修改或回退链不一致，无法安全恢复：${step.relativePath}`)
      }
      simulated.set(step.relativePath, step.before)
    }

    const applied: RewindStep[] = []
    try {
      for (const step of steps) {
        const current = readDiskState(cwdReal, step.relativePath)
        if (!versionsMatch(step.after, current)) {
          throw new Error(`文件已被后续修改或回退链不一致，无法安全恢复：${step.relativePath}`)
        }
        if (versionsMatch(step.before, current)) continue
        const changed = applyVersionTarget(
          cwdReal,
          step.relativePath,
          step.before,
          contentForVersion(step.before, blobs),
          step.after,
        )
        if (changed) applied.push(step)
      }
    } catch (error) {
      const failures = rollbackApplied(cwdReal, applied, blobs)
      if (failures.length > 0) {
        throw new Error(`文件回退失败且未能完全还原：${messageOf(error)}；${failures.join('；')}`, { cause: error })
      }
      throw error instanceof Error ? error : new Error(messageOf(error))
    }

    let result: T
    try {
      result = await commit()
    } catch (error) {
      const failures = rollbackApplied(cwdReal, applied, blobs)
      if (failures.length > 0) {
        throw new Error(`历史提交失败且文件未能完全还原：${failures.join('；')}`, { cause: error })
      }
      throw error
    }
    cleanTurnsBestEffort(dir, id, removedUserUuids)
    return result
  }

  const result = await commit()
  cleanTurnsBestEffort(dir, id, removedUserUuids)
  return result
}
