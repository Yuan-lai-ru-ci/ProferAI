import { randomUUID } from 'node:crypto'
import type { ChatHostRun } from './chat-host-tools'

interface Binding { connectionId: string; conversationId: string; runId: string; expiresAt: number }

/** Single-use in-memory grants issued on the authenticated owner desktop socket. No persistence/recovery. */
export class CoreChatHostBindings {
  private readonly tickets = new Map<string, Binding>()
  private readonly active = new Map<string, { run: ChatHostRun; abort(): void }>()
  constructor(private readonly now = Date.now) {}
  issue(connectionId: string, conversationId: string, runId: string): string {
    if (!connectionId || !/^[a-f0-9-]{36}$/i.test(conversationId) || !runId || runId.length > 200) throw new Error('Chat 宿主身份无效')
    for (const [key, item] of this.tickets) if (item.expiresAt <= this.now()) this.tickets.delete(key)
    if (this.tickets.size >= 256) throw new Error('Chat 宿主绑定额度已满')
    const ticket = randomUUID()
    this.tickets.set(ticket, { connectionId, conversationId, runId, expiresAt: this.now() + 30_000 })
    return ticket
  }
  enter(ticket: string, conversationId: string, runId: string, signal: AbortSignal): ChatHostRun {
    const grant = this.tickets.get(ticket)
    if (!grant || grant.conversationId !== conversationId || grant.runId !== runId || grant.expiresAt <= this.now() || this.active.has(conversationId)) throw new Error('Chat 宿主绑定无效、已使用或过期')
    signal.throwIfAborted()
    this.tickets.delete(ticket)
    const controller = new AbortController()
    const onAbort = () => this.leave(run)
    const run = { conversationId, runId, connectionId: grant.connectionId, signal: controller.signal }
    this.active.set(conversationId, { run, abort() { signal.removeEventListener('abort', onAbort); controller.abort() } })
    signal.addEventListener('abort', onAbort, { once: true })
    return run
  }
  current(conversationId: string, runId: string): ChatHostRun | undefined {
    const run = this.active.get(conversationId)?.run
    return run?.runId === runId && !run.signal.aborted ? run : undefined
  }
  leave(run: ChatHostRun): void {
    const entry = this.active.get(run.conversationId)
    if (entry?.run === run) { this.active.delete(run.conversationId); entry.abort() }
  }
  disconnect(connectionId: string): void {
    for (const [key, grant] of this.tickets) if (grant.connectionId === connectionId) this.tickets.delete(key)
    for (const { run } of this.active.values()) if (run.connectionId === connectionId) this.leave(run)
  }
}
