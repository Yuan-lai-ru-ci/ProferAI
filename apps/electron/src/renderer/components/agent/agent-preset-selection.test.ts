import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'
import { atom, createStore } from 'jotai/vanilla'
import type { AgentPreset, AgentSessionMeta, PresetReference } from '@profer/shared'
import { createLoadedHost, nodeText } from '../../../../scripts/settings-loaded-visual-host'

// 执行真实组件回调和 Jotai store；复用已有隔离 hook 宿主，不声称为真实 DOM/GUI。
const store = createStore()
type WritableTarget = Parameters<typeof store.set>[0]
const setters = new Map<WritableTarget, (value: unknown) => void>()
function setter(target: WritableTarget) {
  let result = setters.get(target)
  if (!result) { result = (value: unknown) => { store.set(target, value) }; setters.set(target, result) }
  return result
}
mock.module('jotai', () => ({
  atom,
  useStore: () => store,
  useAtomValue: (target: Parameters<typeof store.get>[0]) => store.get(target),
  useSetAtom: setter,
  useAtom: (target: WritableTarget) => [store.get(target), setter(target)],
}))
const errors: string[] = []
const successes: string[] = []
mock.module('sonner', () => ({ toast: { success: (text: string) => successes.push(text), error: (text: string) => errors.push(text) } }))
const { PresetSelector } = await import('./PresetSelector')
const { coreTargetsAtom } = await import('../../atoms/core-target-atoms')
const { agentPresetsAtom, agentPresetsLoadedAtom } = await import('../../atoms/agent-preset-atoms')
const { agentSessionsAtom, agentPermissionModeMapAtom } = await import('../../atoms/agent-atoms')
const { resolveSelectableSessionPreset, requiresSessionPresetSelection, isLegacyUnsetPreset, selectablePresetKey } = await import('./preset-selector-utils')

const candidate: AgentPreset = { id: 'code', name: '代码岗位', description: '', scope: 'workspace', workspaceSlug: 'a', version: '2', isBuiltin: false, createdAt: 1, updatedAt: 1 }
const original: AgentSessionMeta = { id: 's', title: 's', createdAt: 1, updatedAt: 1, revision: 4, presetId: 'code', presetReference: { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'a', presetVersion: '1' }, permissionMode: 'auto' }
const target = (currentId = 'local', generation = 1) => ({ currentId, generation, targets: [] })
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
let list: () => Promise<AgentPreset[]>
let rebind: (sessionId: string, reference: PresetReference, expectedRevision?: number) => Promise<AgentSessionMeta>
let props: React.ComponentProps<typeof PresetSelector>
let host: ReturnType<typeof createLoadedHost> | undefined
let oldWindow: PropertyDescriptor | undefined
let oldFrame: PropertyDescriptor | undefined
beforeEach(() => {
  store.set(coreTargetsAtom, target())
  store.set(agentPresetsAtom, new Map())
  store.set(agentPresetsLoadedAtom, new Set())
  store.set(agentSessionsAtom, [original])
  store.set(agentPermissionModeMapAtom, new Map([['s', 'auto']]))
  errors.length = 0; successes.length = 0
  props = { sessionId: 's', workspaceSlug: 'a', persistedPresetId: 'code', persistedPresetReference: original.presetReference, persistedRevision: 4 }
  list = async () => [candidate]
  rebind = async () => ({ ...original, revision: 5, presetReference: { ...original.presetReference!, presetVersion: '2' }, permissionMode: 'plan' })
  oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  oldFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout, electronAPI: { composer: { agent: { listPresets: () => list(), rebindPreset: (...args: Parameters<typeof rebind>) => rebind(...args) } } } } })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 0 })
})
afterEach(() => {
  host?.dispose(); host = undefined
  if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else Reflect.deleteProperty(globalThis, 'window')
  if (oldFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', oldFrame); else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
})
async function mount() { host = createLoadedHost(() => React.createElement(PresetSelector, props), new Set(['PresetSelector'])); await host.settle(); return host }
function clickPreset() {
  const item = host!.elements().find(node => typeof node.props.onClick === 'function' && nodeText(node).includes('代码岗位'))!
  expect(item).toBeDefined()
  ;(item.props.onClick as () => void)()
}

describe('PresetSelector 实际回调', () => {
  test('Given 显式过期版本 When 点击同 ID 新版 Then 真正改绑并使用权威 revision/permission', async () => {
    const calls: Array<Parameters<typeof rebind>> = []
    const execute = rebind
    rebind = async (...args) => { calls.push(args); return execute(...args) }
    await mount(); clickPreset(); await host!.settle()
    expect(calls).toEqual([['s', { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'a', presetVersion: '2' }, 4]])
    expect(store.get(agentSessionsAtom)[0]?.revision).toBe(5)
    expect(store.get(agentPermissionModeMapAtom).get('s')).toBe('plan')
    expect(successes).toHaveLength(1)
  })
  test('Given 加载失败 When 渲染 trigger Then 显示失败而非标准且可刷新恢复', async () => {
    list = async () => { throw new Error('offline') }
    await mount()
    const labels = host!.elements().map(node => node.props.label).filter(Boolean)
    expect(labels).toContain('预设：加载失败')
    expect(labels).not.toContain('预设：标准')
    list = async () => [candidate]
    const popover = host!.elements().find(node => typeof node.props.onOpenChange === 'function' && node.props.trigger)!
    ;(popover.props.onOpenChange as (value: boolean) => void)(true)
    await host!.settle()
    expect(host!.elements().map(node => node.props.label)).not.toContain('预设：加载失败')
  })
  test.each(['core', 'generation', 'workspace', 'session'] as const)('Given 请求在途 When %s 切换 Then 迟到成功不写新目标', async change => {
    props.persistedPresetReference = undefined; props.persistedPresetId = 'unknown'
    const pending = deferred<AgentSessionMeta>()
    rebind = () => pending.promise
    await mount(); clickPreset(); await host!.settle()
    if (change === 'core') store.set(coreTargetsAtom, target('remote', 2))
    if (change === 'generation') store.set(coreTargetsAtom, target('local', 2))
    if (change === 'workspace') props = { ...props, workspaceSlug: 'b' }
    if (change === 'session') props = { ...props, sessionId: 'new' }
    await host!.settle()
    pending.resolve({ ...original, revision: 9, permissionMode: 'plan' })
    await host!.settle()
    expect(store.get(agentSessionsAtom)[0]?.revision).toBe(4)
    expect(store.get(agentPermissionModeMapAtom).get('s')).toBe('auto')
    expect(successes).toEqual([])
  })
  test('Given 旧请求未返回 When 切 session 再点岗位 Then 新会话仍能改绑', async () => {
    props.persistedPresetReference = undefined; props.persistedPresetId = 'unknown'
    const pending = deferred<AgentSessionMeta>()
    rebind = id => id === 's' ? pending.promise : Promise.resolve({ ...original, id, revision: 6, permissionMode: 'plan' })
    await mount(); clickPreset(); await host!.settle()
    props = { ...props, sessionId: 'new' }
    await host!.settle()
    clickPreset(); await host!.settle()
    expect(store.get(agentSessionsAtom).find(item => item.id === 'new')?.revision).toBe(6)
    pending.resolve({ ...original, revision: 9 })
    await host!.settle()
    expect(store.get(agentSessionsAtom).find(item => item.id === 's')?.revision).toBe(4)
  })
  test('Given 加载请求在途 When 切 workspace Then 迟到列表不污染新目录', async () => {
    const pending = deferred<AgentPreset[]>()
    list = () => pending.promise
    await mount()
    list = async () => [{ ...candidate, workspaceSlug: 'b', name: 'B岗位' }]
    props = { ...props, workspaceSlug: 'b' }
    await host!.settle()
    pending.resolve([{ ...candidate, name: '迟到A岗位' }])
    await host!.settle()
    expect(host!.elements().some(node => nodeText(node).includes('B岗位'))).toBe(true)
    expect(host!.elements().some(node => nodeText(node).includes('迟到A岗位'))).toBe(false)
  })
  test('Given 裸 ID unknown When 已加载 Then trigger 为未知且没有隐式改绑', async () => {
    props.persistedPresetReference = undefined; props.persistedPresetId = 'unknown'
    let calls = 0
    rebind = async () => { calls++; return original }
    await mount()
    expect(host!.elements().map(node => node.props.label)).toContain('预设：未知')
    expect(calls).toBe(0)
  })
  test('Given 初次请求失败 When 后续请求成功再被旧失败追上 Then 目录保留新结果', async () => {
    const pending = deferred<AgentPreset[]>()
    list = () => pending.promise
    await mount()
    list = async () => [candidate]
    const popover = host!.elements().find(node => typeof node.props.onOpenChange === 'function' && node.props.trigger)!
    ;(popover.props.onOpenChange as (value: boolean) => void)(true)
    await host!.settle()
    pending.reject(new Error('old offline'))
    await host!.settle()
    expect(host!.elements().map(node => node.props.label)).not.toContain('预设：加载失败')
    expect(host!.elements().some(node => nodeText(node).includes('代码岗位'))).toBe(true)
  })
  test('Given 改绑在途 When 卸载 Then 迟到回执不写权限或会话', async () => {
    const pending = deferred<AgentSessionMeta>()
    rebind = () => pending.promise
    await mount(); clickPreset(); await host!.settle()
    host!.dispose(); host = undefined
    pending.resolve({ ...original, revision: 9, permissionMode: 'plan' })
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(store.get(agentSessionsAtom)[0]?.revision).toBe(4)
    expect(successes).toEqual([])
  })
  test('Given 改绑在途且会话收到更高 revision When 旧回执返回 Then 不覆盖权限且不报成功', async () => {
    const pending = deferred<AgentSessionMeta>()
    rebind = () => pending.promise
    await mount(); clickPreset(); await host!.settle()
    store.set(agentSessionsAtom, [{ ...original, revision: 8, permissionMode: 'bypassPermissions' }])
    store.set(agentPermissionModeMapAtom, new Map([['s', 'bypassPermissions']]))
    pending.resolve({ ...original, revision: 5, permissionMode: 'plan' })
    await host!.settle()
    expect(store.get(agentSessionsAtom)[0]?.revision).toBe(8)
    expect(store.get(agentPermissionModeMapAtom).get('s')).toBe('bypassPermissions')
    expect(successes).toEqual([])
  })
  test.each(['success', 'failure'] as const)('Given 改绑在途 When generation 变化且尚未重渲染 Then 丢弃迟到 %s', async outcome => {
    const pending = deferred<AgentSessionMeta>()
    rebind = () => pending.promise
    await mount(); clickPreset(); await host!.settle()
    store.set(coreTargetsAtom, target('local', 2))
    // 刻意不 settle：验证读取 live store，而非只靠 effect cleanup。
    if (outcome === 'success') pending.resolve({ ...original, revision: 9, permissionMode: 'plan' })
    else pending.reject(new Error('old core conflict'))
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(store.get(agentSessionsAtom)[0]?.revision).toBe(4)
    expect(store.get(agentPermissionModeMapAtom).get('s')).toBe('auto')
    expect(successes).toEqual([])
    expect(errors).toEqual([])
  })
  test('Given 改绑失败 When 返回 Then 保持旧绑定', async () => {
    props.persistedPresetReference = undefined; props.persistedPresetId = 'unknown'
    rebind = async () => { throw new Error('revision conflict') }
    await mount(); clickPreset(); await host!.settle()
    expect(store.get(agentSessionsAtom)[0]).toEqual(original)
    expect(errors).toEqual(['切换预设失败'])
    expect(successes).toEqual([])
  })
})

describe('共享发送门禁与 legacy 边界', () => {
  test('Given 空目录、无可用预设、加载中 When 解析发送资格 Then 全部阻止', () => {
    for (const presets of [[], [{ ...candidate, enabledInWorkspace: false }], [{ ...candidate, migrationStatus: 'invalid-base' as const }]]) {
      expect(requiresSessionPresetSelection(true, resolveSelectableSessionPreset(presets, 'code', undefined, 'a'))).toBe(true)
    }
    expect(requiresSessionPresetSelection(false, candidate)).toBe(true)
  })
  test('Given 显式 unknown/过期/裸ID歧义 When 判断自愈 Then 仅真正 unset 可自愈', () => {
    expect(isLegacyUnsetPreset()).toBe(true)
    expect(isLegacyUnsetPreset('unknown')).toBe(false)
    expect(isLegacyUnsetPreset(undefined, original.presetReference)).toBe(false)
    expect(resolveSelectableSessionPreset([candidate], 'code', original.presetReference, 'a')).toBeUndefined()
    expect(resolveSelectableSessionPreset([candidate, { ...candidate, scope: 'builtin-meta' }], 'code')).toBeUndefined()
  })
  test('Given 同名跨 scope When 生成列表 key Then 互不相同', () => {
    expect(selectablePresetKey(candidate, 'a')).not.toBe(selectablePresetKey({ ...candidate, scope: 'builtin-meta' }, 'a'))
  })
})
