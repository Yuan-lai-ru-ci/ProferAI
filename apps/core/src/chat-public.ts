import { createHash } from 'node:crypto'
import type { CoreChatAdmissionV1, CoreChatRequestStatusV1 } from '@profer/shared'
import { canonicalChatValue, type ChatRequestRecord } from '../../../packages/session-store/src/chat-request-store'

const SAFE_ERROR_CODES = new Set([
  'chat_request_interrupted', 'chat_conversation_deleted', 'chat_request_storage_failed', 'insufficient_credits',
])

/** Enumerate durable public identity only; never spread the internal admission/WAL. */
export function projectChatAdmission(record: ChatRequestRecord): CoreChatAdmissionV1 {
  // Only the dedicated identity survives retirement, including legacy records lacking it.
  const userMessageId = record.userMessageId
  if (typeof record.conversationId !== 'string' || typeof record.runId !== 'string' || !Number.isFinite(record.acceptedAt)
    || userMessageId !== undefined && (typeof userMessageId !== 'string' || !userMessageId)) throw new Error('chat_request_public_record_invalid')
  return {
    version: 1, accepted: true, conversationId: record.conversationId, runId: record.runId,
    acceptedAt: record.acceptedAt,
    ...(userMessageId !== undefined ? { userMessageId } : {}),
  }
}

/** Equality of public snapshots only; phase, private bytes and wall-clock updates are not ordering. */
export function projectChatRequestStatus(record: ChatRequestRecord, live: boolean, userMessageSaved?: boolean): CoreChatRequestStatusV1 {
  const admission = projectChatAdmission(record)
  const terminal = record.phase === 'terminal' ? record.terminal : undefined
  if (terminal && (terminal.messageId !== undefined && (typeof terminal.messageId !== 'string' || !terminal.messageId)
    || !Number.isFinite(terminal.finishedAt))) throw new Error('chat_request_public_record_invalid')
  const snapshot = {
    version: 1 as const, found: true as const,
    conversationId: admission.conversationId, runId: admission.runId, acceptedAt: admission.acceptedAt,
    ...(admission.userMessageId !== undefined ? { userMessageId: admission.userMessageId } : {}),
    ...(userMessageSaved !== undefined ? { userMessageSaved } : {}),
    state: terminal?.status ?? 'pending' as const,
    live,
    ...(terminal?.messageId !== undefined ? { messageId: terminal.messageId } : {}),
    ...(terminal?.errorCode !== undefined ? { errorCode: SAFE_ERROR_CODES.has(terminal.errorCode) ? terminal.errorCode : 'chat_request_failed' } : {}),
    ...(terminal !== undefined ? { finishedAt: terminal.finishedAt } : {}),
  }
  return { ...snapshot, revision: createHash('sha256').update(canonicalChatValue(snapshot)).digest('hex') }
}
