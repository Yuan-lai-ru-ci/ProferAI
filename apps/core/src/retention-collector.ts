import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { PayloadOwner, SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { validateSessionBlobRefs } from '../../../packages/shared/src/constants/session-storage'
import { RetentionError, type RetentionCoordinator, type RetentionPinStore, type RetentionToken } from '../../../packages/session-store/src/retention-coordinator'

/** 每类需要宿主显式声明完整枚举，包括确实为空；不能拿sidebar/active path替代。 */
export const RETENTION_SOURCE_CLASSES = ['agent', 'chat', 'fork', 'native', 'rewind', 'shadow', 'migration', 'request', 'tool', 'upload', 'deletion'] as const
export type RetentionSourceClass = typeof RETENTION_SOURCE_CLASSES[number]
export interface RetentionRawReferences { paths: string[]; hashes: string[]; issues: string[] }
export interface RetentionSource {
  sourceId: string; kind: RetentionSourceClass; rootId: string; path: string
  /** A/B/原生adapter提供严格版本化raw reader；未知格式必须issues或throw，禁止hydrate/lazy migration。 */
  readReferences(bytes: Buffer): RetentionRawReferences
}
export interface RetentionRoot { rootId: string; path: string }
export interface RetentionCandidate { objectId: string; rootId: string; path: string }
export interface RetentionInventory {
  roots: RetentionRoot[]; sources: RetentionSource[]; candidates: RetentionCandidate[]
  coverage: RetentionSourceClass[]; blockers: string[]
}
export interface RetentionGraph {
  complete: boolean; revision: string; blockers: string[]
  protectedPaths: string[]; protectedHashes: string[]
  candidates: Array<RetentionCandidate & { sha256: string; bytes: number; protected: boolean }>
}
export interface RetentionCollectorPorts {
  coordinator: RetentionCoordinator; pins: RetentionPinStore
  /** 调用两次，宿主严格枚举受管根/全部raw来源/对象；未装配类别不得宣称coverage。 */
  inventory(): RetentionInventory
  assertOwnedRoot(root: RetentionRoot): void
}
export interface CoreRetentionDeletePorts {
  coordinator: RetentionCoordinator
  collect(): RetentionGraph
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

/** 直接消费A的严格stored codec，不hydrate；附件路径由所属宿主adapter明确映射。 */
export function createPayloadRetentionReader<T extends object>(
  owner: PayloadOwner,
  codec: SessionPayloadCodec<T>,
  attachments: (stored: T) => { paths: string[]; issues: string[] },
): (bytes: Buffer) => RetentionRawReferences {
  return bytes => {
    const paths: string[] = [], hashes: string[] = [], issues: string[] = []
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) return { paths, hashes, issues: ['invalid-utf8'] }
    text.split('\n').forEach((line, index) => {
      if (!line.trim()) return
      const parsed = codec.parseStored(owner, line)
      issues.push(...parsed.issues.map(issue => `line:${index + 1}:${issue.path}:${issue.code}`))
      if (!parsed.ok) return
      const refs = validateSessionBlobRefs(parsed.message)
      if (!refs.ok) { issues.push(...refs.issues.map(issue => `line:${index + 1}:${issue.path}:${issue.code}`)); return }
      hashes.push(...refs.refs.map(ref => ref.hash))
      const attachmentRefs = attachments(parsed.message)
      paths.push(...attachmentRefs.paths); issues.push(...attachmentRefs.issues.map(issue => `line:${index + 1}:${issue}`))
    })
    return { paths, hashes, issues }
  }
}
function contained(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
function checked(root: string, path: string): string {
  const canonical = resolve(path)
  if (!contained(root, canonical)) throw new Error('受管路径越界')
  let cursor = root
  for (const part of relative(root, canonical).split(sep)) {
    cursor = resolve(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) throw new Error('受管路径包含符号链接')
  }
  if (!contained(realpathSync(root), realpathSync(canonical))) throw new Error('受管真实路径越界')
  return canonical
}
function rawFile(root: string, path: string): { bytes: Buffer; identity: string } {
  const full = checked(root, path)
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) throw new Error('来源不是普通文件')
    const bytes = readFileSync(fd), after = fstatSync(fd)
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== bytes.length || after.size !== bytes.length) throw new Error('读取期间对象变化')
    const live = lstatSync(checked(root, full))
    if (live.dev !== after.dev || live.ino !== after.ino) throw new Error('对象身份已替换')
    return { bytes, identity: `${after.dev}:${after.ino}:${hash(bytes)}` }
  } finally { closeSync(fd) }
}
function descriptor(inventory: RetentionInventory): string {
  return JSON.stringify({ roots: inventory.roots, sources: inventory.sources.map(({ readReferences: _, ...source }) => source), candidates: inventory.candidates, coverage: inventory.coverage, blockers: inventory.blockers })
}

/** C1只读扫描内核。真实A/B/D适配未装配时complete=false；没有apply/API。 */
export function collectRetentionGraph(ports: RetentionCollectorPorts): RetentionGraph {
  const blockers: string[] = [], revisions: string[] = [], protectedPaths = new Set<string>(), protectedHashes = new Set<string>()
  const candidates: RetentionGraph['candidates'] = []
  let inventory: RetentionInventory
  try { inventory = ports.inventory() } catch (error) { return { complete: false, revision: hash(String(error)), blockers: [`inventory:${String(error)}`], protectedPaths: [], protectedHashes: [], candidates: [] } }
  const initialDescriptor = descriptor(inventory)
  inventory = { roots: inventory.roots.map(root => ({ ...root })), sources: inventory.sources.map(source => ({ ...source })), candidates: inventory.candidates.map(object => ({ ...object })), coverage: [...inventory.coverage], blockers: [...inventory.blockers] }
  if (!inventory.roots.length) blockers.push('missing-owned-roots')
  const admission = ports.coordinator.snapshot()
  if (admission.activeWriters) blockers.push('active-writers')
  blockers.push(...admission.missingWriters.map(writer => `unregistered-writer:${writer}`), ...inventory.blockers)
  for (const kind of RETENTION_SOURCE_CLASSES) if (!inventory.coverage.includes(kind)) blockers.push(`missing-source:${kind}`)
  const roots = new Map<string, string>(), rootIdentities = new Map<string, string>()
  for (const root of inventory.roots) {
    try {
      if (!root.rootId || roots.has(root.rootId)) throw new Error('重复root身份')
      ports.assertOwnedRoot(root)
      if (lstatSync(root.path).isSymbolicLink() || !lstatSync(root.path).isDirectory()) throw new Error('root身份异常')
      const canonical = realpathSync(root.path), stat = lstatSync(canonical)
      roots.set(root.rootId, resolve(root.path)); rootIdentities.set(root.rootId, `${canonical}:${stat.dev}:${stat.ino}`); revisions.push(`root:${root.rootId}:${canonical}:${stat.dev}:${stat.ino}`)
    } catch (error) { blockers.push(`root:${root.rootId}:${String(error)}`) }
  }
  const sourceIds = new Set<string>(), beforeSources = new Map<string, string>()
  for (const source of inventory.sources) {
    try {
      if (!source.sourceId || sourceIds.has(source.sourceId) || !RETENTION_SOURCE_CLASSES.includes(source.kind)) throw new Error('来源身份无效或重复')
      sourceIds.add(source.sourceId)
      const root = roots.get(source.rootId); if (!root) throw new Error('来源root不可用')
      const raw = rawFile(root, source.path)
      revisions.push(`source:${source.sourceId}:${source.kind}:${source.path}:${raw.identity}`); beforeSources.set(source.sourceId, raw.identity)
      const refs = source.readReferences(raw.bytes)
      if (!refs || !Array.isArray(refs.paths) || !Array.isArray(refs.hashes) || !Array.isArray(refs.issues)) throw new Error('严格reader合同无效')
      blockers.push(...refs.issues.map(issue => `source:${source.sourceId}:${issue}`))
      for (const path of refs.paths) {
        if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('非规范对象路径')
        const owned = [...roots.values()].find(candidate => contained(candidate, resolve(path)))
        if (!owned) throw new Error('引用对象未授权根')
        protectedPaths.add(checked(owned, path))
      }
      for (const value of refs.hashes) { if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error('非规范hash'); protectedHashes.add(value.slice(7)) }
    } catch (error) { blockers.push(`source:${source.sourceId}:${String(error)}`) }
  }
  const pinSnapshot = ports.pins.snapshot(); blockers.push(...pinSnapshot.blockers.map(item => `pin:${item}`)); revisions.push(`pins:${pinSnapshot.revision}`)
  for (const pin of pinSnapshot.pins) for (const object of pin.objects) {
    protectedPaths.add(resolve(object.path)); if (object.sha256) protectedHashes.add(object.sha256)
  }
  const ids = new Set<string>(), beforeCandidates = new Map<string, string>()
  for (const object of inventory.candidates) {
    try {
      if (!object.objectId || ids.has(object.objectId)) throw new Error('重复对象身份')
      ids.add(object.objectId)
      const root = roots.get(object.rootId); if (!root) throw new Error('对象root不可用')
      const raw = rawFile(root, object.path), sha256 = hash(raw.bytes)
      revisions.push(`object:${object.objectId}:${object.path}:${raw.identity}`); beforeCandidates.set(object.objectId, raw.identity)
      candidates.push({ ...object, path: resolve(object.path), sha256, bytes: raw.bytes.length, protected: protectedPaths.has(resolve(object.path)) || protectedHashes.has(sha256) })
    } catch (error) { blockers.push(`object:${object.objectId}:${String(error)}`) }
  }
  // 再读内容和清单，不用mtime证明稳定；宿主还必须在独占期间执行删除。
  try {
    if (initialDescriptor !== descriptor(ports.inventory())) blockers.push('inventory-changed')
    for (const root of inventory.roots) if (rootIdentities.has(root.rootId)) {
      ports.assertOwnedRoot(root)
      const stat = lstatSync(root.path)
      if (stat.isSymbolicLink() || `${realpathSync(root.path)}:${stat.dev}:${stat.ino}` !== rootIdentities.get(root.rootId)) blockers.push(`root-changed:${root.rootId}`)
    }
    for (const source of inventory.sources) if (beforeSources.has(source.sourceId) && rawFile(roots.get(source.rootId)!, source.path).identity !== beforeSources.get(source.sourceId)) blockers.push(`source-changed:${source.sourceId}`)
    for (const object of inventory.candidates) if (beforeCandidates.has(object.objectId) && rawFile(roots.get(object.rootId)!, object.path).identity !== beforeCandidates.get(object.objectId)) blockers.push(`object-changed:${object.objectId}`)
    if (ports.pins.snapshot().revision !== pinSnapshot.revision) blockers.push('pins-changed')
    if (ports.coordinator.snapshot().activeWriters) blockers.push('active-writers')
    if (ports.coordinator.snapshot().epoch !== admission.epoch) blockers.push('writer-epoch-changed')
  } catch (error) { blockers.push(`recheck:${String(error)}`) }
  revisions.push(initialDescriptor, JSON.stringify(blockers))
  return { complete: blockers.length === 0, revision: hash(revisions.sort().join('\n')), blockers, protectedPaths: [...protectedPaths].sort(), protectedHashes: [...protectedHashes].sort(), candidates }
}

/** 只能在同一coordinator的exclusive lease期间调用；不因删除owner而忽略其他fork。 */
export function assertRetentionDeletion(path: string, ports: CoreRetentionDeletePorts, token: RetentionToken): void {
  ports.coordinator.assertExclusive(token)
  const graph = ports.collect()
  if (!graph.complete) throw new RetentionError('INCOMPLETE', graph.blockers.join(';'))
  const target = resolve(path)
  if (graph.protectedPaths.some(ref => ref === target || contained(target, ref)) || graph.candidates.some(object => object.protected && (object.path === target || contained(target, object.path)))) throw new RetentionError('REFERENCED')
  // 只允许完整枚举出的普通对象，不接受category/root递归删除。
  if (!graph.candidates.some(object => object.path === target)) throw new RetentionError('INCOMPLETE', '对象不在权威inventory')
}
