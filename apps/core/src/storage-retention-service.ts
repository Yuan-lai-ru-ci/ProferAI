import { createHash, randomUUID } from 'node:crypto'
import { constants, fstatSync, lstatSync, renameSync, mkdirSync, openSync, fsyncSync, closeSync, readFileSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { collectRetentionGraph, type RetentionCollectorPorts, type RetentionGraph } from './retention-collector'
import { assertResourcePath } from './resource-paths'
import { RetentionError } from '../../../packages/session-store/src/retention-coordinator'

/** Move loose, unreferenced objects into a Core-owned quarantine, not an irreversible unlink. */
export function createCoreStorageRetention(ports: RetentionCollectorPorts & {
  configDir: string
  /** Independent of graph reachability: require an explicit durable deletion/retirement decision. */
  authorizesReclaim(candidate: RetentionGraph['candidates'][number]): boolean
}) {
  const quarantine = join(ports.configDir, 'retention', 'reclaim-quarantine')
  type Candidate = RetentionGraph['candidates'][number]
  const config = resolve(ports.configDir)
  const contained = (path: string) => {
    const rel = relative(config, path)
    return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  const candidates = (graph: RetentionGraph) => graph.candidates.filter(candidate => !candidate.protected && basename(candidate.path) !== 'origin.json' && contained(candidate.path) && ports.authorizesReclaim(candidate))
  function verifyObject(item: Candidate) {
    const source = assertResourcePath(item.path)
    if (!contained(source)) throw new Error('RETENTION_PATH_OUTSIDE_CONFIG')
    const fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== item.bytes || createHash('sha256').update(readFileSync(fd)).digest('hex') !== item.sha256) throw new Error('RETENTION_OBJECT_CHANGED')
      assertSameObject(source, stat)
      return { source, stat }
    } finally { closeSync(fd) }
  }
  function assertSameObject(path: string, previous: Stats) {
    const live = lstatSync(assertResourcePath(path))
    if (!live.isFile() || live.nlink !== 1 || live.dev !== previous.dev || live.ino !== previous.ino || live.size !== previous.size || live.ctimeMs !== previous.ctimeMs) throw new Error('RETENTION_OBJECT_CHANGED')
  }
  const eligible = (graph: RetentionGraph) => graph.complete ? candidates(graph).filter(candidate => lstatSync(candidate.path).nlink === 1) : []
  const revision = (graph: RetentionGraph, items: ReturnType<typeof eligible>) => createHash('sha256').update(JSON.stringify([graph.revision, items.map(item => [item.path, item.sha256]).sort()])).digest('hex')
  const preview = () => {
    const graph = collectRetentionGraph(ports), items = eligible(graph)
    return { complete: graph.complete, blockers: graph.blockers, revision: revision(graph, items), eligibleCount: items.length, eligibleBytes: items.reduce((n, item) => n + item.bytes, 0) }
  }
  function apply(expectedRevision: unknown) {
    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error('INVALID_DOMAIN_REQUEST')
    const lease = ports.coordinator.enterExclusive()
    try {
      const graph = collectRetentionGraph(ports)
      if (!graph.complete) throw new RetentionError('INCOMPLETE', graph.blockers.join(';'))
      const items = eligible(graph)
      if (expectedRevision !== revision(graph, items)) throw new RetentionError('CONFLICT', 'retention revision changed')
      const result = { quarantinedBytes: 0, quarantinedCount: 0, errors: [] as string[] }
      for (const item of items) {
        try {
          const { source, stat } = verifyObject(item)
          const runDir = join(quarantine, randomUUID()), target = join(runDir, basename(source))
          mkdirSync(assertResourcePath(quarantine), { recursive: true, mode: 0o700 })
          mkdirSync(runDir, { mode: 0o700 })
          if (lstatSync(runDir).dev !== stat.dev) throw new Error('RETENTION_CROSS_VOLUME')
          const metadata = openSync(join(runDir, 'origin.json'), 'wx', 0o600)
          try {
            const relativePath = relative(config, source)
            writeFileSync(metadata, JSON.stringify({ version: 1, originalPath: relativePath, filename: basename(source), sha256: item.sha256 }))
            fsyncSync(metadata)
          } finally { closeSync(metadata) }
          syncDirectory(runDir); syncDirectory(quarantine)
          ports.coordinator.assertExclusive(lease.token)
          if (!ports.authorizesReclaim(item)) throw new Error('RETENTION_INTENT_CHANGED')
          assertSameObject(source, stat)
          renameSync(source, target)
          result.quarantinedBytes += item.bytes; result.quarantinedCount++
          syncDirectory(runDir); syncDirectory(dirname(source))
        } catch (error) { result.errors.push(`${item.objectId}: ${error instanceof Error ? error.message : String(error)}`) }
      }
      return result
    } finally { lease.release() }
  }
  function purge(expectedRevision: unknown, confirm: unknown) {
    if (confirm !== 'permanent' || typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error('INVALID_DOMAIN_REQUEST')
    const lease = ports.coordinator.enterExclusive()
    try {
      const graph = collectRetentionGraph(ports)
      if (!graph.complete) throw new RetentionError('INCOMPLETE', graph.blockers.join(';'))
      const allowed = eligible(graph)
      if (revision(graph, allowed) !== expectedRevision) throw new RetentionError('CONFLICT', 'retention revision changed')
      let freedBytes = 0, deletedCount = 0
      const errors: string[] = []
      for (const item of allowed) {
        try {
          const { source, stat } = verifyObject(item)
          ports.coordinator.assertExclusive(lease.token)
          if (!ports.authorizesReclaim(item)) throw new Error('RETENTION_INTENT_CHANGED')
          assertSameObject(source, stat)
          unlinkSync(source); freedBytes += item.bytes; deletedCount++
          syncDirectory(dirname(source))
        } catch (error) { errors.push(`${item.objectId}: ${error instanceof Error ? error.message : String(error)}`) }
      }
      return { freedBytes, deletedCount, errors }
    } finally { lease.release() }
  }
  return { preview, apply, purge }
}

/** Schedules only the provided policy. Incomplete inventories and active writers never apply. */
export function scheduleCoreStorageRetention(service: ReturnType<typeof createCoreStorageRetention>, onError: (error: unknown) => void, intervalMs = 24 * 60 * 60 * 1000): () => void {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000) throw new Error('INVALID_RETENTION_INTERVAL')
  const timer = setInterval(() => {
    try {
      const plan = service.preview()
      if (!plan.complete || !plan.eligibleCount) return
      const result = service.apply(plan.revision)
      if (result.errors.length) onError(new Error(result.errors.join('; ')))
    } catch (error) { onError(error) }
  }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
function syncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
