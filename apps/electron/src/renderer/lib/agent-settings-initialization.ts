import type { createStore } from 'jotai/vanilla'
import type { AgentRuntime, AgentWorkspace } from '@profer/shared'
import type { AppSettings } from '../../types/settings'
import { DEFAULT_AGENT_RUNTIME } from '../../types/settings'
import {
  agentChannelIdAtom, agentModelIdAtom, agentChannelIdsAtom, agentRuntimeAtom,
  agentThinkingAtom, agentEffortAtom, agentMaxBudgetUsdAtom, agentMaxTurnsAtom,
  agentSettingsReadyAtom, agentWorkspacesAtom, currentAgentWorkspaceIdAtom,
} from '../atoms/agent-atoms'
import { coreTargetsAtom, coreCatalogCacheWorkspacesAtom } from '../atoms/core-target-atoms'
import { coreTargetReady } from './core-readiness'
import { channelsAtom, channelsLoadedAtom } from '../atoms/chat-atoms'
import { authStatusAtom } from '../atoms/identity-atoms'
import { resolveAgentRuntimeSelection } from './agent-channel-selection'
import { getVisibleAgentWorkspaces, isAgentWorkspaceVisible } from './product-feature-flags'

interface AgentSettingsInitializationDeps {
  getSettings: () => Promise<AppSettings>
  listWorkspaces: () => Promise<AgentWorkspace[]>
  onFailure: (error: unknown) => void
  /** 内核回退要落盘：主进程创建 Agent 会话时读 settings.agentRuntime。 */
  updateSettings?: (patch: { agentRuntime: AgentRuntime }) => Promise<unknown>
}

/** 启动水合只改变默认状态；目录和历史会话元数据均不由这里写回。 */
export function initializeAgentSettings(
  store: ReturnType<typeof createStore>, deps: AgentSettingsInitializationDeps,
): () => void {
  let active = true
  let generation = 0
  let settingsLoaded = false
  let reconciling = false
  let defaultsRevision = 0
  let loadFailures = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let coreTargetKey = `${store.get(coreTargetsAtom).currentId}:${store.get(coreTargetsAtom).generation}:${coreTargetReady(store.get(coreTargetsAtom)) ? 'ready' : 'wait'}`
  const reconcile = (): void => {
    if (!active || !settingsLoaded || !store.get(channelsLoadedAtom) || reconciling) return
    reconciling = true
    try {
      const channelId = store.get(agentChannelIdAtom)
      const modelId = store.get(agentModelIdAtom)
      const runtime = store.get(agentRuntimeAtom)
      // 有首选（含缺一个字段）时只校验它：失效就保留旧 ID 供修复，不改选其它模型。
      // 只有完全没有任何首选（全新默认）时才按可用渠道提议默认模型。
      const hasPreference = channelId !== null || modelId !== null
      const selection = resolveAgentRuntimeSelection(store.get(channelsAtom), runtime,
        store.get(agentChannelIdsAtom), hasPreference ? { channelId: channelId ?? undefined, modelId: modelId ?? undefined } : null)
      // 初始化只做内存投影，目录刷新不是用户修改设置的授权。
      if (selection) {
        if (selection.runtime !== runtime) store.set(agentRuntimeAtom, selection.runtime)
        if (channelId !== selection.channelId) store.set(agentChannelIdAtom, selection.channelId)
        if (modelId !== selection.modelId) store.set(agentModelIdAtom, selection.modelId)
      }
      // selection 为 null：首选失效（或目录无可用渠道），保留旧 ID，不写回设置。
      store.set(agentSettingsReadyAtom, true)
    } finally { reconciling = false }
  }
  const subscriptions = [agentChannelIdAtom, agentModelIdAtom, agentChannelIdsAtom, agentRuntimeAtom]
    .map((target) => store.sub(target, () => { defaultsRevision += 1 }))
  subscriptions.push(store.sub(channelsAtom, reconcile), store.sub(channelsLoadedAtom, reconcile),
    store.sub(agentRuntimeAtom, reconcile), store.sub(agentChannelIdsAtom, reconcile))
  const load = (): void => {
    const request = ++generation
    settingsLoaded = false
    store.set(agentSettingsReadyAtom, false)
    // Core 启动期（starting/connecting）不发起目录请求：等就绪快照到达后由
    // coreTargetsAtom 订阅重新触发，避免启动瞬间成片的「未就绪」失败与重试风暴。
    if (!coreTargetReady(store.get(coreTargetsAtom))) return
    const revision = defaultsRevision
    const thinking = store.get(agentThinkingAtom)
    const effort = store.get(agentEffortAtom)
    const budget = store.get(agentMaxBudgetUsdAtom)
    const turns = store.get(agentMaxTurnsAtom)
    const workspaceId = store.get(currentAgentWorkspaceIdAtom)
    const workspaceSnapshot = store.get(agentWorkspacesAtom)
    const coreTarget = store.get(coreTargetsAtom)
    void Promise.all([deps.getSettings(), deps.listWorkspaces()]).then(([settings, workspaces]) => {
      if (!active || request !== generation) return
      // 启动读取期间已修改默认模型/内核时，旧设置回执不得覆盖用户选择。
      if (revision === defaultsRevision) {
        const runtime = settings.agentRuntime ?? DEFAULT_AGENT_RUNTIME
        store.set(agentRuntimeAtom, runtime)
        store.set(agentChannelIdAtom, settings.agentChannelId ?? null)
        store.set(agentModelIdAtom, settings.agentModelId ?? null)
        const configuredIds = settings.agentChannelIds ?? []
        store.set(agentChannelIdsAtom, runtime === 'claude' && settings.agentChannelId
          ? [...new Set([...configuredIds, settings.agentChannelId])] : configuredIds)
      }
      if (store.get(agentThinkingAtom) === thinking && settings.agentThinking !== undefined) store.set(agentThinkingAtom, settings.agentThinking)
      if (store.get(agentEffortAtom) === effort && settings.agentEffort !== undefined) store.set(agentEffortAtom, settings.agentEffort)
      if (store.get(agentMaxBudgetUsdAtom) === budget && settings.agentMaxBudgetUsd !== undefined) store.set(agentMaxBudgetUsdAtom, settings.agentMaxBudgetUsd)
      if (store.get(agentMaxTurnsAtom) === turns && settings.agentMaxTurns !== undefined) store.set(agentMaxTurnsAtom, settings.agentMaxTurns)
      const currentCore = store.get(coreTargetsAtom)
      const sameCore = currentCore.currentId === coreTarget.currentId && currentCore.generation === coreTarget.generation
      const hydratedWorkspaces = store.get(coreCatalogCacheWorkspacesAtom)
      if (sameCore && (store.get(agentWorkspacesAtom) === workspaceSnapshot || store.get(agentWorkspacesAtom) === hydratedWorkspaces)) {
        store.set(agentWorkspacesAtom, workspaces)
        store.set(coreCatalogCacheWorkspacesAtom, null)
      }
      if (sameCore && !settings.coreTabStates && store.get(currentAgentWorkspaceIdAtom) === workspaceId) {
        const currentWorkspaces = store.get(agentWorkspacesAtom)
        const saved = currentWorkspaces.find((workspace) => workspace.id === settings.agentWorkspaceId)
        store.set(currentAgentWorkspaceIdAtom, saved && isAgentWorkspaceVisible(saved)
          ? saved.id : getVisibleAgentWorkspaces(currentWorkspaces)[0]?.id ?? null)
      }
      settingsLoaded = true
      loadFailures = 0
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
      reconcile()
    }).catch((error: unknown) => {
      if (!active || request !== generation) return
      deps.onFailure(error)
      store.set(agentSettingsReadyAtom, true)
      // Core 瞬时未就绪时，列表加载失败不能等用户重启；退避重试保证目录恢复后能自愈。
      if (loadFailures < 3) {
        loadFailures += 1
        retryTimer = setTimeout(load, 1_500 * loadFailures)
      }
    })
  }
  subscriptions.push(store.sub(authStatusAtom, load))
  // 本机 Core 断线重连/切换目标后重新读取目录；目标或就绪状态变化才刷新。
  subscriptions.push(store.sub(coreTargetsAtom, () => {
    const target = store.get(coreTargetsAtom)
    const nextKey = `${target.currentId}:${target.generation}:${coreTargetReady(target) ? 'ready' : 'wait'}`
    if (nextKey === coreTargetKey) return
    coreTargetKey = nextKey
    loadFailures = 0
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
    load()
  }))
  load()
  return () => {
    active = false
    generation += 1
    if (retryTimer) clearTimeout(retryTimer)
    subscriptions.forEach((unsubscribe) => unsubscribe())
  }
}
