/** Renderer recovery journal. Only routing identity is stored, never prompt, attachment or credentials. */
const prefix = 'profer.chat.request.v1:'

export interface ChatRequestIdentity {
  targetId: string
  coreId: string
  conversationId: string
  runId: string
}

function conversationPrefix(identity: Omit<ChatRequestIdentity, 'runId'>): string {
  return prefix + [identity.targetId, identity.coreId, identity.conversationId].map(encodeURIComponent).join(':') + ':'
}

export function rememberChatRequest(storage: Storage, identity: ChatRequestIdentity): void {
  storage.setItem(conversationPrefix(identity) + encodeURIComponent(identity.runId), String(Date.now()))
}

export function forgetChatRequest(storage: Storage, identity: ChatRequestIdentity): void {
  storage.removeItem(conversationPrefix(identity) + encodeURIComponent(identity.runId))
}

export function pendingChatRequests(storage: Storage, owner: Omit<ChatRequestIdentity, 'runId'>): ChatRequestIdentity[] {
  const keyPrefix = conversationPrefix(owner)
  const requests: Array<{ runId: string; time: number }> = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (!key?.startsWith(keyPrefix)) continue
    try {
      const runId = decodeURIComponent(key.slice(keyPrefix.length))
      if (runId) requests.push({ runId, time: Number(storage.getItem(key)) || 0 })
    } catch { /* malformed local entry, never dispatch */ }
  }
  return requests.sort((a, b) => a.time - b.time).map(({ runId }) => ({ ...owner, runId }))
}
