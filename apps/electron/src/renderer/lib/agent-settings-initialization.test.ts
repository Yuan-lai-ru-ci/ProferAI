import { afterEach, describe, expect, test } from 'bun:test'
import { createStore } from 'jotai/vanilla'
import type { AgentWorkspace, Channel } from '@profer/shared'
import type { AppSettings } from '../../types/settings'
import {
  agentChannelIdAtom, agentModelIdAtom, agentChannelIdsAtom, agentRuntimeAtom,
  agentSettingsReadyAtom, agentEffortAtom, agentSessionsAtom,
} from '../atoms/agent-atoms'
import { channelsAtom, channelsLoadedAtom } from '../atoms/chat-atoms'
import { coreTargetsAtom } from '../atoms/core-target-atoms'
import { authStatusAtom } from '../atoms/identity-atoms'
import { initializeAgentSettings } from './agent-settings-initialization'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const fixture: Channel = { id: 'fixture', name: 'Fixture', provider: 'openai', apiKey: 'encrypted',
  baseUrl: 'https://fixture.invalid', enabled: true, agentRuntimes: ['pi'],
  models: [{ id: 'model', name: 'Model', enabled: true }], createdAt: 1, updatedAt: 1 }
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))
/** 就绪的本机目标快照；真实应用在 Core 握手完成后收到同样的形状。 */
const readyLocal = { currentId: 'local', generation: 1, targets: [{ id: 'local', name: '本机内核', kind: 'local' as const, status: 'connected' as const, executionOwner: 'core' as const }] }
function setup() {
  const store = createStore()
  cleanups.push(store.sub(authStatusAtom, () => {}))
  store.set(authStatusAtom, { isLoggedIn: true, teamAccountId: 'a' })
  store.set(coreTargetsAtom, readyLocal)
  const requests: ReturnType<typeof deferred<AppSettings>>[] = []
  const failures: unknown[] = []
  const persisted: { agentRuntime?: string }[] = []
  const cleanup = initializeAgentSettings(store, {
    getSettings: () => { const request = deferred<AppSettings>(); requests.push(request); return request.promise },
    listWorkspaces: async (): Promise<AgentWorkspace[]> => [], onFailure: (error) => failures.push(error),
    updateSettings: async (patch) => { persisted.push(patch); return {} },
  })
  cleanups.push(cleanup)
  const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() }
  const resolve = (index: number, patch: Partial<AppSettings> = {}) => requests[index]!.resolve({ themeMode: 'system', agentRuntime: 'pi', agentChannelId: 'fixture', agentModelId: 'model', ...patch })
  const catalog = (channels: Channel[]) => { store.set(channelsAtom, channels); store.set(channelsLoadedAtom, true) }
  return { store, requests, failures, persisted, cleanup, resolve, flush, catalog }
}

describe('启动默认模型水合（真实 Jotai store，本地 fixture）', () => {
  test('Given 设置先返回 When 目录稍后到达 Then 按最新目录/runtime解析，Pi不污染Claude白名单', async () => {
    const scope = setup()
    scope.resolve(0)
    await scope.flush()
    expect(scope.store.get(agentSettingsReadyAtom)).toBe(false)
    scope.catalog([fixture])
    expect(scope.store.get(agentSettingsReadyAtom)).toBe(true)
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentChannelIdsAtom)).toEqual([])
  })
  test('Given 目录先更新 When 迟到设置指向删除模型 Then 保留旧绑定ID待修复，不改选其它模型，历史会话metadata引用不变', async () => {
    const scope = setup()
    const sessions = scope.store.get(agentSessionsAtom)
    const newer = { ...fixture, models: [{ id: 'new-model', name: 'New', enabled: true }] }
    scope.catalog([newer])
    const catalog = scope.store.get(channelsAtom)
    scope.resolve(0)
    await scope.flush()
    expect(scope.store.get(channelsAtom)).toBe(catalog)
    // 设置里的旧模型已不在目录里：不静默换成 new-model，保留旧 ID 供用户修复
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentSessionsAtom)).toBe(sessions)
    // 目录刷新只校验状态，绝不重发 getSettings/LIST 造成请求 loop。
    for (let i = 0; i < 5; i += 1) scope.catalog([{ ...newer }])
    expect(scope.requests).toHaveLength(1)
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
  })
  test('Given 默认内核 Claude 但渠道只勾了 Pi When 初始化 Then 只在内存提议 Pi，配一个渠道即可用', async () => {
    const scope = setup()
    scope.catalog([fixture])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelIds: ['fixture'] })
    await scope.flush()
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.persisted).toEqual([])
    // 再次触发目录刷新也不写设置
    scope.catalog([{ ...fixture }])
    await scope.flush()
    expect(scope.persisted).toEqual([])
  })
  test('Given 设置已有首选但渠道模型全停用 When 初始化 Then 保留旧绑定ID且不改写内核', async () => {
    const scope = setup()
    scope.catalog([{ ...fixture, models: [{ id: 'model', name: 'Model', enabled: false }] }])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelIds: ['fixture'] })
    await scope.flush()
    // 首选渠道还在、只是模型停用：保留旧 ID 待用户修复，不清空也不改写内核
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentRuntimeAtom)).toBe('claude')
    expect(scope.persisted).toEqual([])
  })
  test('Given 全新无首选 When 目录渠道模型全停用 Then 默认保持空且不改写内核', async () => {
    const scope = setup()
    scope.catalog([{ ...fixture, models: [{ id: 'model', name: 'Model', enabled: false }] }])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelId: undefined, agentModelId: undefined })
    await scope.flush()
    expect(scope.store.get(agentChannelIdAtom)).toBeNull()
    expect(scope.store.get(agentModelIdAtom)).toBeNull()
    expect(scope.store.get(agentRuntimeAtom)).toBe('claude')
    expect(scope.persisted).toEqual([])
  })
  test('Given 已水合默认 When 目录禁用/删除模型 Then 保留旧绑定ID不落到其它模型，不写历史', async () => {
    const scope = setup()
    scope.catalog([fixture]); scope.resolve(0); await scope.flush()
    // 绑定的 model 被停用、渠道里还有第二个 enabled 模型：不得改选 second
    scope.catalog([{ ...fixture, models: [{ ...fixture.models[0]!, enabled: false }, { id: 'second', name: 'Second', enabled: true }] }])
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    // 渠道整个被删除：保留旧 ID 供修复，不能清空后落到别的渠道
    scope.catalog([])
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    // 重复刷新目录不改变结论（不因多次刷新换模型）
    for (let i = 0; i < 3; i += 1) scope.catalog([{ ...fixture, models: [{ id: 'second', name: 'Second', enabled: true }] }])
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
  })
  test('Given 启动请求未返回 When 用户已选择新默认和effort Then 旧设置不能覆盖', async () => {
    const scope = setup()
    scope.catalog([fixture])
    scope.store.set(agentRuntimeAtom, 'pi')
    scope.store.set(agentChannelIdAtom, 'fixture')
    scope.store.set(agentModelIdAtom, 'model')
    scope.store.set(agentEffortAtom, 'low')
    scope.resolve(0, { agentRuntime: 'claude', agentChannelId: 'old', agentModelId: 'old', agentEffort: 'max' })
    await scope.flush()
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentEffortAtom)).toBe('low')
  })
  test('Given 历史默认仍为 claude When 目录只有 Pi 渠道 Then 只在内存选择 Pi，不修改会话', async () => {
    const scope = setup()
    scope.catalog([fixture]); scope.resolve(0, { agentRuntime: 'claude' }); await scope.flush()
    const sessions = scope.store.get(agentSessionsAtom)
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.persisted).toEqual([])
    expect(scope.store.get(agentSessionsAtom)).toBe(sessions)
    expect(scope.requests).toHaveLength(1)
  })
  test('Given 历史默认 claude 且渠道只记录 Claude Then 保留旧绑定ID且不改写内核', async () => {
    const scope = setup()
    const claudeOnly = { ...fixture, id: 'claude-only', provider: 'anthropic' as const, agentRuntimes: ['claude' as const] }
    scope.catalog([claudeOnly]); scope.resolve(0, { agentRuntime: 'claude' }); await scope.flush()
    // 首选 fixture 已不在目录里（只剩 claude 记录渠道）：保留旧 ID，不落到 claude-only，也不改内核
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentRuntimeAtom)).toBe('claude')
    expect(scope.persisted).toEqual([])
  })
  test('Given 历史默认 claude 且设置指向已删除渠道 When 目录只有混合勾选渠道 Then 保留旧绑定ID，不自动改绑到其它渠道', async () => {
    const scope = setup()
    const mixed = { ...fixture, id: 'mixed', provider: 'anthropic' as const, agentRuntimes: ['pi' as const, 'claude' as const] }
    scope.catalog([mixed]); scope.resolve(0, { agentRuntime: 'claude' }); await scope.flush()
    // fixture 不在目录中：绑定失效，保留旧 ID 待用户重新选择，不能落到 mixed
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.store.get(agentRuntimeAtom)).toBe('claude')
    expect(scope.persisted).toEqual([])
  })
  test('Given 历史默认 claude 且设置为空 When 目录有混合勾选渠道 Then 无首选时按 Pi 提议默认但不写回', async () => {
    const scope = setup()
    const mixed = { ...fixture, id: 'mixed', provider: 'anthropic' as const, agentRuntimes: ['pi' as const, 'claude' as const] }
    scope.catalog([mixed])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelId: undefined, agentModelId: undefined }); await scope.flush()
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentChannelIdAtom)).toBe('mixed')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.persisted).toEqual([])
  })
  test('Given A启动请求 When A→B→A Then 只有最后代际设置水合', async () => {
    const scope = setup()
    scope.store.set(authStatusAtom, { isLoggedIn: true, teamAccountId: 'b' })
    scope.store.set(authStatusAtom, { isLoggedIn: true, teamAccountId: 'a' })
    scope.catalog([fixture])
    scope.resolve(2)
    await scope.flush()
    scope.resolve(1, { agentRuntime: 'claude' }); scope.resolve(0, { agentRuntime: 'claude' })
    await scope.flush()
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
  })
  test('Given StrictMode卸载 When 旧回执/失败返回 Then 不写状态、不报告过期错误', async () => {
    const scope = setup()
    scope.cleanup()
    scope.resolve(0)
    await scope.flush()
    expect(scope.store.get(agentSettingsReadyAtom)).toBe(false)
    expect(scope.store.get(agentModelIdAtom)).toBeNull()
    expect(scope.failures).toEqual([])
  })
  test('Given 读取失败 When 回执当前 Then 标记就绪并报告失败，不捏造默认值', async () => {
    const scope = setup()
    scope.requests[0]!.reject(new Error('fixture-settings-failure'))
    await scope.flush()
    expect(scope.store.get(agentSettingsReadyAtom)).toBe(true)
    expect(scope.store.get(agentModelIdAtom)).toBeNull()
    expect(scope.failures).toHaveLength(1)
  })
  test('Given Core 断线重连 When 目标代际变化 Then 重新读取工作区目录', async () => {
    const scope = setup()
    scope.catalog([fixture]); scope.resolve(0); await scope.flush()
    expect(scope.requests).toHaveLength(1)
    scope.store.set(coreTargetsAtom, { ...readyLocal, generation: 2 })
    await scope.flush()
    expect(scope.requests).toHaveLength(2)
    scope.resolve(1); await scope.flush()
  })

  test('Given Core 启动中 When 初始化 Then 不发目录请求，就绪后只加载一次', async () => {
    const store = createStore()
    cleanups.push(store.sub(authStatusAtom, () => {}))
    store.set(authStatusAtom, { isLoggedIn: true, teamAccountId: 'a' })
    store.set(coreTargetsAtom, { currentId: 'local', generation: 0, targets: [{ id: 'local', name: '本机内核', kind: 'local', status: 'starting' }] })
    const requests: ReturnType<typeof deferred<AppSettings>>[] = []
    const cleanup = initializeAgentSettings(store, {
      getSettings: () => { const request = deferred<AppSettings>(); requests.push(request); return request.promise },
      listWorkspaces: async (): Promise<AgentWorkspace[]> => [], onFailure: () => {},
    })
    cleanups.push(cleanup)
    const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() }
    await flush()
    expect(requests).toHaveLength(0)
    expect(store.get(agentSettingsReadyAtom)).toBe(false)
    store.set(coreTargetsAtom, { ...readyLocal, generation: 1 })
    store.set(channelsAtom, [fixture]); store.set(channelsLoadedAtom, true)
    await flush()
    expect(requests).toHaveLength(1)
    requests[0]!.resolve({ themeMode: 'system', agentRuntime: 'pi', agentChannelId: 'fixture', agentModelId: 'model' })
    await flush()
    expect(store.get(agentSettingsReadyAtom)).toBe(true)
  })

  test('Given legacy 本机目标 When 初始化 Then 不等待 Core 直接加载', async () => {
    const store = createStore()
    cleanups.push(store.sub(authStatusAtom, () => {}))
    store.set(authStatusAtom, { isLoggedIn: true, teamAccountId: 'a' })
    store.set(coreTargetsAtom, { currentId: 'local', generation: 0, targets: [{ id: 'local', name: '本机内核', kind: 'local', status: 'starting', executionOwner: 'legacy' }] })
    const requests: ReturnType<typeof deferred<AppSettings>>[] = []
    const cleanup = initializeAgentSettings(store, {
      getSettings: () => { const request = deferred<AppSettings>(); requests.push(request); return request.promise },
      listWorkspaces: async (): Promise<AgentWorkspace[]> => [], onFailure: () => {},
    })
    cleanups.push(cleanup)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    expect(requests).toHaveLength(1)
  })
})
