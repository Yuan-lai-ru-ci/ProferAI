import type { ConversationMeta } from '@profer/shared'

export interface ChatWorkspaceCascadePlan {
  workspaceId: string
  conversationIds: string[]
  unassigned: string[]
  revision: string
}

/** Chat has no reliable legacy workspace owner until explicitly bound; never infer from a default workspace. */
export function planChatWorkspaceCascade(input: {
  workspaceId: string
  conversations: readonly ConversationMeta[]
  isDeleted(id: string): boolean
  revision: string
}): ChatWorkspaceCascadePlan {
  const validWorkspace = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  if (!validWorkspace.test(input.workspaceId) || input.workspaceId.endsWith('.') || !input.revision) throw new Error('INVALID_DOMAIN_REQUEST')
  const conversationIds: string[] = [], unassigned: string[] = []
  for (const conversation of input.conversations) {
    if (input.isDeleted(conversation.id)) continue
    if (conversation.workspaceId === input.workspaceId) conversationIds.push(conversation.id)
    else if (!conversation.workspaceId) unassigned.push(conversation.id)
  }
  return { workspaceId: input.workspaceId, conversationIds: conversationIds.sort(), unassigned: unassigned.sort(), revision: input.revision }
}

export function assertChatWorkspaceCascadeUnchanged(input: {
  expected: ChatWorkspaceCascadePlan
  current: readonly ConversationMeta[]
  isDeleted(id: string): boolean
  revision: string
}): void {
  if (input.expected.revision !== input.revision) throw new Error('WORKSPACE_OWNERSHIP_CONFLICT')
  const next = planChatWorkspaceCascade({ workspaceId: input.expected.workspaceId, conversations: input.current, isDeleted: input.isDeleted, revision: input.revision })
  if (JSON.stringify(next.conversationIds) !== JSON.stringify(input.expected.conversationIds)
    || JSON.stringify(next.unassigned) !== JSON.stringify(input.expected.unassigned)) throw new Error('WORKSPACE_OWNERSHIP_CONFLICT')
}

/** Legacy conversations must be explicitly bound before workspace deletion; this is intentionally not automatic. */
export function bindLegacyChats(input: {
  workspaceId: string
  conversationIds: readonly string[]
  conversations: readonly ConversationMeta[]
  bind(id: string, workspaceId: string, expectedWorkspaceId: null): void
  revision: string
}): number {
  const plan = planChatWorkspaceCascade({ workspaceId: input.workspaceId, conversations: input.conversations, isDeleted: () => false, revision: input.revision })
  const chosen = new Set(input.conversationIds)
  if (!chosen.size || chosen.size !== input.conversationIds.length || [...chosen].some(id => !plan.unassigned.includes(id))) throw new Error('WORKSPACE_OWNERSHIP_CONFLICT')
  for (const id of chosen) input.bind(id, input.workspaceId, null)
  return chosen.size
}

/** Restartable against the same persisted workspace intent. No current-list expansion. */
export async function executeChatWorkspaceCascade(input: {
  workspaceId: string
  conversationIds: readonly string[] | undefined
  conversations: readonly ConversationMeta[]
  deletedWorkspace(id: string): string | undefined
  isActive(id: string): boolean
  deleteConversation(id: string): Promise<unknown> | unknown
}): Promise<void> {
  const owned = input.conversations.filter(item => item.workspaceId === input.workspaceId)
  const declared = new Set(input.conversationIds ?? [])
  if (owned.some(item => !declared.has(item.id))) throw new Error('WORKSPACE_CHAT_SCOPE_CONFLICT')
  for (const id of declared) {
    const meta = input.conversations.find(item => item.id === id)
    if (meta ? meta.workspaceId !== input.workspaceId : input.deletedWorkspace(id) !== input.workspaceId) throw new Error('WORKSPACE_CHAT_SCOPE_CONFLICT')
    if (input.isActive(id)) throw new Error('WORKSPACE_CHAT_ACTIVE')
  }
  for (const id of declared) await input.deleteConversation(id)
}
