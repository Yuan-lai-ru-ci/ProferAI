import { collectRetentionGraph } from './retention-collector'
import { createCoreRetentionInventory } from './core-retention-inventory'
import { createCoreStorageRetention, scheduleCoreStorageRetention } from './storage-retention-service'
import { FILE_WRITERS } from './file-retention-policy'
import type { RetentionPinStore, RetentionCoordinator } from '../../../packages/session-store/src/retention-coordinator'
import type { ChatDeletionReceipt } from './chat-deletion-service'
import type { ChatRequestRecord } from '../../../packages/session-store/src/chat-request-store'

export function createCoreProductionRetention(input: Parameters<typeof createCoreRetentionInventory>[0] & {
  coordinator: RetentionCoordinator
  pins: RetentionPinStore
  chatDeletions(): readonly ChatDeletionReceipt[]
  chatRequests(): readonly ChatRequestRecord[]
  retireChatRequestAdmission(id: string, runId: string): void
}) {
  const completed = (id: string) => input.chatDeletions().some(item => item.conversationId === id && item.status === 'completed')
    && !input.chatRequests().some(item => item.conversationId === id && item.phase !== 'terminal')
  const adapter = createCoreRetentionInventory({ ...input, isDeletedChat: completed })
  const ports = { ...adapter, coordinator: input.coordinator, pins: input.pins }
  const store = createCoreStorageRetention({ ...ports, configDir: input.configDir, authorizesReclaim(item) {
    const chatHistory = /^deleted-chat:([0-9a-f-]{36}):/i.exec(item.objectId)
    const attachment = /^([0-9a-f-]{36})\/[0-9a-f-]{36}(?:\.[a-z0-9]{1,12})?$/i.exec(item.objectId)
    const id = chatHistory?.[1] ?? attachment?.[1]
    // Hash-addressed blobs remain candidates for reachability accounting only. They lack explicit owner-level release evidence.
    return id !== undefined && completed(id)
  } })
  function retireDeletedChatDraftPins(): number {
    const lease = input.coordinator.enterExclusive()
    try {
      const graph = collectRetentionGraph(ports)
      if (!graph.complete) return 0
      const authorize = (pin: ReturnType<RetentionPinStore['snapshot']>['pins'][number]) => pin.owner.kind === 'chat' && completed(pin.owner.id)
      const pending = input.pins.snapshot().pins.filter(pin => pin.state === 'pending' && pin.writerId === FILE_WRITERS.chatAttachment && authorize(pin))
      for (const pin of pending) input.pins.retirePendingDraft(pin.pinId, FILE_WRITERS.chatAttachment, authorize, lease.token)
      // Only the upload pin is dropped. Persistent branch/WAL/native/fork refs remain in the graph.
      return pending.length
    } finally { lease.release() }
  }
  function retireDeletedChatAdmissions(): number {
    const graph = collectRetentionGraph(ports)
    if (!graph.complete) return 0
    const records = input.chatRequests().filter(record => record.phase === 'terminal' && record.admission && completed(record.conversationId))
    for (const record of records) {
      if (completed(record.conversationId)) input.retireChatRequestAdmission(record.conversationId, record.runId)
    }
    return records.length
  }
  const schedule = (onError: (error: unknown) => void, intervalMs?: number) => scheduleCoreStorageRetention(store, onError, intervalMs)
  return { ...store, schedule, deletion: { coordinator: input.coordinator, collect: () => collectRetentionGraph(ports) }, retireDeletedChatDraftPins, retireDeletedChatAdmissions }
}
