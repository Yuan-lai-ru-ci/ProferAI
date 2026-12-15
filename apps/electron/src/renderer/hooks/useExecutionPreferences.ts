import { useEffect, useMemo, useReducer, useState } from 'react'
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { isChannelEnabledForRuntime, resolveExecutionPreferences, type AgentRuntime, type Channel, type ExecutionModelRoute, type WorkspaceExecutionPreferences } from '@profer/shared'
import { executionScopeAtom, executionStateAtom, loadExecutionAtom } from '@/atoms/execution-preferences'
import { channelsAtom, channelsLoadedAtom } from '@/atoms/chat-atoms'
import { coreChannelsAtom, coreChannelsLoadedAtom, coreTargetsAtom, coreCatalogRevisionAtom, ownsCoreChat } from '@/atoms/core-target-atoms'
import { authStatusAtom } from '@/atoms/identity-atoms'
import { isOfficialChannel } from '@/lib/channel-model-groups'

const catalogAtom = atom(get => {
  const target = get(coreTargetsAtom)
  if (ownsCoreChat(target)) {
    const loaded = get(coreChannelsLoadedAtom)
    return loaded?.targetId === target.currentId && loaded.generation === target.generation ? get(coreChannelsAtom) : undefined
  }
  if (!get(channelsLoadedAtom)) return undefined
  return get(authStatusAtom).isLoggedIn ? get(channelsAtom) : get(channelsAtom).filter(channel => !isOfficialChannel(channel))
})

export function useExecutionPreferences(workspace?: WorkspaceExecutionPreferences, enabled = true) {
  const scope = useAtomValue(executionScopeAtom)
  const state = useAtomValue(executionStateAtom)
  const load = useSetAtom(loadExecutionAtom)
  const channels = useAtomValue(catalogAtom)
  const store = useStore()
  const catalogRevision = useAtomValue(coreCatalogRevisionAtom)
  useEffect(() => { if (enabled) void load() }, [enabled, load, scope, catalogRevision])
  const [catalogError, setCatalogError] = useState(false)
  const [revision, refresh] = useReducer(n => n + 1, 0)
  useEffect(() => {
    const target = store.get(coreTargetsAtom)
    if (!enabled || channels || !ownsCoreChat(target)) return
    let active = true
    setCatalogError(false)
    void window.electronAPI.listCoreChannels().then(items => {
      if (!active || store.get(executionScopeAtom) !== scope) return
      store.set(coreChannelsAtom, items.map(item => ({ ...item, apiKey: '', baseUrl: item.baseUrl ?? '', models: item.models ?? [], enabled: item.enabled !== false, createdAt: 0, updatedAt: 0 } as Channel)))
      store.set(coreChannelsLoadedAtom, { targetId: target.currentId, generation: target.generation })
    }).catch(() => { if (active) setCatalogError(true) })
    return () => { active = false }
  }, [scope, store, channels, revision, enabled])

  const snapshot = state?.snapshot
  const preferences = useMemo(() => snapshot && resolveExecutionPreferences(snapshot.preferences, workspace), [snapshot, workspace])
  const available = (route: ExecutionModelRoute, runtime: AgentRuntime) => channels?.some(channel =>
    channel.id === route.channelId && isChannelEnabledForRuntime(channel, runtime)
    && channel.models.some(model => model.enabled && model.id === route.modelId))
  return { scope, snapshot, preferences, channels, available, catalogError, refresh,
    error: state?.error ?? (catalogError && !channels ? '读取模型目录失败' : undefined),
    retry: () => { refresh(); return load(true) } }
}
