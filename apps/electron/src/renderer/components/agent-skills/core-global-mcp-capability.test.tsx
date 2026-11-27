import { afterEach, expect, test } from 'bun:test'
import * as React from 'react'
import { createStore } from 'jotai'
import { coreTargetsAtom, coreResourceAccess } from '../../atoms/core-target-atoms'
import type { CoreTargetsSnapshot } from '../../../types/settings'
import type { GlobalMcpDefinition, WorkspaceGlobalMcpSummary } from '@profer/shared'
import { GlobalMcpPanel, TargetGlobalMcpPanel } from './GlobalMcpPanel'
import { useWorkspaceGlobalMcp } from './WorkspaceGlobalMcpList'
import { McpServerForm } from '../settings/McpServerForm'
import { Button } from '@profer/ui/primitives/button'

// Runs the actual hooks, Jotai store and returned handlers; only React's DOM scheduler is controlled.
function hookHarness<T>(renderHook: () => T, store: ReturnType<typeof createStore>) {
  const internals = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: { ReactCurrentDispatcher: { current: unknown } } }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
  const slots: unknown[] = []
  const effects: Array<{ deps: readonly unknown[]; cleanup?: () => void }> = []
  let cursor = 0
  let pending: Array<() => void> = []
  const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  function useReducer(reducer: (state: unknown, action: unknown) => unknown, initial: unknown, init?: (value: unknown) => unknown) {
    const index = cursor++
    if (!(index in slots)) slots[index] = init ? init(initial) : initial
    return [slots[index], (action: unknown) => { slots[index] = reducer(slots[index], action) }]
  }
  const dispatcher = {
    useContext: () => store,
    useReducer,
    useState: (initial: unknown) => useReducer((value, action) => typeof action === 'function' ? action(value) : action, initial, value => typeof value === 'function' ? value() : value),
    useRef: (initial: unknown) => { const index = cursor++; return slots[index] ??= { current: initial } },
    useCallback: (callback: unknown) => { cursor++; return callback },
    useDebugValue: () => {},
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      const index = cursor++
      const prior = effects[index]
      if (!prior || !same(prior.deps, deps)) pending.push(() => {
        prior?.cleanup?.()
        const cleanup = effect()
        effects[index] = { deps, ...(cleanup ? { cleanup } : {}) }
      })
    },
  }
  return {
    render() {
      cursor = 0
      pending = []
      const previous = internals.ReactCurrentDispatcher.current
      internals.ReactCurrentDispatcher.current = dispatcher
      let result: T
      try { result = renderHook() } finally { internals.ReactCurrentDispatcher.current = previous }
      pending.forEach(effect => effect())
      return result
    },
    unmount() { effects.forEach(effect => effect?.cleanup?.()) },
  }
}

function target(id = 'remote-a', capabilities = ['resources.manage', 'resources.operations.v1', ...['listGlobalMcpServers', 'listWorkspaceGlobalMcpServers', 'saveGlobalMcpServer', 'deleteGlobalMcpServer'].map(op => `resource:${op}`)], status: 'connected' | 'disconnected' = 'connected'): CoreTargetsSnapshot {
  return { currentId: id, generation: 3, targets: [{ id, name: id, kind: id === 'local' ? 'local' : 'remote', status, capabilities }] }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const row: GlobalMcpDefinition = { name: 'private-a', entry: { type: 'http', url: 'https://fixture.invalid', enabled: true, headers: { Authorization: 'fake-secret-a' } }, workspaceIds: ['workspace-a-id'] }
const props = { workspaces: [], search: '', open: true, setOpen: (_next: boolean) => {} }
function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Record<string, unknown>>(node)) return []
  return [node, ...elements(node.props.children as React.ReactNode)]
}
const tick = async () => { await Promise.resolve(); await Promise.resolve() }
const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => { if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else Reflect.deleteProperty(globalThis, 'window') })
function api(value: object) { Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: value } }) }

test('renderer明确区分legacy/owner-only/断连/不支持/可用；本机paired不落桌面', () => {
  expect(coreResourceAccess({ currentId: 'local', generation: 0, targets: [] }, 'listGlobalMcpServers')).toBe('legacy')
  expect(coreResourceAccess(target('local', ['sessions.read']), 'listGlobalMcpServers')).toBe('owner-only')
  expect(coreResourceAccess(target('local', ['sessions.read'], 'disconnected'), 'listGlobalMcpServers')).toBe('disconnected')
  expect(coreResourceAccess(target('remote', ['resources.manage']), 'listGlobalMcpServers')).toBe('unsupported')
  expect(coreResourceAccess(target(), 'listGlobalMcpServers')).toBe('available')
})

test('所属Core全局MCP真实组件读取/编辑并用原McpServerForm保存和工作区ID', async () => {
  const store = createStore(); store.set(coreTargetsAtom, target())
  const calls: unknown[] = []
  api({ listGlobalMcpServers: async () => { calls.push('list'); return [row] }, saveGlobalMcpServer: async (...args: unknown[]) => { calls.push(args) } })
  const view = hookHarness(() => TargetGlobalMcpPanel(props), store)
  view.render(); await tick()
  const loaded = view.render()
  expect(calls).toEqual(['list'])
  const edit = elements(loaded).find(node => node.type === Button && node.props.children === '编辑')!
  expect(edit.props.disabled).toBe(false)
  ;(edit.props.onClick as () => void)()
  const form = elements(view.render()).find(node => node.type === McpServerForm)!
  expect(form.props.server).toEqual(row)
  await (form.props.onGlobalSave as (name: string, entry: GlobalMcpDefinition['entry']) => Promise<void>)(row.name, row.entry)
  expect(calls).toEqual(['list', [row, 'update']])
  view.unmount()
})

test.each([
  [target('local', ['sessions.read']), 'owner'],
  [target('local', ['sessions.read'], 'disconnected'), '未连接'],
  [target('remote', ['resources.manage', 'resources.operations.v1']), '未提供'],
])('Core资源不可用时不读取桌面，不显示旧私密表单 %s', async (snapshot, message) => {
  const store = createStore(); store.set(coreTargetsAtom, snapshot)
  let calls = 0
  api({ listGlobalMcpServers: async () => { calls++; return [row] } })
  const view = hookHarness(() => TargetGlobalMcpPanel(props), store)
  const result = view.render(); await tick()
  expect(calls).toBe(0)
  expect(result.props.role).toBe('status')
  expect(String(result.props.children)).toContain(message)
  expect(elements(result).some(node => node.type === McpServerForm)).toBe(false)
  view.unmount()
})

test('逐操作能力可以只读，保存/删除不能借list权限', async () => {
  const store = createStore(); store.set(coreTargetsAtom, target('remote', ['resources.manage', 'resources.operations.v1', 'resource:listGlobalMcpServers']))
  let writes = 0
  api({ listGlobalMcpServers: async () => [row], saveGlobalMcpServer: async () => { writes++ }, deleteGlobalMcpServer: async () => { writes++ } })
  const view = hookHarness(() => TargetGlobalMcpPanel(props), store)
  view.render(); await tick()
  const tree = view.render()
  const buttons = elements(tree).filter(node => node.type === Button)
  expect(buttons.map(node => node.props.disabled)).toEqual([true, true])
  expect(elements(tree).some(node => node.type === McpServerForm)).toBe(false)
  expect(writes).toBe(0)
  view.unmount()
})

test('切Core重建私密表单且迟到列表/保存不能改变新Core状态', async () => {
  const store = createStore(); store.set(coreTargetsAtom, target())
  const slow = deferred<GlobalMcpDefinition[]>()
  const saving = deferred<void>()
  const opened: boolean[] = []
  api({ listGlobalMcpServers: () => slow.promise, saveGlobalMcpServer: () => saving.promise })
  const outer = hookHarness(() => GlobalMcpPanel(props), store)
  const oldKey = outer.render().key
  const old = hookHarness(() => TargetGlobalMcpPanel({ ...props, setOpen: next => { opened.push(next) } }), store)
  let form = elements(old.render()).find(node => node.type === McpServerForm)!
  const save = (form.props.onGlobalSave as (name: string, entry: GlobalMcpDefinition['entry']) => Promise<void>)(row.name, row.entry)
  old.unmount()
  store.set(coreTargetsAtom, { ...target('remote-b'), generation: 4 })
  expect(outer.render().key).not.toBe(oldKey)
  api({ listGlobalMcpServers: async () => [] })
  const next = hookHarness(() => TargetGlobalMcpPanel(props), store)
  next.render(); await tick()
  slow.resolve([row]); saving.resolve(); await save; await tick()
  ;(form.props.onSaved as () => void)()
  expect(opened).toEqual([])
  const tree = next.render()
  expect(elements(tree).some(node => node.props.children === row.name)).toBe(false)
  form = elements(tree).find(node => node.type === McpServerForm)!
  expect(form.props.server).toBeNull()
  old.unmount(); next.unmount(); outer.unmount()
})

test('工作区摘要同slug切Core时立即隐藏缓存且迟到结果丢弃', async () => {
  const store = createStore(); store.set(coreTargetsAtom, target())
  const a = deferred<WorkspaceGlobalMcpSummary[]>(), b = deferred<WorkspaceGlobalMcpSummary[]>()
  let calls = 0
  api({ listWorkspaceGlobalMcpServers: async (slug: string) => { expect(slug).toBe('same-slug'); return ++calls === 1 ? a.promise : b.promise } })
  const view = hookHarness(() => useWorkspaceGlobalMcp('same-slug'), store)
  expect(view.render()).toBeNull()
  store.set(coreTargetsAtom, { ...target('remote-b'), generation: 4 })
  expect(view.render()).toBeNull()
  a.resolve([{ name: 'old-private-a', enabled: true, shadowed: false }]); await tick()
  expect(view.render()).toBeNull()
  b.resolve([{ name: 'new-b', enabled: true, shadowed: false }]); await tick()
  expect(view.render()?.items.map(item => item.name)).toEqual(['new-b'])
  expect(calls).toBe(2)
  store.set(coreTargetsAtom, target('local', ['sessions.read']))
  expect(view.render()).toBeNull()
  expect(calls).toBe(2)
  view.unmount()
})


test('本机同目标失去权限会重建私密表单边界', () => {
  const store = createStore(); store.set(coreTargetsAtom, target('local'))
  const view = hookHarness(() => GlobalMcpPanel(props), store)
  const key = view.render().key
  store.set(coreTargetsAtom, target('local', ['sessions.read']))
  expect(view.render().key).not.toBe(key)
  view.unmount()
})
