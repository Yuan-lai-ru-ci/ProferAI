import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace, SDKMessage } from '@profer/shared'
import { readSessionBlobRefs } from '@profer/shared'
import { createSessionStorePaths, resolveOwnedSessionLayout, sessionMessagesPathForLayout } from '@profer/session-store'
import { createRetentionCoordinator, createRetentionPinStore, type RetentionOwner, type RetentionToken, type RetentionPin, type RetentionObjectRef } from '../../../packages/session-store/src/retention-coordinator'
import { createAgentPayloadCodec, type PayloadWriteContext, type SessionPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { blobPath, hashBlob, readBlob, readBlobSync, writeBlobSync } from '../../../packages/session-store/src/blob-store'

import { FILE_WRITERS, assertOwnedFile } from './file-retention-policy'
import { CHAT_DELETION_WRITER_ID } from './chat-deletion-service'
import type { CoreRetentionWritePorts } from '../../../packages/session-store/src/retention-coordinator'

const WRITER_ID = 'core-agent-payload'

type SessionLookup = { getMetaReadOnly(id: string): AgentSessionMeta | undefined }
type WorkspaceLookup = { list(): AgentWorkspace[] }

export interface CoreAgentPayloadWriteOperation {
  readonly context: PayloadWriteContext
  complete(sessionId?: string): void
  release(): void
}

export interface CoreAgentPayloadHost {
  readonly codec: SessionPayloadCodec<SDKMessage>
  readonly coordinator: ReturnType<typeof createRetentionCoordinator>
  readonly pins: ReturnType<typeof createRetentionPinStore>
  fileWriter(kind: keyof typeof FILE_WRITERS): CoreRetentionWritePorts
  messagePath(sessionId: string): string
  begin(sessionId: string): CoreAgentPayloadWriteOperation
  beginFor(meta: AgentSessionMeta): CoreAgentPayloadWriteOperation
  registerPayloadWriter(writerId: string, validate: {
    assertOwnedObject(object: RetentionObjectRef, owner: RetentionOwner, writerId: string): void
    verifyTransfer(pin: RetentionPin, evidence: { sourceId: string; revision: string }): boolean
  }): void
  recover(): void
}

function digest(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex') }

export function createCoreAgentPayloadHost(options: {
  configDir: string
  sessions: SessionLookup
  workspaces: WorkspaceLookup
}): CoreAgentPayloadHost {
  const paths = createSessionStorePaths(options.configDir)
  const writerIds = [WRITER_ID, ...Object.values(FILE_WRITERS), 'core-chat-payload', 'core-chat-conversation', 'core-chat-request', CHAT_DELETION_WRITER_ID]
  const coordinator = createRetentionCoordinator(writerIds)
  for (const writer of writerIds) coordinator.registerWriter(writer)
  const owners = new Map<RetentionToken, string>()
  const pinsByToken = new Map<string, string[]>()
  const routeOverrides = new Map<string, AgentSessionMeta>()

  const metaFor = (id: string): AgentSessionMeta => {
    const override = routeOverrides.get(id)
    if (override) return override
    const meta = options.sessions.getMetaReadOnly(id)
    if (!meta) throw new Error(`会话不存在: ${id}`)
    return meta
  }
  const workspaceFor = (meta: Pick<AgentSessionMeta, 'workspaceId'>): AgentWorkspace | undefined =>
    meta.workspaceId ? options.workspaces.list().find(item => item.id === meta.workspaceId) : undefined
  const layoutFor = (id: string) => {
    const meta = metaFor(id)
    return { meta, layout: resolveOwnedSessionLayout(meta, workspaceFor(meta)) }
  }
  const messagePath = (sessionId: string): string => {
    const { meta, layout } = layoutFor(sessionId)
    return sessionMessagesPathForLayout(paths, meta.id, layout)
  }
  const blobPathsForLayout = (layout: ReturnType<typeof resolveOwnedSessionLayout>) => {
    return layout.kind === 'project' && layout.dataDir ? { blobsDir: resolve(layout.dataDir, '..', '..', 'blobs') } : paths
  }
  const blobPathsFor = (id: string) => blobPathsForLayout(layoutFor(id).layout)
  const objectFor = (ownerId: string, content: string): RetentionObjectRef => {
    const hash = hashBlob(content)
    return { objectId: hash, path: blobPath(blobPathsFor(ownerId), hash), sha256: hash.slice(7), bytes: Buffer.byteLength(content, 'utf8') }
  }
  const assertOwnedObject = (object: RetentionObjectRef, owner: RetentionOwner, writer: string): void => {
    if (writer !== WRITER_ID) return assertOwnedFile(options.configDir, object, owner, writer)
    if (owner.kind !== 'agent' || !/^[0-9a-f]{64}$/.test(object.sha256 ?? '') || object.objectId !== `sha256:${object.sha256}` || object.bytes === undefined) throw new Error('RETENTION_OBJECT_NOT_OWNED')
    const route = owner.provisionalRoute
    if (route && (!['managed', 'project'].includes(route.storageLayout) || (route.workspaceId !== undefined && typeof route.workspaceId !== 'string'))) throw new Error('INVALID_PROVISIONAL_ROUTE')
    const indexed = options.sessions.getMetaReadOnly(owner.id)
    if (route && indexed && route.workspaceId !== indexed.workspaceId) throw new Error('RETENTION_OBJECT_NOT_OWNED')
    const roots = route && !indexed
      ? blobPathsForLayout(resolveOwnedSessionLayout({ id: owner.id, ...route }, workspaceFor(route)))
      : blobPathsFor(owner.id)
    const expectedPath = blobPath(roots, object.objectId)
    if (object.path !== expectedPath) throw new Error('RETENTION_OBJECT_NOT_OWNED')
  }
  const verifyTransfer = (pin: RetentionPin, evidence: { sourceId: string; revision: string }): boolean => {
    if (pin.writerId !== WRITER_ID || pin.owner.kind !== 'agent' || !options.sessions.getMetaReadOnly(pin.owner.id) || evidence.sourceId !== messagePath(pin.owner.id)) return false
    let raw: string
    try { raw = readFileSync(evidence.sourceId, 'utf8') } catch { return false }
    if (digest(raw) !== evidence.revision) return false
    const refs = new Map<string, Set<string>>()
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      const parsed = codec.parseStored(pin.owner, line)
      if (!parsed.ok || parsed.issues.length) return false
      for (const ref of readSessionBlobRefs(parsed.message)) {
        const sizes = refs.get(ref.hash) ?? new Set<string>()
        sizes.add(`${ref.bytes}/${ref.chars}`)
        refs.set(ref.hash, sizes)
      }
    }
    return pin.objects.every(object => {
      const sizes = refs.get(object.objectId)
      if (!sizes) return false
      try {
        const content = readBlobSync(blobPathsFor(pin.owner.id), object.objectId)
        return content !== null && Buffer.byteLength(content, 'utf8') === object.bytes && sizes.has(`${object.bytes}/${content.length}`)
      } catch { return false }
    })
  }
  const pins = createRetentionPinStore({
    directory: `${options.configDir}/retention`, coordinator, assertOwnedObject, verifyTransfer,
  })
  const codec = createAgentPayloadCodec({
    write(owner, content, context) {
      const token = context?.retentionToken
      if (!token) throw new Error('CORE_AGENT_RETENTION_CONTEXT_REQUIRED')
      coordinator.assertWriter(token, WRITER_ID)
      if (owners.get(token) !== owner.id || owner.kind !== 'agent') throw new Error('CORE_AGENT_RETENTION_OWNER_MISMATCH')
      const object = objectFor(owner.id, content)
      const provisional = routeOverrides.get(owner.id)
      const pinOwner: RetentionOwner = provisional
        ? { ...owner, provisionalRoute: { workspaceId: provisional.workspaceId, storageLayout: layoutFor(owner.id).layout.kind } }
        : owner
      const pin = pins.create({ owner: pinOwner, writerId: WRITER_ID, objects: [object] }, token)
      const ids = pinsByToken.get(token.id) ?? []
      ids.push(pin.pinId); pinsByToken.set(token.id, ids)
      return writeBlobSync(blobPathsFor(owner.id), content)
    },
    read: (owner, ref) => readBlob(blobPathsFor(owner.id), ref.hash),
  })
  const complete = (token: RetentionToken, sessionId: string): void => {
    coordinator.assertWriter(token, WRITER_ID)
    if (owners.get(token) !== sessionId) throw new Error('CORE_AGENT_RETENTION_OWNER_MISMATCH')
    if (!pinsByToken.has(token.id)) return
    const raw = readFileSync(messagePath(sessionId), 'utf8')
    const evidence = { sourceId: messagePath(sessionId), revision: digest(raw) }
    for (const pinId of pinsByToken.get(token.id) ?? []) {
      pins.transfer(pinId, evidence, token)
      pins.retireTransferred(pinId, token)
    }
    pinsByToken.delete(token.id)
  }
  const start = (sessionId: string, provisional?: AgentSessionMeta): CoreAgentPayloadWriteOperation => {
    if (routeOverrides.has(sessionId)) throw new Error('CORE_AGENT_PROVISIONAL_OWNER_BUSY')
    const lease = coordinator.enterWriter(WRITER_ID)
    owners.set(lease.token, sessionId)
    if (provisional) routeOverrides.set(sessionId, provisional)
    return {
      context: { retentionToken: lease.token },
      complete: target => complete(lease.token, target ?? sessionId),
      release() {
        if (!owners.delete(lease.token)) return
        pinsByToken.delete(lease.token.id)
        if (provisional) routeOverrides.delete(sessionId)
        lease.release()
      },
    }
  }
  const begin = (id: string) => { metaFor(id); return start(id) }
  const beginFor = (meta: AgentSessionMeta) => {
    const existing = options.sessions.getMetaReadOnly(meta.id)
    const layout = resolveOwnedSessionLayout(meta, workspaceFor(meta))
    if (existing && (existing.workspaceId !== meta.workspaceId ||
      sessionMessagesPathForLayout(paths, meta.id, layout) !== messagePath(meta.id))) throw new Error('CORE_AGENT_RETENTION_OWNER_MISMATCH')
    return start(meta.id, existing ? undefined : meta)
  }
  const recover = (): void => {
    const lease = coordinator.enterWriter(WRITER_ID)
    try {
      pins.recoverTransfers(WRITER_ID, lease.token)
      for (const pin of pins.snapshot().pins.filter(item => item.writerId === WRITER_ID && item.state === 'pending')) {
        try {
          const evidence = { sourceId: messagePath(pin.owner.id), revision: digest(readFileSync(messagePath(pin.owner.id), 'utf8')) }
          pins.transfer(pin.pinId, evidence, lease.token)
          pins.retireTransferred(pin.pinId, lease.token)
        } catch { /* Failed writes remain pending until authoritative refs appear. */ }
      }
    } finally { lease.release() }
  }
  return { codec, coordinator, pins, registerPayloadWriter: (writerId, validate) => pins.registerWriter(writerId, validate), fileWriter: kind => ({ coordinator, pins, writerId: FILE_WRITERS[kind] }), messagePath, begin, beginFor, recover }
}

export { WRITER_ID as CORE_AGENT_PAYLOAD_WRITER_ID }
