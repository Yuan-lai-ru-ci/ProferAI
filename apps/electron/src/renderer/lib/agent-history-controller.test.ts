import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { CoreMessagePage, CoreMessagePayload, SDKMessage } from '@profer/shared'
import { coreTargetsAtom } from '../atoms/core-target-atoms'
import { agentMessageRefreshAtom, agentSDKMessagesCacheAtom, agentStreamingStatesAtom, agentPersistenceMapAtom, liveMessagesMapAtom, resolvedBlobMessagesAtom, agentSessionsAtom } from '../atoms/agent-atoms'
import { createAgentHistoryController } from './agent-history-controller'
import { pendingHistoryEntry, projectedHistoryMessages, type AgentHistoryCacheEntry } from './agent-history-state'
import { mergeMessagesByUuid } from './agent-message-merge'
import { applyResolvedBlobMessages } from './resolved-blob-messages'
const msg = (uuid: string, text = uuid): SDKMessage => ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null }) as SDKMessage
const userMsg = (uuid: string, text = uuid): SDKMessage => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null }) as SDKMessage
const revision = 'a'.repeat(64)
function page(start = 0, end = 300, patch: Partial<CoreMessagePage> = {}): CoreMessagePage {
  const value: CoreMessagePage = { messages: [msg('persisted')], messageIndexes: [end - 1], total: 300, startIndex: start, endIndex: end, hasMore: start > 0, revision, issues: [], ...patch }
  if (Object.hasOwn(patch, 'messageIndexes') && patch.messageIndexes === undefined) delete value.messageIndexes
  return value
}
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((a,b) => { resolve=a; reject=b }); return { promise, resolve, reject } }
function fixture() {
  const store = createStore()
  const target = (coreId = 'a', generation = 1) => ({ currentId: 'local', generation, targets: [{ id: 'local', coreId, name: 'Core', kind: 'local' as const, status: 'connected' as const, executionOwner: 'core' as const }] })
  store.set(coreTargetsAtom, target())
  store.set(agentSessionsAtom, [{ id: 's', title: 's', workspaceId: 'w', createdAt: 1, updatedAt: 1 }])
  const reads: Array<{ options: { turns?: number; tail?: number; before?: number }; response: ReturnType<typeof deferred<unknown>> }> = []
  const bodies: Array<{ id: string; revision: string; response: ReturnType<typeof deferred<CoreMessagePayload>> }> = []
  let legacyCalls = 0
  function create(alignRefreshToUserTurn = false) {
    const controller = createAgentHistoryController({ store, sessionId: 's', workspaceId: 'w', alignRefreshToUserTurn,
      readPage: (_id, options) => { const response = deferred<unknown>(); reads.push({ options, response }); return response.promise },
      resolvePayload: (_id, input) => { const response = deferred<CoreMessagePayload>(); bodies.push({ id: input.messageUuid, revision: input.expectedRevision, response }); return response.promise },
      readLegacyPayload: async message => { legacyCalls++; return message },
    }); controller.connect(); return controller
  }
  const controller = create()
  return { store, controller, create, reads, bodies, target, legacyCalls: () => legacyCalls }
}

describe('actual Jotai/controller admission and raw windows', () => {
  test('窗口刷新时终态回放先于首屏历史返回，拒绝旧快照后主动重读完整历史', async () => {
    const f = fixture(), c = f.controller
    try {
      const initial = c.refresh()
      f.store.set(agentStreamingStatesAtom, new Map([['s', { running: false, startedAt: 52, content: '', toolActivities: [] }]]))
      f.reads[0]!.response.resolve(page())
      await initial
      expect(c.getSnapshot().loaded).toBeFalse()
      expect(f.store.get(agentMessageRefreshAtom).get('s')).toBe(1)
      const retry = c.refresh()
      f.reads[1]!.response.resolve(page(0, 4, { total: 4, messages: [userMsg('u1'), msg('a1'), userMsg('u2'), msg('a2')], messageIndexes: [0,1,2,3] }))
      await retry
      expect(c.getSnapshot().messages).toHaveLength(4)
      expect(f.store.get(agentMessageRefreshAtom).get('s')).toBe(1)
    } finally { c.dispose() }
  })
  test('synchronous target/coreId/generation ABA, workspace change, dispose and clear/reopen reject late callbacks', async () => {
    const f = fixture(); let c = f.controller
    try {
      const stale = c.refresh()
      f.store.set(coreTargetsAtom, f.target('b', 2)); f.store.set(coreTargetsAtom, f.target())
      f.reads[0]!.response.resolve(page()); await stale
      expect(c.getSnapshot().loaded).toBe(false)
      expect(f.store.get(agentSDKMessagesCacheAtom).get('s')?.kind === 'core' && (f.store.get(agentSDKMessagesCacheAtom).get('s') as Extract<AgentHistoryCacheEntry,{kind:'core'}>).window).toBeNull()
      const old = c.refresh()
      const oldSlot = f.store.get(agentSDKMessagesCacheAtom).get('s')!.slot
      f.store.set(agentSDKMessagesCacheAtom, new Map()); c.dispose(); c = f.create()
      const fresh = c.refresh(); expect(f.store.get(agentSDKMessagesCacheAtom).get('s')!.slot).not.toBe(oldSlot)
      f.reads[1]!.response.reject(new Error('late failure')); await old
      expect(c.getSnapshot().error).toBeUndefined()
      f.reads[2]!.response.resolve(page()); await fresh
      expect(c.getSnapshot().loaded).toBe(true)
      const workspaceStale = c.refresh()
      f.store.set(agentSessionsAtom, [{ id: 's', workspaceId: 'other', title: 's', createdAt: 1, updatedAt: 1 }])
      f.reads[3]!.response.resolve(page(0,300,{ revision: 'b'.repeat(64) })); await workspaceStale
      expect(c.getSnapshot().loaded).toBe(false)
    } finally { c.dispose() }
  })
  test('turn-based refresh/cache excludes optimistic and live; pending/failed ACK preserves live, saved cleans', async () => {
    const f = fixture(); const c = f.controller
    try {
      f.store.set(agentPersistenceMapAtom, new Map([['s', { status: 'pending', startedAt: 5, runId: 'r' }]]))
      f.store.set(agentStreamingStatesAtom, new Map([['s',{ content: '', toolActivities: [], running: false, startedAt: 5 }]]))
      f.store.set(liveMessagesMapAtom, new Map([['s',[msg('live')]]]))
      const first = c.refresh(); expect(f.reads[0]!.options).toEqual({ turns: 2 })
      f.reads[0]!.response.resolve(page()); await first
      c.appendOptimistic(msg('optimistic'))
      const cached = f.store.get(agentSDKMessagesCacheAtom).get('s')!
      expect(cached.kind === 'core' && cached.window?.startIndex).toBe(0)
      expect(cached.kind === 'core' && cached.window?.messages.map(row => (row as {uuid:string}).uuid)).toEqual(['persisted'])
      expect(c.getSnapshot().messages).toHaveLength(2)
      expect(f.store.get(liveMessagesMapAtom).get('s')).toHaveLength(1)
      const refresh = c.refresh(); expect(f.reads[1]!.options).toEqual({ turns: 2 })
      f.reads[1]!.response.resolve(page()); await refresh
      expect(c.getSnapshot().messages).toHaveLength(2)
      f.store.set(agentPersistenceMapAtom, new Map([['s', { status: 'saved', startedAt: 5, runId: 'r' }]]))
      const saved = c.refresh(); f.reads[2]!.response.resolve(page()); await saved
      expect(f.store.get(liveMessagesMapAtom).has('s')).toBe(false)
      expect(c.getSnapshot().entry?.optimistic.has('optimistic')).toBe(true)
    } finally { c.dispose() }
  })
  test('切走再切回时立即显示最近两轮，长工具轮刷新后仍从用户发言开始', async () => {
    const f = fixture(), c = f.controller
    const toolResults = Array.from({ length: 104 }, (_, i) => ({ ...userMsg(`tool-${i}`),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${i}`, content: 'ok' }] },
    }) as SDKMessage)
    const recent = [userMsg('second'), msg('second-answer'), userMsg('long-question'),
      ...toolResults.flatMap((result, i) => [msg(`call-${i}`), result]), msg('last-answer')]
    const total = recent.length + 2
    const lastPage = page(2, total, { total, messages: recent, messageIndexes: recent.map((_, i) => i + 2) })
    const first = c.refresh(); f.reads[0]!.response.resolve(lastPage); await first
    const earlier = c.loadEarlier()
    f.reads[1]!.response.resolve(page(0, 2, { total, messages: [userMsg('first'), msg('first-answer')], messageIndexes: [0, 1] }))
    await earlier
    expect(c.getSnapshot().messages).toHaveLength(total)
    c.dispose()
    const reopened = f.create(true)
    try {
      expect(reopened.getSnapshot().messages).toEqual(recent)
      const refresh = reopened.refresh()
      expect(f.reads[2]!.options).toEqual({ turns: 2 })
      f.reads[2]!.response.resolve(lastPage); await refresh
      expect(reopened.getSnapshot().messages).toEqual(recent)
      const more = reopened.loadEarlier()
      expect(f.reads[3]!.options).toEqual({ turns: 2, before: 2 })
      f.reads[3]!.response.resolve(page(0, 2, { total, messages: [userMsg('first'), msg('first-answer')], messageIndexes: [0, 1] }))
      await more
      expect(reopened.getSnapshot().messages).toHaveLength(total)
    } finally { reopened.dispose() }
  })
  test('refresh tail begins with assistant: fetch and prepend its preceding user turn', async () => {
    const f = fixture(), c = f.create(true)
    try {
      const initial = c.refresh()
      expect(f.reads[0]!.options).toEqual({ turns: 2 })
      f.reads[0]!.response.resolve(page(100, 300, {
        messages: [userMsg('old-question'), msg('old-answer'), userMsg('question'), msg('answer-part')],
        messageIndexes: [100, 149, 200, 249],
      }))
      await initial
      const refresh = c.refresh()
      expect(f.reads[1]!.options).toEqual({ turns: 2 })
      f.reads[1]!.response.resolve(page(150, 300, { messages: [msg('latest')], messageIndexes: [299] }))
      await Promise.resolve()
      expect(f.reads[2]!.options).toEqual({ turns: 1, before: 150 })
      f.reads[2]!.response.resolve(page(100, 150, {
        messages: [userMsg('question', '为什么没有显示用户输入？'), msg('answer-part')],
        messageIndexes: [100, 149],
      }))
      await refresh
      const entry = c.getSnapshot().entry
      expect(entry?.kind).toBe('core')
      if (entry?.kind === 'core') {
        expect(entry.window?.startIndex).toBe(100)
        expect(entry.window?.messages.map(message => (message as { uuid?: string }).uuid)).toEqual(['question', 'answer-part', 'latest'])
      }
    } finally { c.dispose() }
  })
  test('earlier/refresh sequence, issue-only progress, old Core missing map and changed revision', async () => {
    const f=fixture(), c=f.controller
    try {
      let done=c.refresh(); f.reads[0]!.response.resolve(page(250)); await done
      const earlier=c.loadEarlier(); expect(f.reads[1]!.options.before).toBe(250)
      const refresh=c.refresh(); f.reads[2]!.response.resolve(page(150,300,{messageIndexes:undefined})); await refresh
      f.reads[1]!.response.resolve(page(200,250,{ messages:[], messageIndexes:[], issues:[{index:210,path:'',code:'INVALID_JSON'}]})); await earlier
      const refreshedEntry = c.getSnapshot().entry
      expect(refreshedEntry?.kind === 'core' && refreshedEntry.window?.startIndex).toBe(150)
      done=c.loadEarlier(); f.reads[3]!.response.resolve(page(100,150,{ messages:[], messageIndexes:undefined, issues:[{index:110,path:'',code:'INVALID_JSON'}]})); await done
      const entry=c.getSnapshot().entry
      expect(entry?.kind==='core' && entry.window?.startIndex).toBe(100)
      expect(entry?.kind==='core' && Object.hasOwn(entry.window!,'messageIndexes')).toBe(false)
      done=c.loadEarlier(); f.reads[4]!.response.resolve(page(50,100,{revision:'b'.repeat(64)})); await done
      expect(c.getSnapshot().error).toContain('INCOMPATIBLE')
      expect(c.getSnapshot().loadingEarlier).toBe(false)
    } finally { c.dispose() }
  })
  test('LRU eviction of pending slot cannot resurrect on success and never evicts newer entries', async () => {
    const f=fixture(), c=f.controller
    try {
      const old=c.refresh()
      for(let i=0;i<21;i++) f.store.set(agentSDKMessagesCacheAtom, prev=>new Map(prev).set(`x${i}`,pendingHistoryEntry({targetId:'local',coreId:'a',generation:1,sessionId:`x${i}`,workspaceId:'w',owner:'core'})))
      expect(f.store.get(agentSDKMessagesCacheAtom).size).toBe(20)
      f.reads[0]!.response.resolve(page()); await old
      expect(f.store.get(agentSDKMessagesCacheAtom).has('s')).toBe(false)
      expect(f.store.get(agentSDKMessagesCacheAtom).size).toBe(20)
    } finally { c.dispose() }
  })
  test('Core fulltext is revision/UUID scoped, hydrated persisted only before live; late body ignored after new revision', async () => {
    const f=fixture(), c=f.controller
    try {
      const first=c.refresh(); f.reads[0]!.response.resolve(page()); await first
      f.store.set(resolvedBlobMessagesAtom,new Map([['s',new Map([['persisted',msg('persisted','old desktop')]])]]))
      let body=c.hydrate(msg('persisted')); expect(f.bodies[0]).toMatchObject({id:'persisted',revision})
      f.bodies[0]!.response.resolve({message:msg('persisted','Core body'),revision,issues:[]}); await body
      const live=msg('persisted','new live')
      const merged=mergeMessagesByUuid(projectedHistoryMessages(c.getSnapshot().entry),[live])
      expect(applyResolvedBlobMessages(merged,f.store.get(resolvedBlobMessagesAtom).get('s')!,'core')[0]).toBe(live)
      body=c.hydrate(msg('persisted')); const next=c.refresh()
      f.reads[1]!.response.resolve(page(0,300,{revision:'b'.repeat(64)})); await next
      f.bodies[1]!.response.resolve({message:msg('persisted','stale'),revision,issues:[]}); await body
      const hydratedEntry = c.getSnapshot().entry
      expect(hydratedEntry?.kind === 'core' && hydratedEntry.hydration.size).toBe(0)
      expect(f.legacyCalls()).toBe(0)
    } finally { c.dispose() }
  })
  test('传输层重连（generation 推进、同一 Core 权威）保留已显示窗口，不回到空视图', async () => {
    const f = fixture(), c = f.controller
    try {
      const first = c.refresh(); f.reads[0]!.response.resolve(page(240, 300)); await first
      expect(c.getSnapshot().loaded).toBe(true)
      expect(c.getSnapshot().messages).toEqual([msg('persisted')])
      const disconnected = { ...f.target('a', 1), targets: [{ ...f.target().targets[0]!, status: 'disconnected' as const }] }
      f.store.set(coreTargetsAtom, disconnected)
      f.store.set(coreTargetsAtom, f.target('a', 2))
      expect(c.getSnapshot().loaded).toBe(true)
      expect(c.getSnapshot().messages).toEqual([msg('persisted')])
      const cached = f.store.get(agentSDKMessagesCacheAtom).get('s')
      expect(cached?.kind === 'core' ? cached.window?.revision : undefined).toBe(revision)
    } finally { c.dispose() }
  })
  test('回退提交后保留当前窗口继续显示，只作废旧 revision 的在途读取', async () => {
    const f = fixture(), c = f.controller
    try {
      const first = c.refresh(); f.reads[0]!.response.resolve(page(240, 300)); await first
      const stale = c.loadEarlier(); expect(f.reads[1]!.options).toEqual({ turns: 2, before: 240 })
      c.discardStaleReadsAfterRewind()
      // 旧版本的在途读取即使成功返回也不能把截断前的窗口拼回来。
      f.reads[1]!.response.resolve(page(120, 240)); await stale
      const entry = c.getSnapshot().entry
      expect(entry?.kind === 'core' && entry.window?.startIndex).toBe(240)
      expect(c.getSnapshot().loaded).toBe(true)
      expect(c.getSnapshot().messages).toEqual([msg('persisted')])
      const refreshed = c.refresh()
      f.reads[2]!.response.resolve(page(200, 250, { revision: 'c'.repeat(64), total: 250, messages: [], messageIndexes: [] })); await refreshed
      const latest = c.getSnapshot().entry
      expect(latest?.kind === 'core' ? latest.window?.revision : undefined).toBe('c'.repeat(64))
    } finally { c.dispose() }
  })
})
