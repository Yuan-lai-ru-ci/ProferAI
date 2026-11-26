import { createHash } from 'node:crypto'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'
import { validateSessionBlobRefs } from '@profer/shared'
import { createAgentPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import type { createCorePayloadReader } from './payload-read-service'

const MAX_HISTORY_BYTES = 1024 * 1024
const MAX_TITLE = 200
function digest(text: string): string { return createHash('sha256').update(text, 'utf8').digest('hex') }
interface TranscriptArchive { format: 'profer.core.transcript.v1'; title: string; runtime: 'pi' | 'claude'; messages: SDKMessage[]; checksum: string }
const codec = createAgentPayloadCodec({ read: async () => null, write: () => { throw new Error('READ_ONLY_CODEC') } })
function transferable(m: SDKMessage) {
  // This format transfers a conversation transcript, not host/native/checkpoint or UI bindings.
  if (m.type !== 'user' && m.type !== 'assistant' && m.type !== 'system') throw new Error('LAYOUT_TRANSFER_UNSUPPORTED_RECORD')
  const refs = validateSessionBlobRefs(m)
  if (!refs.ok || refs.refs.length) throw new Error('LAYOUT_TRANSFER_UNVERIFIED_PAYLOAD')
  const scan = (value: unknown, depth = 0): void => {
    if (depth > 32) throw new Error('LAYOUT_TRANSFER_UNSUPPORTED_RECORD')
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) { for (const item of value) scan(item, depth + 1); return }
    for (const [key, nested] of Object.entries(value)) {
      if (/^(attachedFiles|attachments|localPath|attachmentPath|tool_use_result|_provenance|_proferBlobsMissing)$/i.test(key) || (key === 'type' && /^(tool_use|tool_result|image|document)$/.test(String(nested)))) throw new Error('LAYOUT_TRANSFER_UNSUPPORTED_REFERENCE')
      scan(nested, depth + 1)
    }
  }
  scan(m)
}
/** Data-only, credential-free portable transcript. Clients never supply local filesystem paths. */
export function createCoreTranscriptTransfer(ports: {
  payloads: Pick<ReturnType<typeof createCorePayloadReader>, 'history'>
  getMeta(id: string): AgentSessionMeta | undefined
  busy(id: string): boolean
  importTranscript(input: { workspaceId: string; title: string; runtime: 'pi' | 'claude'; messages: SDKMessage[]; importId: string; checksum: string }): AgentSessionMeta
}) {
  async function exportTranscript(id: unknown): Promise<TranscriptArchive> {
    if (typeof id !== 'string' || !id || ports.busy(id)) throw new Error('INVALID_DOMAIN_REQUEST')
    const meta = ports.getMeta(id)
    if (!meta) throw new Error('SESSION_NOT_FOUND')
    const history = ports.payloads.history(id), messages: SDKMessage[] = []
    let bytes = 0
    for (const stored of history.messages()) {
      const message = await history.hydrate(stored)
      const normalized = { ...message }
      delete (normalized as Record<string, unknown>)._proferBlobs
      transferable(normalized)
      bytes += Buffer.byteLength(JSON.stringify(normalized))
      if (bytes > MAX_HISTORY_BYTES) throw new Error('LAYOUT_TRANSFER_SIZE_LIMIT')
      messages.push(normalized)
    }
    history.assertCurrent()
    if (ports.busy(id)) throw new Error('LAYOUT_TRANSFER_BUSY')
    const payload = { format: 'profer.core.transcript.v1' as const, title: meta.title, runtime: meta.agentRuntime === 'pi' ? 'pi' as const : 'claude' as const, messages }
    return { ...payload, checksum: digest(JSON.stringify(payload)) }
  }
  function importTranscript(value: unknown, workspaceId: unknown, importId: unknown) {
    if (typeof workspaceId !== 'string' || !workspaceId || !/^[a-zA-Z0-9_-]{1,160}$/.test(String(importId)) || typeof importId !== 'string') throw new Error('INVALID_DOMAIN_REQUEST')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_DOMAIN_REQUEST')
    const d = value as Partial<TranscriptArchive>
    if (d.format !== 'profer.core.transcript.v1' || typeof d.title !== 'string' || !d.title || d.title.length > MAX_TITLE || (d.runtime !== 'pi' && d.runtime !== 'claude') || !Array.isArray(d.messages)) throw new Error('INVALID_DOMAIN_REQUEST')
    const payload = { format: d.format, title: d.title, runtime: d.runtime, messages: d.messages }
    const raw = JSON.stringify(payload)
    if (Buffer.byteLength(raw) > MAX_HISTORY_BYTES || digest(raw) !== d.checksum) throw new Error('LAYOUT_TRANSFER_BAD_CHECKSUM_OR_SIZE')
    const ids = new Set<string>()
    for (const item of d.messages) {
      const parsed = codec.parseStored({ kind: 'agent', id: importId }, JSON.stringify(item))
      if (!parsed.ok || parsed.issues.length) throw new Error('LAYOUT_TRANSFER_UNSUPPORTED_RECORD')
      transferable(parsed.message)
      const uuid = (parsed.message as { uuid?: string }).uuid
      if (uuid && (typeof uuid !== 'string' || ids.has(uuid))) throw new Error('LAYOUT_TRANSFER_DUPLICATE_MESSAGE')
      if (uuid) ids.add(uuid)
    }
    return ports.importTranscript({ workspaceId, importId, title: d.title, runtime: d.runtime, messages: d.messages, checksum: d.checksum! })
  }
  return { exportTranscript, importTranscript }
}
