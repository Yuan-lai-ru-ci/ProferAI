export interface CoreNativeSnapshot {
  sessionId: string
  revision: string
  metadataRevision: number
  unchanged: boolean
  meta?: import('@profer/shared').AgentSessionMeta
  messages?: import('@profer/shared').SDKMessage[]
}
