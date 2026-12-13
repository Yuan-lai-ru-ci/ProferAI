import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'
import { atom, createStore } from 'jotai/vanilla'
import type { AgentPreset, AgentSessionMeta, PresetReference, WorkPolicySummary } from '@profer/shared'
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
mock.module('sonner', () => ({ Toaster: () => null, toast: { success: (text: string) => successes.push(text), error: (text: string) => errors.push(text) } }))
const { PresetSelector } = await import('./PresetSelector')
const { coreTargetsAtom } = await import('../../atoms/core-target-atoms')
const { agentPresetsAtom, agentPresetsLoadedAtom } = await import('../../atoms/agent-preset-atoms')
const { agentSessionsAtom, agentPermissionModeMapAtom, agentStreamingStatesAtom } = await import('../../atoms/agent-atoms')
const { resolveSelectableSessionPreset, isLegacyUnsetPreset, selectablePresetKey } = await import('./preset-selector-utils')
const candidate: AgentPreset = { id: 'code', name: '代码岗位', description: '', scope: 'workspace', workspaceSlug: 'a', version: '2', isBuiltin: false, createdAt: 1, updatedAt: 1 }
const original: AgentSessionMeta = { id: 's', title: 's', createdAt: 1, updatedAt: 1, revision: 4, presetId: 'code', presetReference: { presetId: 'code', presetScope: 'workspace', workspaceSlug: 'a', presetVersion: '1' }, permissionMode: 'auto' }
const target = (currentId = 'local', generation = 1) => ({ currentId, generation, targets: [] })
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
let readPolicy: (id: string) => Promise<WorkPolicySummary | null>
let list: () => Promise<AgentPreset[]>
let rebind: (sessionId: string, reference: PresetReference, expectedRevision?: number) => Promise<AgentSessionMeta>
let props: React.ComponentProps<typeof PresetSelector>
let host: ReturnType<typeof createLoadedHost> | undefined
let oldWindow: PropertyDescriptor | undefined
let oldFrame: PropertyDescriptor | undefined
beforeEach(() => {
  store.set(agentStreamingStatesAtom, new Map())
  store.set(coreTargetsAtom, target())
  store.set(agentPresetsAtom, new Map())
  store.set(agentPresetsLoadedAtom, new Set())
  store.set(agentSessionsAtom, [original])
  store.set(agentPermissionModeMapAtom, new Map([['s', 'auto']]))
  errors.length = 0; successes.length = 0
  props = { sessionId: 's', workspaceSlug: 'a', persistedPresetId: 'code', persistedPresetReference: original.presetReference, persistedRevision: 4 }
  readPolicy = async () => null
  list = async () => [candidate]
  rebind = async () => ({ ...original, revision: 5, presetReference: { ...original.presetReference!, presetVersion: '2' }, permissionMode: 'plan' })
  oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  oldFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout, electronAPI: { composer: { agent: { getWorkPolicy: (id: string) => readPolicy(id), listPresets: () => list(), rebindPreset: (...args: Parameters<typeof rebind>) => rebind(...args) } } } } })
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 0 })
})
afterEach(() => {
  host?.dispose(); host = undefined
  if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else Reflect.deleteProperty(globalThis, 'window')
  if (oldFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', oldFrame); else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
})
async function mount() { host = createLoadedHost(() => React.createElement(PresetSelector, props), new Set(['PresetSelector', 'WorkPolicyPanel', 'WorkPolicyDetails', 'ToolCatalog', 'Switch'])); await host.settle(); return host }
async function selectPolicyPage(value: string) {
  const tabs = host!.elements().find(el => typeof el.props.onValueChange === 'function' && el.props.value === 'policy')!
  ;(tabs.props.onValueChange as (page: string) => void)(value)
  await host!.settle()
}

function clickPreset() {
  const item = host!.elements().find(node => typeof node.props.onClick === 'function' && nodeText(node).includes('代码岗位'))!
  expect(item).toBeDefined()
  ;(item.props.onClick as () => void)()
}

describe('PresetSelector 实际回调', () => {
  test('工作策略按需读取，失败后可以刷新，返回列表不改绑预设', async () => {
    props.open = true
    const calls: string[] = []
    readPolicy = async id => { calls.push(id); throw new Error('offline') }
    const panel = await mount()
    expect(calls).toEqual([])
    await panel.click('查看工作策略')
    expect(calls).toEqual(['s'])
    expect(nodeText(panel.tree())).toContain('无法读取工作策略')
    readPolicy = async () => null
    await panel.click('刷新工作策略')
    expect(nodeText(panel.tree())).toContain('尚未就绪')
    const dialog = panel.elements().find(el => el.props.open === true && !el.props.trigger && typeof el.props.onOpenChange === 'function')!
    ;(dialog.props.onOpenChange as (open: boolean) => void)(false)
    await panel.settle()
    expect(nodeText(panel.tree())).not.toContain('尚未就绪')
    expect(nodeText(panel.tree())).toContain('查看工作策略')
    expect(successes).toHaveLength(0)
  })
  test.each(['running', 'preview'] as const)('%s：开关只作用于下次直发，本轮名单不变', async phase => {
    const currentPolicy: WorkPolicySummary = {
      phase, presetName: '当前预设', source: 'workspace', permissionMode: 'plan',
      canDelegate: false, skills: ['fixture-skill'], mcpServers: ['fixture-mcp'], disabledGroups: [], disabledTools: [],
      supportsTurnSkills: true, supportsTurnUserMcp: true,
    }
    if (phase === 'running') store.set(agentStreamingStatesAtom, new Map([['s', { running: true, runId: 'run', startedAt: 1, content: '', toolActivities: [] }]]))
    readPolicy = async () => currentPolicy
    props.onTurnResourcesChange = update => { props = { ...props, turnResources: update(props.turnResources ?? {}) } }
    props.open = true
    const panel = await mount()
    await panel.click('查看工作策略')
    const toggle = () => panel.elements().find(el => el.props['aria-label'] === '下次直发不加载 Skill')!
    const mcp = () => panel.elements().find(el => el.props['aria-label'] === '下次直发不加载用户 MCP')!
    expect(toggle().props.checked).toBe(false)
    expect(mcp().props.checked).toBe(false)
    ;(toggle().props.onCheckedChange as (value: boolean) => void)(true)
    ;(mcp().props.onCheckedChange as (value: boolean) => void)(true)
    await panel.settle()
    expect(toggle().props.checked).toBe(true)
    expect(mcp().props.checked).toBe(true)
    expect(props.turnResources).toEqual({ skipSkillsOnce: true, skipUserMcpOnce: true })
    expect(nodeText(panel.tree())).toContain(phase === 'running' ? '本轮生效' : '下轮预览')
    await selectPolicyPage('details')
    const visible = (name: string) => panel.elements().some(el => Array.isArray(el.props.names) && el.props.names.includes(name))
    expect(visible('fixture-mcp')).toBe(phase === 'running')
    if (phase === 'running') expect(visible('fixture-skill')).toBe(true)
    else expect(panel.elements().some(el => el.props.status === '下次直发跳过')).toBe(true)
    ;(toggle().props.onCheckedChange as (value: boolean) => void)(false)
    await panel.settle()
    expect(toggle().props.checked).toBe(false)
    expect(mcp().props.checked).toBe(true)
    expect(props.turnResources).toEqual({ skipUserMcpOnce: true })
    expect(visible('fixture-skill')).toBe(true)
    expect(currentPolicy.skipSkillsOnce).toBeUndefined()
  })
  test('任务范围复用最新选择，同一次渲染连续点选五项时保留原 Skill 限制', async () => {
    props.open = true
    props.turnResources = { skipSkillsOnce: true }
    props.onTurnResourcesChange = update => { props = { ...props, turnResources: update(props.turnResources ?? {}) } }
    readPolicy = async () => ({ phase: 'preview', presetName: '标准', source: 'builtin', permissionMode: 'auto',
      canDelegate: true, skills: null, mcpServers: null, disabledGroups: [], disabledTools: [], supportsTurnSkills: true, supportsWorkContract: true })
    const panel = await mount()
    await panel.click('查看工作策略')
    await selectPolicyPage('task')
    const switches = panel.elements().filter(el => String(el.props['aria-label']).startsWith('下次直发关闭'))
    expect(switches.length).toBe(5)
    for (const element of switches) (element.props.onCheckedChange as (checked: boolean) => void)(true)
    await panel.settle()
    expect(props.turnResources).toEqual({ skipSkillsOnce: true, skipMemoryReadOnce: true, skipMemoryWriteOnce: true,
      skipDelegationOnce: true, skipAutomationOnce: true, skipGoalOnce: true })
  })
  test('仅支持 Skill 的旧 Core 不出现用户 MCP 开关', async () => {
    readPolicy = async () => ({ phase: 'preview', presetName: '标准', source: 'builtin', permissionMode: 'auto',
      canDelegate: false, skills: null, mcpServers: null, disabledGroups: [], disabledTools: [], supportsTurnSkills: true })
    props.onTurnResourcesChange = () => {}
    props.open = true
    const panel = await mount()
    await panel.click('查看工作策略')
    const labels = panel.elements().map(el => el.props['aria-label'])
    expect(labels).toContain('下次直发不加载 Skill')
    expect(labels).not.toContain('下次直发不加载用户 MCP')
  })
  test('点击单项直接定位受限组，管理预设复用原入口', async () => {
    let managed = 0
    props.onManagePresets = () => { managed++ }
    readPolicy = async () => ({ phase: 'preview', presetName: '研发', source: 'global', permissionMode: 'plan', canDelegate: false,
      skills: null, mcpServers: null, disabledGroups: [], disabledTools: ['生成图片'], groups: [{ id: 'image', label: '图片',
        tools: [{ name: 'generate_image', label: '生成图片', reason: 'preset-tool' }] }] })
    const panel = await mount()
    await panel.click('查看工作策略')
    await panel.click('生成图片')
    const search = () => panel.elements().find(el => el.props['aria-label'] === '搜索工具')!
    expect(search().props.value).toBe('生成图片')
    ;(search().props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'generate_image' } })
    await panel.settle()
    const snapshot = await readPolicy('s')
    const pending = deferred<WorkPolicySummary | null>()
    readPolicy = () => pending.promise
    await panel.click('刷新工作策略')
    pending.resolve(snapshot)
    await panel.settle()
    expect(search().props.value).toBe('generate_image')
    expect(panel.elements().some(el => el.props['aria-pressed'] === true)).toBe(true)
    await panel.click('管理预设')
    expect(managed).toBe(1)
    expect(nodeText(panel.tree())).not.toContain('预设默认')
    expect(successes).toHaveLength(0)
  })
  test('会话切换后旧策略即使晚到也不覆盖当前预览', async () => {
    props.open = true
    const pending = deferred<WorkPolicySummary>()
    const policy: WorkPolicySummary = { phase: 'preview', presetName: '当前预设', source: 'global', permissionMode: 'auto', canDelegate: false, skills: [], mcpServers: null, disabledGroups: [], disabledTools: [] }
    readPolicy = id => id === 's' ? pending.promise : Promise.resolve(policy)
    const panel = await mount()
    await panel.click('查看工作策略')
    expect(nodeText(panel.tree())).toContain('正在读取')
    props = { ...props, sessionId: 'new' }
    await panel.settle()
    pending.resolve({ ...policy, presetName: '上一会话的预设' })
    await panel.settle()
    expect(nodeText(panel.tree())).toContain('当前预设')
    expect(nodeText(panel.tree())).not.toContain('上一会话的预设')
  })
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

describe('预设自愈边界', () => {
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
