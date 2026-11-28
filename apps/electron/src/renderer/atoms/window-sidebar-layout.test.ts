import { expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import { createWindowSidebarCollapsedAtom } from './window-sidebar-layout'
function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return { getItem: k => m.get(k) ?? null, setItem: (k,v) => { m.set(k,v) }, removeItem: k => { m.delete(k) }, clear: () => m.clear(), key: i => [...m.keys()][i] ?? null, get length() { return m.size } }
}
test('普通窗口保留偏好；拆窗首帧收起，单窗可展开，刷新及其他窗口互不影响', () => {
  const local = memoryStorage(), first = memoryStorage(), second = memoryStorage(), store = createStore()
  const primary = createWindowSidebarCollapsedAtom('', {local})
  const detached = (session: Storage) => createWindowSidebarCollapsedAtom('?layout=detached-session', {local,session})
  const a = detached(first), b = detached(second)
  expect(store.get(primary)).toBe(false)
  expect(store.get(a)).toBe(true); expect(store.get(b)).toBe(true)
  store.set(a,false); expect(store.get(detached(first))).toBe(false); expect(store.get(b)).toBe(true)
  expect(local.length).toBe(0)
  store.set(primary,true); expect(store.get(createWindowSidebarCollapsedAtom('', {local}))).toBe(true)
  expect(store.get(detached(first))).toBe(false); expect(store.get(detached(second))).toBe(true)
})
