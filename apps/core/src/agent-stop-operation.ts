import type { CoreAgentRuntime } from './runtime'

/** Both transports select the same exact run, before any cascading work can yield. */
export async function stopCoreAgent(runtime: CoreAgentRuntime, sessionId: string, runId?: string): Promise<{ sessionId: string; stopped: boolean }> {
  if (!sessionId || !runtime.sessions.getMeta(sessionId) || runtime.deletions.isDeleting(sessionId)) throw new Error('SESSION_NOT_FOUND')
  const goal = runtime.goals.list(sessionId).find(item => ['active', 'stopping'].includes(item.status))
  const matchedGoal = goal && (runId === undefined || goal.activeRunId === runId)
  const stop = runtime.coordinator.captureStop(sessionId, runId)
  if (!stop && !matchedGoal) return { sessionId, stopped: false }
  // Mark the parent and capture child owners before yielding, but never select a parent after this.
  const children = runtime.stopDelegationsForParent(sessionId)
  const pause = matchedGoal && runtime.goals.pauseSessionForInterrupt(sessionId)
  const [outcome] = await Promise.all([stop?.(), pause, children])
  return { sessionId, stopped: outcome === 'stopped' || (!stop && !!matchedGoal) }
}
