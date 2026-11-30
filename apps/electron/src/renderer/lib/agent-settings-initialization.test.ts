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
  test('Given 目录先更新 When 迟到设置指向删除模型 Then 使用最新目录，历史会话metadata引用不变', async () => {
    const scope = setup()
    const sessions = scope.store.get(agentSessionsAtom)
    const newer = { ...fixture, models: [{ id: 'new-model', name: 'New', enabled: true }] }
    scope.catalog([newer])
    const catalog = scope.store.get(channelsAtom)
    scope.resolve(0)
    await scope.flush()
    expect(scope.store.get(channelsAtom)).toBe(catalog)
    expect(scope.store.get(agentModelIdAtom)).toBe('new-model')
    expect(scope.store.get(agentSessionsAtom)).toBe(sessions)
    // 目录刷新只校验状态，绝不重发 getSettings/LIST 造成请求 loop。
    for (let i = 0; i < 5; i += 1) scope.catalog([{ ...newer }])
    expect(scope.requests).toHaveLength(1)
  })
  test('Given 默认内核 Claude 但渠道只勾了 Pi When 初始化 Then 自动回退 Pi 并落盘，配一个渠道即可用', async () => {
    const scope = setup()
    scope.catalog([fixture])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelIds: ['fixture'] })
    await scope.flush()
    expect(scope.store.get(agentRuntimeAtom)).toBe('pi')
    expect(scope.store.get(agentChannelIdAtom)).toBe('fixture')
    expect(scope.store.get(agentModelIdAtom)).toBe('model')
    expect(scope.persisted).toEqual([{ agentRuntime: 'pi' }])
    // 回退只发生一次：再次触发目录刷新不重复写设置
    scope.catalog([{ ...fixture }])
    await scope.flush()
    expect(scope.persisted).toEqual([{ agentRuntime: 'pi' }])
  })
  test('Given 渠道无可用模型 When 初始化 Then 默认保持空且不改写内核', async () => {
    const scope = setup()
    scope.catalog([{ ...fixture, models: [{ id: 'model', name: 'Model', enabled: false }] }])
    scope.resolve(0, { agentRuntime: 'claude', agentChannelIds: ['fixture'] })
    await scope.flush()
    expect(scope.store.get(agentChannelIdAtom)).toBeNull()
    expect(scope.store.get(agentModelIdAtom)).toBeNull()
    expect(scope.store.get(agentRuntimeAtom)).toBe('claude')
    expect(scope.persisted).toEqual([])
  })
  test('Given 已水合默认 When 目录禁用/删除模型 Then 默认只选择enabled模型或清空，不写历史', async () => {
    const scope = setup()
    scope.catalog([fixture]); scope.resolve(0); await scope.flush()
    scope.catalog([{ ...fixture, models: [{ ...fixture.models[0]!, enabled: false }, { id: 'second', name: 'Second', enabled: true }] }])
    expect(scope.store.get(agentModelIdAtom)).toBe('second')
    scope.catalog([])
    expect(scope.store.get(agentChannelIdAtom)).toBeNull()
    expect(scope.store.get(agentModelIdAtom)).toBeNull()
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
  test('Given Pi默认 When 内核改为Claude Then 默认按新内核解析且不修改会话', async () => {
    const scope = setup()
    const claude = { ...fixture, id: 'claude', provider: 'anthropic' as const, agentRuntimes: ['claude' as const] }
    scope.catalog([fixture, claude]); scope.resolve(0); await scope.flush()
    const sessions = scope.store.get(agentSessionsAtom)
    scope.store.set(agentRuntimeAtom, 'claude')
    expect(scope.store.get(agentChannelIdAtom)).toBe('claude')
    expect(scope.store.get(agentSessionsAtom)).toBe(sessions)
    expect(scope.requests).toHaveLength(1)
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
    scope.store.set(coreTargetsAtom, { currentId: 'local', generation: 2, targets: [] })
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
