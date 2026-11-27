import * as React from 'react'
import type { AgentHistoryController, HistorySnapshot } from '@/lib/agent-history-controller'

export interface AgentHistoryContextValue extends HistorySnapshot {
  controller: AgentHistoryController
  policy: 'core' | 'legacy' | 'unavailable'
}
export const AgentHistoryContext = React.createContext<AgentHistoryContextValue | null>(null)
export const useAgentHistoryContext = () => React.useContext(AgentHistoryContext)
