import * as React from 'react'
import { useStore, useAtomValue } from 'jotai'
import { agentMessageRefreshAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { createAgentHistoryController } from '@/lib/agent-history-controller'
import type { AgentHistoryContextValue } from './agent-history-context'

export function useAgentPayloadHistory(sessionId: string, workspaceId: string | null, pageSize = 60): AgentHistoryContextValue {
  const store = useStore()
  const target = useAtomValue(coreTargetsAtom)
  const refresh = useAtomValue(agentMessageRefreshAtom).get(sessionId) ?? 0
  const controller = React.useMemo(() => createAgentHistoryController({ store, sessionId, workspaceId, pageSize,
    readPage: (id, options) => window.electronAPI.getAgentSessionSDKMessages(id, options),
    resolvePayload: (id, input) => window.electronAPI.resolveAgentSessionMessagePayload(id, input),
    readLegacyPayload: message => window.electronAPI.resolveSessionMessageBlobs(message),
    alignRefreshToUserTurn: true,
    legacyHasMore: id => (window.electronAPI as unknown as { getSdkMessagesHasMore?: (id: string) => boolean }).getSdkMessagesHasMore?.(id) ?? false,
  }), [store, sessionId, workspaceId, pageSize])
  const [, rerender] = React.useReducer((value: number) => value + 1, 0)
  React.useEffect(() => {
    controller.connect()
    const unsubscribe = controller.subscribe(() => rerender())
    return () => { unsubscribe(); controller.dispose() }
  }, [controller])
  const selected = target.targets.find(item => item.id === target.currentId)
  const route = JSON.stringify([target.currentId, target.generation, selected?.coreId, selected?.executionOwner, selected?.status])
  // Core 断线期间不发历史读取：控制器会直接报「当前 Core 未连接」，
  // 而重连后 route 会再变一次，届时的 refresh 才是有意义的原地重读。
  const refreshable = selected?.status === 'connected' || selected?.executionOwner === 'legacy'
  React.useEffect(() => { if (refreshable) void controller.refresh() }, [controller, refresh, route, refreshable])
  const snapshot = controller.getSnapshot()
  return { ...snapshot, controller, policy: snapshot.entry?.scope.owner ?? 'unavailable' }
}
