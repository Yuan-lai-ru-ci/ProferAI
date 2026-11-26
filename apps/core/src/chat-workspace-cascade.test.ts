import { expect, test } from 'bun:test'
import { assertChatWorkspaceCascadeUnchanged, bindLegacyChats, executeChatWorkspaceCascade, planChatWorkspaceCascade } from './chat-workspace-cascade'
import type { ConversationMeta } from '@profer/shared'
const c = (id: string, workspaceId?: string): ConversationMeta => ({ id, workspaceId, title: id, createdAt: 1, updatedAt: 1 })
test('workspace cascade requires explicit legacy binding and stable ownership snapshot', async () => {
  const conversations = [c('a', 'ws'), c('legacy'), c('b', 'other')]
  const plan = planChatWorkspaceCascade({ workspaceId: 'ws', conversations, isDeleted: () => false, revision: 'r1' })
  expect(plan).toMatchObject({ conversationIds: ['a'], unassigned: ['legacy'] })
  const bound: Array<[string, string, null]> = []
  expect(bindLegacyChats({ workspaceId: 'ws', conversationIds: ['legacy'], conversations, bind: (...args) => bound.push(args), revision: 'r1' })).toBe(1)
  expect(bound).toEqual([['legacy', 'ws', null]])
  expect(() => assertChatWorkspaceCascadeUnchanged({ expected: plan, current: [...conversations, c('new', 'ws')], isDeleted: () => false, revision: 'r1' })).toThrow('WORKSPACE_OWNERSHIP_CONFLICT')
  const deleted: string[] = []
  const execute = (live: ConversationMeta[]) => executeChatWorkspaceCascade({ workspaceId: 'ws', conversationIds: plan.conversationIds,
    conversations: live, isActive: () => false, deletedWorkspace: id => deleted.includes(id) ? 'ws' : undefined, deleteConversation: id => { if (!deleted.includes(id)) deleted.push(id) } })
  await expect(execute([...conversations, c('new', 'ws')])).rejects.toThrow('WORKSPACE_CHAT_SCOPE_CONFLICT')
  expect(deleted).toEqual([])
  await execute(conversations)
  await execute(conversations.filter(conversation => conversation.id !== 'a'))
  expect(deleted).toEqual(['a'])
})
