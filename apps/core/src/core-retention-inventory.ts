import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SESSION_BLOB_REFS_FIELD, validateSessionBlobRefs, type AgentWorkspace, type ChatMessage } from '@profer/shared'
import type { SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { assertResourcePath } from './resource-paths'
import { readCoreChatRetentionInventory } from './chat-retention-inventory'
import { readCoreShadowObjects } from './shadow-retention-reader'
import type { RetentionInventory, RetentionRawReferences, RetentionRoot, RetentionSourceClass } from './retention-collector'

const MAX_ENTRIES = 50_000
const MAX_SOURCE_BYTES = 128 * 1024 * 1024
const MAX_INVENTORY_BYTES = 512 * 1024 * 1024
function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
function state(path: string) {
  assertResourcePath(path)
  try { return lstatSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

/** Only these owned roots participate. Bound project checkouts themselves are never crawled. */
export function createCoreRetentionInventory(input: {
  configDir: string
  workspaceRoot?: string
  desktopSharedRoot: boolean
  /** Bound project roots may be edited outside this Core; opt in only under an actual writer exclusion proof. */
  projectRootsExclusive?: boolean
  workspaces(): readonly AgentWorkspace[]
  chatCodec: SessionPayloadCodec<ChatMessage>
  hasActiveWriters?(): boolean
  isDeletedChat?(conversationId: string): boolean
}) {
  const configDir = resolve(input.configDir)
  const identity = new Map<string, string>()
  function assertOwnedRoot(root: RetentionRoot) {
    const stat = state(root.path)
    if (!stat?.isDirectory()) throw new Error('RETENTION_ROOT_UNAVAILABLE')
    const key = `${realpathSync(root.path)}:${stat.dev}:${stat.ino}`
    const prior = identity.get(root.rootId)
    if (prior !== undefined && prior !== key) throw new Error('RETENTION_ROOT_CHANGED')
    identity.set(root.rootId, key)
  }
  function inventory(): RetentionInventory {
    const graph = readCoreChatRetentionInventory(configDir, input.chatCodec)
    if (input.desktopSharedRoot) graph.blockers.push('desktop-shared-root-writers-not-enrolled')
    if (input.hasActiveWriters?.()) graph.blockers.push('core-provider-or-workspace-write-in-progress')
    const rootById = new Map<string, string>([['core-config', configDir]])
    const workspaces = input.workspaces()
    if (workspaces.some(workspace => workspace.storageMode === 'project') && !input.projectRootsExclusive) graph.blockers.push('external-project-writers-not-enrolled')
    for (const workspace of workspaces) {
      if (workspace.storageMode !== 'project') continue
      const root = workspace.rootPath
      if (!root || !isAbsolute(root) || !state(root)?.isDirectory() || realpathSync(root) !== resolve(root)) {
        graph.blockers.push(`project-root-unavailable:${workspace.id}`); continue
      }
      const path = join(root, '.profer'), rootId = `project:${workspace.id}`
      if (!state(path)?.isDirectory()) { graph.blockers.push(`project-storage-unavailable:${workspace.id}`); continue }
      if (rootById.has(rootId) || [...rootById.values()].includes(path)) { graph.blockers.push('duplicate-project-root'); continue }
      rootById.set(rootId, path); graph.roots.push({ rootId, path })
    }
    const objectRoots = [...rootById.values()].flatMap(root => ['blobs', 'attachments', 'agent-attachment-backups', 'session-workspaces', 'tool-results', 'core-runtime/tool-results', 'agent-checkpoints', 'pi-checkpoints'].map(name => join(root, name)))
    function scanRecord(value: unknown, refs: RetentionRawReferences, depth = 0): void {
      if (depth > 100) throw new Error('RETENTION_SOURCE_DEPTH')
      if (typeof value === 'string') {
        // Native event/tool results can store paths in text and file URLs rather than structured attachment fields.
        // Match existing candidates conservatively; arbitrary text never grants ownership.
        if (value.startsWith('sha256:') && /^sha256:[0-9a-f]{64}$/.test(value)) refs.hashes.push(value)
        for (const match of value.matchAll(/(?:sha256:)?([a-f0-9]{64})(?![a-f0-9])/gi)) {
          const hash = match[1]!.toLowerCase()
          if (candidateHashes.has(hash)) refs.hashes.push(`sha256:${hash}`)
        }
        const inspectNames = (text: string) => {
          // A UUID path may be followed by punctuation or an extension. Index both the full
          // name and its stable UUID so plain text and JSON-escaped path mentions stay live.
          for (const match of text.matchAll(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi)) {
            for (const candidate of namedObjects.get(match[0].toLowerCase()) ?? []) refs.paths.push(candidate)
          }
        }
        inspectNames(value)
        if (/%[0-9a-f]{2}/i.test(value)) {
          try { inspectNames(decodeURIComponent(value)) } catch { /* Not a valid percent-encoded URI. */ }
        }
        if (isAbsolute(value) && objectRoots.some(root => inside(root, value)) && paths.has(resolve(value))) refs.paths.push(resolve(value))
        return
      }
      if (!value || typeof value !== 'object') return
      if (Array.isArray(value)) { for (const item of value) scanRecord(item, refs, depth + 1); return }
      const fields = value as Record<string, unknown>
      if (Object.hasOwn(fields, 'attachedDirectories')) {
        const directories = fields.attachedDirectories
        if (!Array.isArray(directories) || directories.some(dir => typeof dir !== 'string' || !isAbsolute(dir))) throw new Error('RETENTION_INVALID_DIRECTORY_REFS')
        for (const dir of directories as string[]) {
          const normalized = resolve(dir)
          for (const candidate of paths) if (candidate === normalized || inside(normalized, candidate)) refs.paths.push(candidate)
        }
      }
      if (Object.hasOwn(value, SESSION_BLOB_REFS_FIELD)) {
        const result = validateSessionBlobRefs(value)
        if (!result.ok) throw new Error('RETENTION_INVALID_BLOB_REFS')
        refs.hashes.push(...result.refs.map(ref => ref.hash))
      }
      for (const nested of Object.values(value)) scanRecord(nested, refs, depth + 1)
    }
    const candidateHashes = new Set<string>(), paths = new Set<string>(), namedObjects = new Map<string, string[]>()
    const chatSources = [...graph.sources]
    let entries = 0, inspectedBytes = 0
    function walk(path: string, visit: (path: string, bytes: number) => void, depth = 0): void {
      if (++entries > MAX_ENTRIES || depth > 32) throw new Error('RETENTION_INVENTORY_LIMIT')
      const st = state(path)
      if (!st) return
      if (st.isDirectory()) { for (const name of readdirSync(path).sort()) walk(join(path, name), visit, depth + 1); return }
      if (!st.isFile() || st.nlink !== 1) { graph.blockers.push(`unsafe-retention-entry:${path}`); return }
      inspectedBytes += st.size
      if (inspectedBytes > MAX_INVENTORY_BYTES) throw new Error('RETENTION_INVENTORY_BYTE_LIMIT')
      visit(path, st.size)
    }
    const blockedClasses = new Set<RetentionSourceClass>()
    function track(path: string, rootId: string, kind: RetentionSourceClass, bytes: number, plainText = false): void {
      const jsonl = /\.jsonl(?:\.bak)?$/.test(path)
      if (bytes > MAX_SOURCE_BYTES || (!plainText && !jsonl && !/\.json(?:\.bak)?$/.test(path))) {
        blockedClasses.add(kind); graph.blockers.push(`unclassified-${kind}-source:${path}`); return
      }
      graph.sources.push({ sourceId: path, kind, rootId, path, readReferences(raw) {
        const refs: RetentionRawReferences = { paths: [], hashes: [], issues: [] }
        const text = raw.toString('utf8')
        if (!Buffer.from(text).equals(raw)) return { ...refs, issues: ['invalid-utf8'] }
        try {
          if (plainText) scanRecord(text, refs)
          else if (jsonl) {
            for (const line of text.split('\n')) if (line.trim()) scanRecord(JSON.parse(line.replace(/^\uFEFF/, '')), refs)
          } else scanRecord(JSON.parse(text), refs)
        } catch (error) { refs.issues.push(error instanceof Error ? error.message : String(error)) }
        return refs
      } })
    }
    function tree(rootId: string, kind: RetentionSourceClass, names: readonly string[]) {
      const root = rootById.get(rootId)!
      for (const name of names) walk(join(root, name), (path, bytes) => track(path, rootId, kind, bytes))
    }
    for (const [rootId, root] of rootById) {
      walk(join(root, 'blobs'), (path, bytes) => {
        const parts = relative(join(root, 'blobs'), path).split(sep), hash = parts.at(-1)!
        if (bytes > MAX_SOURCE_BYTES || parts.length !== 3 || !/^[a-f0-9]{64}$/.test(hash) || parts[0] !== hash.slice(0, 2) || parts[1] !== hash.slice(2, 4)) {
          graph.blockers.push(`unclassified-blob:${path}`); return
        }
        candidateHashes.add(hash)
        graph.candidates.push({ path, rootId, objectId: `${rootId}:sha256:${hash}` })
        // Blobs are persisted UTF-8 strings. Even an otherwise unreferenced blob can retain
        // an attachment link through an old recovery record; scan it conservatively.
        graph.sources.push({ path, rootId, sourceId: `${rootId}:payload:${hash}`, kind: 'agent', readReferences(raw) {
          const refs: RetentionRawReferences = { paths: [], hashes: [], issues: [] }
          const text = raw.toString('utf8')
          if (!Buffer.from(text).equals(raw)) return { ...refs, issues: ['invalid-utf8'] }
          scanRecord(text, refs)
          return refs
        } })
      })
      if (rootId === 'core-config') continue
      tree(rootId, 'agent', ['sessions'])
      tree(rootId, 'upload', ['config.json'])
      tree(rootId, 'rewind', ['rewind'])
      tree(rootId, 'migration', ['migrations', 'backups', 'core-layout-staging'])
    }
    tree('core-config', 'chat', ['conversations.json', 'conversations.json.bak', 'conversations.json.tmp'])
    tree('core-config', 'agent', ['agent-sessions', 'agent-sessions.json', 'agent-sessions.json.bak', 'agent-sessions-pi-state.json', 'agent-sessions-pi-state.json.bak'])
    tree('core-config', 'fork', ['core-delegations.json', 'native-session-transactions', 'core-session-operation-journal'])
    tree('core-config', 'native', ['sdk-config/projects', 'pi-sessions', 'sdk-config/sessions/pi'])
    tree('core-config', 'rewind', ['agent-rewind', 'agent-checkpoints', 'pi-checkpoints', 'sdk-config/file-history'])
    const shadow = join(configDir, 'workspace-shadow')
    if (state(shadow)?.isDirectory()) for (const entry of readdirSync(shadow).sort()) {
      const directory = join(shadow, entry), repo = join(directory, 'repo.git'), marker = join(repo, 'profer-shadow-repo.json')
      if (!state(directory)?.isDirectory()) { graph.blockers.push(`unclassified-shadow-owner:${entry}`); continue }
      for (const name of readdirSync(directory).sort()) {
        if (name !== 'repo.git') { walk(join(directory, name), (path, bytes) => track(path, 'core-config', 'shadow', bytes)); continue }
        if (!state(marker)?.isFile()) { blockedClasses.add('shadow'); graph.blockers.push(`shadow-repo-unenrolled:${entry}`); continue }
        // Bind the Git read to every repository file identity. The collector rechecks the
        // roster and raw bytes after invoking readCoreShadowObjects via the marker reader.
        walk(repo, (path, bytes) => {
          if (bytes > MAX_SOURCE_BYTES) { blockedClasses.add('shadow'); graph.blockers.push(`shadow-file-too-large:${entry}`); return }
          graph.sources.push({ rootId: 'core-config', sourceId: path, path, kind: 'shadow', readReferences() {
            const refs: RetentionRawReferences = { paths: [], hashes: [], issues: [] }
            if (path === marker) readCoreShadowObjects(repo, text => scanRecord(text, refs))
            return refs
          } })
        })
      }
    }
    tree('core-config', 'migration', ['migrations', 'backups', 'migration-backups', 'core-layout-transfers', 'workspace-delete-backup', 'trash'])
    // Quarantined histories can still be restored. Their attachment/blob references must survive quarantine.
    walk(join(configDir, 'retention', 'reclaim-quarantine'), (path, bytes) => {
      const name = path.split(sep).at(-1)!
      if (name === 'origin.json') {
        // Original location is provenance for backup recovery, not a reference to a live object.
        return
      }
      if (/\.jsonl$/i.test(name)) track(path, 'core-config', 'migration', bytes)
      // 内容寻址 blob 本体被隔离后没有行内引用表可读；它不属于 live 候选，也不应阻断后续 GC。
      else if (/^[a-f0-9]{64}$/i.test(name)) return
      else if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\.[a-z0-9]{1,12})?$/i.test(name)) graph.blockers.push(`unclassified-reclaim-quarantine:${path}`)
    })
    tree('core-config', 'deletion', ['core-session-deletions.json', 'core-chat-deletions.json', 'core-workspace-operations.json'])
    tree('core-config', 'upload', ['workspaces.json', 'workspaces.json.bak'])
    for (const workspace of workspaces) {
      if (workspace.storageMode === 'project') continue
      if (!/^[^/\\:\u0000-\u001f]+$/.test(workspace.slug) || workspace.slug === '.' || workspace.slug === '..') throw new Error('RETENTION_WORKSPACE_SLUG_INVALID')
      const folder = resolve(input.workspaceRoot ?? join(configDir, 'workspaces'), workspace.slug)
      const config = join(folder, 'config.json')
      if (!state(config)) continue
      if (inside(configDir, config)) walk(config, (path, bytes) => track(path, 'core-config', 'upload', bytes))
      else {
        const rootId = `managed:${workspace.id}`
        graph.roots.push({ rootId, path: folder })
        walk(config, (path, bytes) => track(path, rootId, 'upload', bytes))
      }
    }
    for (const name of ['core-runtime/tool-results', 'tool-results']) {
      walk(join(configDir, name), (path, bytes) => track(path, 'core-config', 'tool', bytes, /[a-f0-9]{64}-[a-f0-9]{64}\.txt$/.test(path)))
    }
    // Upload bytes are not references. Pending uploads are protected by the separate pin ledger;
    // workbench files may be arbitrary recovery artifacts and must not be ignored for byte reclamation.
    for (const name of ['agent-attachment-backups', 'session-workspaces']) {
      walk(join(configDir, name), (path, bytes) => {
        const parts = relative(join(configDir, name), path).split(sep)
        const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
        // 上传批次（附件与一次导入一个批次）是受pin账本保护的原样副本，不参与引用扫描。
        if ((name === 'agent-attachment-backups' && parts.length === 3 && (uuid.test(parts[1]!) || /^import-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parts[1]!))) || (name === 'session-workspaces' && parts.length === 4 && parts[1] === 'attachments' && uuid.test(parts[2]!))) return
        track(path, 'core-config', 'upload', bytes)
      })
    }
    const classified: RetentionSourceClass[] = ['agent', 'fork', 'native', 'rewind', 'shadow', 'migration', 'tool', 'upload', 'deletion']
    graph.coverage.push(...classified.filter(kind => !blockedClasses.has(kind)))
    for (const source of graph.sources) {
      if (source.kind !== 'chat') continue
      const match = /^([0-9a-f-]{36})(?:\.discarded)?\.jsonl$/i.exec(source.path.split(sep).at(-1)!)
      if (match && input.isDeletedChat?.(match[1]!)) graph.candidates.push({ path: source.path, rootId: source.rootId, objectId: `deleted-chat:${match[1]}:${source.path.split(sep).at(-1)!}` })
    }
    for (const item of [...chatSources, ...graph.candidates.filter(candidate => /^([0-9a-f-]+)\//i.test(candidate.objectId))]) {
      const stat = state(item.path)
      if (!stat?.isFile()) throw new Error('RETENTION_CHAT_SOURCE_CHANGED')
      inspectedBytes += stat.size
      if (inspectedBytes > MAX_INVENTORY_BYTES) throw new Error('RETENTION_INVENTORY_BYTE_LIMIT')
    }
    for (const source of chatSources) {
      const read = source.readReferences
      source.readReferences = raw => {
        const refs = read(raw)
        if (!refs.issues.length) scanRecord(raw.toString('utf8'), refs)
        return refs
      }
    }
    for (const item of graph.candidates) {
      paths.add(item.path)
      const name = item.path.split(sep).at(-1)!.toLowerCase()
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/.exec(name)?.[0]
      if (uuid && !item.objectId.startsWith('deleted-chat:')) {
        const named = namedObjects.get(uuid) ?? []; named.push(item.path); namedObjects.set(uuid, named)
      }
    }
    return graph
  }
  return { inventory, assertOwnedRoot }
}
