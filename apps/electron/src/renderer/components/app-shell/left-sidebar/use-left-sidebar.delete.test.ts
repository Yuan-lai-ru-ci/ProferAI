import { expect, mock, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import type { ConversationMeta } from '@profer/shared'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { sidebarViewModeAtom } from '@/atoms/sidebar-atoms'
import { activeTabIdAtom, tabMruAtom, tabsAtom, type TabItem } from '@/atoms/tab-atoms'
import { closeDeletedSessionTabs, deleteChatConversation, type DeleteConfirmation } from './chat-delete'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function row(id: string): ConversationMeta { return { id, title: id, createdAt: 1, updatedAt: 1 } }
function tab(id: string): TabItem { return { id, sessionId: id, type: 'chat', title: id } }

function start(view: 'active' | 'archived' = 'active') {
  const store = createStore()
  const confirmation = { id: 'remove' }
  const dialog = { current: confirmation as DeleteConfirmation | null }
  store.set(sidebarViewModeAtom, view)
  store.set(conversationsAtom, [row('remove'), row('keep')])
  store.set(tabsAtom, [tab('remove'), tab('keep')])
  store.set(activeTabIdAtom, 'remove')
  store.set(tabMruAtom, ['remove', 'keep'])
  const deletion = deferred<void>()
  const refresh = deferred<ConversationMeta[]>()
  const list = mock((_includeArchived?: boolean) => refresh.promise)
  const syncActive = mock((_tab: TabItem | null) => {})
  const cleanup = mock(() => closeDeletedSessionTabs(store, [confirmation.id], syncActive))
  const onError = mock((_message: string, _error: unknown) => {})
  const done = deleteChatConversation({
    store, confirmation, api: { deleteConversation: id => {
      expect(id).toBe(confirmation.id)
      return deletion.promise
    }, listConversations: list },
    onDeleted: cleanup, onError, setConfirmation: update => { dialog.current = update(dialog.current) },
  })
  return { store, dialog, deletion, refresh, list, syncActive, cleanup, onError, done }
}

test('delete rejection preserves list, tabs and caches and reports the delete error', async () => {
  const f = start()
  const error = new Error('delete rejected')
  f.deletion.reject(error)
  await f.done
  expect(f.store.get(conversationsAtom)).toEqual([row('remove'), row('keep')])
  expect(f.store.get(tabsAtom)).toEqual([tab('remove'), tab('keep')])
  expect(f.store.get(activeTabIdAtom)).toBe('remove')
  expect(f.cleanup).not.toHaveBeenCalled()
  expect(f.list).not.toHaveBeenCalled()
  expect(f.onError).toHaveBeenCalledWith('删除对话失败', error)
  expect(f.dialog.current).toBeNull()
})

test('success removes only the deleted row and tab before refresh and preserves a new selection', async () => {
  const f = start()
  f.store.set(tabsAtom, prev => [...prev, tab('new')])
  f.store.set(activeTabIdAtom, 'new')
  f.store.set(tabMruAtom, ['new', 'remove', 'keep'])
  expect(f.store.get(conversationsAtom)).toEqual([row('remove'), row('keep')])
  expect(f.cleanup).not.toHaveBeenCalled()
  f.deletion.resolve()
  await f.deletion.promise
  expect(f.store.get(conversationsAtom)).toEqual([row('keep')])
  expect(f.store.get(tabsAtom)).toEqual([tab('keep'), tab('new')])
  expect(f.store.get(activeTabIdAtom)).toBe('new')
  expect(f.store.get(tabMruAtom)).toEqual(['new', 'keep'])
  expect(f.syncActive).not.toHaveBeenCalled()
  expect(f.list).toHaveBeenCalledWith(false)
  f.refresh.resolve([row('refreshed')])
  await f.done
  expect(f.store.get(conversationsAtom)).toEqual([row('refreshed')])
  expect(f.dialog.current).toBeNull()
})

test('archived refresh rejection reports partial success and keeps the local deletion', async () => {
  const f = start('archived')
  f.deletion.resolve()
  await f.deletion.promise
  expect(f.list).toHaveBeenCalledWith(true)
  const error = new Error('refresh rejected')
  f.refresh.reject(error)
  await f.done
  expect(f.store.get(conversationsAtom)).toEqual([row('keep')])
  expect(f.syncActive).toHaveBeenCalledWith(tab('keep'))
  expect(f.onError).toHaveBeenCalledWith('删除成功，但刷新对话列表失败', error)
})

for (const phase of ['delete', 'refresh'] as const) {
  for (const change of ['target', 'generation', 'view'] as const) {
    for (const settlement of ['resolve', 'reject'] as const) {
      test(`${change} changes during ${phase}: ignore stale ${settlement} and preserve newer confirmation`, async () => {
        const f = start()
        if (phase === 'refresh') {
          f.deletion.resolve()
          await f.deletion.promise
          expect(f.list).toHaveBeenCalledTimes(1)
        }
        if (change === 'target') f.store.set(coreTargetsAtom, prev => ({ ...prev, currentId: 'another' }))
        if (change === 'generation') f.store.set(coreTargetsAtom, prev => ({ ...prev, generation: prev.generation + 1 }))
        if (change === 'view') f.store.set(sidebarViewModeAtom, 'archived')
        const newRows = [row('remove'), row('new context')]
        f.store.set(conversationsAtom, newRows)
        f.store.set(tabsAtom, [tab('remove')])
        const reopened = { id: 'remove' }
        f.dialog.current = reopened
        if (settlement === 'reject') (phase === 'delete' ? f.deletion : f.refresh).reject(new Error('stale'))
        else if (phase === 'delete') f.deletion.resolve()
        else f.refresh.resolve([row('old context')])
        await f.done
        expect(f.store.get(conversationsAtom)).toBe(newRows)
        expect(f.store.get(tabsAtom)).toEqual([tab('remove')])
        expect(f.cleanup).toHaveBeenCalledTimes(phase === 'delete' ? 0 : 1)
        expect(f.list).toHaveBeenCalledTimes(phase === 'delete' ? 0 : 1)
        expect(f.onError).not.toHaveBeenCalled()
        expect(f.dialog.current).toBe(reopened)
      })
    }
  }
}

test('reopening the same raw ID on the same target and view creates a distinct confirmation', async () => {
  const f = start()
  const reopened = { id: 'remove' }
  f.dialog.current = reopened
  f.deletion.resolve()
  await f.deletion.promise
  f.refresh.resolve([])
  await f.done
  expect(f.dialog.current).toBe(reopened)
})
