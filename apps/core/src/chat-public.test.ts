import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { ChatRequestRecord } from '../../../packages/session-store/src/chat-request-store'
import { canonicalChatValue } from '../../../packages/session-store/src/chat-request-store'
import { projectChatAdmission, projectChatRequestStatus } from './chat-public'

function record(): ChatRequestRecord {
  return { version: 1, conversationId: '00000000-0000-0000-0000-000000000001', runId: 'historical',
    fingerprint: 'PRIVATE_FINGERPRINT', phase: 'prepared', acceptedAt: 1, updatedAt: 2, userMessageId: 'user',
    acceptedAttachmentHashes: ['PRIVATE_HASH'],
    admission: { beforeActivePath: ['PRIVATE_PARENT'], afterActivePath: ['user'], ownsUserNode: true,
      userMessage: { id: 'user', role: 'user', content: 'PRIVATE_BODY', parentId: null, createdAt: 1 },
      assistantMessageId: 'assistant', attachmentDigests: [{ localPath: 'PRIVATE_PATH', sha256: 'PRIVATE_DIGEST' }] },
  }
}

test('admission explicitly projects stable durable identity and omits missing dedicated identity across retirement', () => {
  const source = record()
  const expected = { version: 1, accepted: true, conversationId: source.conversationId, runId: source.runId, acceptedAt: 1, userMessageId: 'user' } as const
  expect(projectChatAdmission(source)).toEqual(expected)
  const legacy = structuredClone(source); delete legacy.userMessageId
  const { userMessageId: _id, ...withoutUser } = expected
  expect(projectChatAdmission(legacy)).toEqual(withoutUser)
  delete legacy.admission
  expect(projectChatAdmission(legacy)).toEqual(withoutUser)
  delete source.admission; source.phase = 'terminal'; source.terminal = { status: 'completed', finishedAt: 10 }
  expect(projectChatAdmission(source)).toEqual(expected)
  delete source.userMessageId
  expect(projectChatAdmission(source)).toEqual(withoutUser)
  expect(JSON.stringify(projectChatAdmission(legacy))).not.toContain('PRIVATE_')
})

test('public equality hash excludes all private changes and nonterminal phases; live/state changes differ', () => {
  const source = record(), initial = projectChatRequestStatus(source, false)
  expect(initial).toMatchObject({ found: true, state: 'pending', live: false })
  if (!initial.found) throw new Error('expected found')
  const { revision, ...snapshot } = initial
  expect(revision).toBe(createHash('sha256').update(canonicalChatValue(snapshot)).digest('hex'))
  for (const phase of ['prepared', 'branch_committed', 'running'] as const) {
    source.phase = phase; source.updatedAt = 999; source.fingerprint = 'PRIVATE_CHANGED'
    source.admission!.attachmentDigests[0]!.sha256 = 'PRIVATE_CHANGED'
    expect(projectChatRequestStatus(source, false)).toEqual(initial)
  }
  delete source.admission
  expect(projectChatRequestStatus(source, false)).toEqual(initial)
  expect(projectChatRequestStatus(source, true)).not.toEqual(initial)
  source.phase = 'terminal'; source.terminal = { status: 'completed', messageId: 'assistant', finishedAt: 9 }
  const terminal = projectChatRequestStatus(source, false)
  expect(terminal).not.toEqual(initial)
  expect(terminal).toMatchObject({ found: true, state: 'completed', messageId: 'assistant', finishedAt: 9 })
  // Terminal and drain can overlap; preserve the actual live flag.
  expect(projectChatRequestStatus(source, true)).toMatchObject({ state: 'completed', live: true })
})

for (const state of ['completed', 'stopped', 'failed', 'interrupted'] as const) test(`terminal ${state} projects only durable terminal facts`, () => {
  const source = record(); source.phase = 'terminal'; source.terminal = { status: state, finishedAt: 3 }
  const projected = projectChatRequestStatus(source, false)
  expect(projected).toMatchObject({ found: true, state, finishedAt: 3 })
  expect(projected).not.toHaveProperty('messageId')
  expect(projected).not.toHaveProperty('errorCode')
  expect(JSON.stringify(projected)).not.toMatch(/PRIVATE_|admission|fingerprint|updatedAt|phase|attachment/)
})

for (const code of ['chat_request_interrupted', 'chat_conversation_deleted', 'chat_request_storage_failed', 'insufficient_credits', '/PRIVATE_PATH secret', '']) test(`safe error projection ${code}`, () => {
  const source = record(); source.phase = 'terminal'; source.terminal = { status: 'failed', errorCode: code, finishedAt: 3 }
  const expected = ['chat_request_interrupted', 'chat_conversation_deleted', 'chat_request_storage_failed', 'insufficient_credits'].includes(code) ? code : 'chat_request_failed'
  expect(projectChatRequestStatus(source, false)).toMatchObject({ errorCode: expected })
})

test('stray terminal metadata does not turn a nonterminal phase into a public terminal', () => {
  const source = record(); source.terminal = { status: 'completed', messageId: 'assistant', finishedAt: 2 }
  expect(projectChatRequestStatus(source, false)).toMatchObject({ state: 'pending' })
  expect(projectChatRequestStatus(source, false)).not.toHaveProperty('messageId')
})

test('malformed optional identity values cannot escape as nested private JSON', () => {
  const source = record()
  source.userMessageId = { secret: 'PRIVATE_BODY' } as unknown as string
  expect(() => projectChatAdmission(source)).toThrow('chat_request_public_record_invalid')
  source.userMessageId = 'user'; source.phase = 'terminal'
  source.terminal = { status: 'failed', finishedAt: 3, messageId: { secret: 'PRIVATE_BODY' } as unknown as string }
  expect(() => projectChatRequestStatus(source, false)).toThrow('chat_request_public_record_invalid')
})
