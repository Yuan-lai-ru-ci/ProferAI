import type { SDKMessage } from './types/agent'
import type { SessionPayloadIssue } from './constants/session-storage'

/** before 是排他游标；每页 startIndex 包含、endIndex 排他。turns 与 tail 二选一。 */
export interface CoreMessagePageInput { tail?: number; turns?: number; before?: number }
export interface CoreMessagePage {
  messages: SDKMessage[]
  /** 与messages等长、严格递增的绝对raw槽位索引，均在[startIndex,endIndex)；旧Core可省略，不能由issues数量推断。 */
  messageIndexes?: number[]
  total: number
  startIndex: number
  endIndex: number
  hasMore: boolean
  /** 原始存储字节和所属根的修订号；不能用于 native mutation CAS。 */
  revision: string
  issues: Array<SessionPayloadIssue & { index: number }>
}
/** blob 身份只由服务端权威消息定位，不接收 hash/path/ref。 */
export interface CoreMessagePayloadInput { messageUuid: string; expectedRevision: string }
export interface CoreMessagePayload {
  message: SDKMessage
  revision: string
  issues: readonly SessionPayloadIssue[]
}
