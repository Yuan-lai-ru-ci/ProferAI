import { useAgentPayloadHistory } from './use-agent-payload-history'
import { AgentHistoryContext } from './agent-history-context'
import * as React from 'react'
import { useAtomValue } from 'jotai'
import { ChevronDown, ChevronRight, ExternalLink, GitBranch } from 'lucide-react'
import type { SDKMessage } from '@profer/shared'
import {
  agentSessionPathMapAtom,
  agentSessionStreamingStateAtomFamily,
  agentObservedActivityAtomFamily,
  agentSessionsAtom,
  liveMessagesAtomFamily,
} from '@/atoms/agent-atoms'
import { AgentSessionProvider } from '@/contexts/session-context'
import { useOpenSession } from '@/hooks/useOpenSession'
import { currentDelegationExecutions, type CurrentDelegationExecution } from '@/lib/current-delegation-projection'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { AgentMessages } from './AgentMessages'
import { DelegationRuntimeBar } from './DelegationRuntimeBar'
import { resolveDelegationRuntimeDisplay } from '@/domains/agent-runtime/delegation-runtime-display'

const HISTORY_PAGE_SIZE = 100

/** 子记录有自己的消息、游标和实时订阅；从不写入父会话消息或运行状态。 */
function ExecutionTranscript({ execution }: { execution: CurrentDelegationExecution }): React.ReactElement {
  const id = execution.executionSessionId
  const streamState = useAtomValue(agentSessionStreamingStateAtomFamily(id))
  const observed = useAtomValue(agentObservedActivityAtomFamily(id))
  const liveMessages = useAtomValue(liveMessagesAtomFamily(id))
  const paths = useAtomValue(agentSessionPathMapAtom)
  const history = useAgentPayloadHistory(id, execution.session?.workspaceId ?? null, HISTORY_PAGE_SIZE)
  const { messages, loaded, error } = history
  const [sessionPath, setSessionPath] = React.useState<string | null>(() => paths.get(id) ?? null)
  const cursor = history.entry?.kind === 'core'
    ? { startIndex: history.entry.window?.startIndex ?? 0, hasMore: history.entry.window?.hasMore ?? false }
    : history.entry?.history?.cursor ?? { startIndex: 0, hasMore: false }
  const loadingEarlier = history.loadingEarlier
  const loadEarlier = () => { void history.controller.loadEarlier() }
  React.useEffect(() => {
    const cached = paths.get(id)
    if (cached) { setSessionPath(cached); return }
    if (!execution.session?.workspaceId) return
    let active = true
    void window.electronAPI.getAgentSessionPath(execution.session.workspaceId, id)
      .then(path => { if (active) setSessionPath(path) })
      .catch(() => {})
    return () => { active = false }
  }, [id, execution.session?.workspaceId, paths])


  return (
    <AgentSessionProvider sessionId={id}>
    <AgentHistoryContext.Provider value={history}>
      <div className="flex h-[min(24rem,32vh)] min-h-0 flex-col" data-delegation-transcript-session={id}>
        {error && <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-destructive"><span className="min-w-0 flex-1 break-words">无法加载执行记录：{error}</span><button type="button" className="shrink-0 underline underline-offset-2" onClick={() => { void history.controller.refresh() }}>重试</button></div>}
        {!loaded && liveMessages.length === 0 && <div role="status" className="px-3 py-3 text-xs text-muted-foreground">正在加载执行记录…</div>}
        <AgentMessages sessionId={id} sessionModelId={execution.session?.modelId} agentRuntime={execution.session?.agentRuntime} messagesLoaded={loaded} persistedSDKMessages={messages} liveMessages={liveMessages} streaming={streamState?.running ?? false} observedActivity={observed} streamState={streamState} sessionPath={sessionPath} attachedDirs={execution.session?.attachedDirectories} stoppedByUser={execution.session?.stoppedByUser} onLoadEarlierHistory={cursor.hasMore ? loadEarlier : undefined} historyMoreAvailable={cursor.hasMore} historyLoadingEarlier={loadingEarlier} explorationEnabled={false} />
      </div>
    </AgentHistoryContext.Provider>
    </AgentSessionProvider>
  )
}

function ExecutionStatus({ execution }: { execution: CurrentDelegationExecution }): React.ReactElement {
  const stream = useAtomValue(agentSessionStreamingStateAtomFamily(execution.executionSessionId))
  const observed = useAtomValue(agentObservedActivityAtomFamily(execution.executionSessionId))
  const display = resolveDelegationRuntimeDisplay({
    observed,
    parentSessionId: execution.session?.parentSessionId ?? 'projection', sourceDelegationId: execution.taskId,
    delegationStatus: execution.status, liveRunning: stream?.running ?? false, liveStartedAt: stream?.startedAt,
    sessionUpdatedAt: execution.session?.updatedAt ?? execution.createdAt,
  })
  return <DelegationRuntimeBar display={display} />
}

/** 仅保留给测试/过渡调用方；父会话视图不再挂载这个展开面板。 */
export function CurrentDelegationPanel({ sessionId, messages }: { sessionId: string; messages: readonly SDKMessage[] }): React.ReactElement | null {
  const sessions = useAtomValue(agentSessionsAtom)
  const openSession = useOpenSession()
  const executions = React.useMemo(() => currentDelegationExecutions(sessionId, sessions, messages), [sessionId, sessions, messages])
  const [selectedId, setSelectedId] = React.useState<string>()
  const selected = executions.find(execution => execution.executionSessionId === selectedId)
  if (executions.length === 0) return null
  return <section className="min-h-0 shrink-0 rounded-xl bg-muted/35 mx-3 mb-2" aria-label="当前会话委派记录" data-current-delegation-parent={sessionId}>
    <div className="px-3 pt-2 text-[11px] font-medium text-muted-foreground">当前会话任务 · {executions.length}</div>
    <ScrollRegion className="max-h-28 overflow-y-auto px-3 py-1.5">{executions.map(execution => <div key={execution.executionSessionId} className="flex min-w-0 items-center gap-2" data-delegation-task-id={execution.taskId}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 text-left text-xs hover:text-primary" aria-expanded={execution.executionSessionId === selectedId} onClick={() => setSelectedId(execution.executionSessionId === selectedId ? undefined : execution.executionSessionId)}><GitBranch className="size-3 shrink-0 text-primary/70" /><span className="truncate">{execution.title}</span></button>
      <ExecutionStatus execution={execution} />
      <button type="button" className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground" aria-label={`打开完整执行会话：${execution.title}`} title="打开完整执行会话" onClick={() => openSession('agent', execution.executionSessionId, execution.title, sessionId)}><ExternalLink className="size-3.5" /></button>
    </div>)}</ScrollRegion>
    {selected && <div role="region" aria-label={`${selected.title}的执行记录`}><ExecutionTranscript key={selected.executionSessionId} execution={selected} /></div>}
  </section>
}
