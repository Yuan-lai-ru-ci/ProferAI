/** 新typed入口独立于旧SEND返回形状；仅实际装配后广告相应能力。 */
export const CORE_CHAT_REQUEST_OPERATIONS = {
  SUBMIT: 'chat:submit-request',
  STATUS: 'chat:request-status',
} as const

export const CORE_CHAT_REQUESTS_CAPABILITY = 'chat.requests.v1' as const

/** Core Chat 工具：列出/选择需要 chat.tools.v1，写入开关需要 chat.tools.configure.v1。 */
export const CORE_CHAT_TOOLS_CAPABILITY = 'chat.tools.v1' as const
export const CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY = 'chat.tools.configure.v1' as const
/** 凭据写入与连接测试：只有持有该能力的 Core 才允许桌面写入 API Key。 */
export const CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY = 'chat.tools.credentials.v1' as const
export const CORE_CHAT_TOOL_OPERATIONS = {
  LIST: 'chat_tools_list',
  UPDATE_STATE: 'chat_tools_update_state',
  UPDATE_CREDENTIALS: 'chat_tools_update_credentials',
  TEST: 'chat_tools_test',
} as const

/** 凭据类操作只在 owner 连接上放行；配对连接不得改写 Core 的搜索凭据。 */
export const CORE_CHAT_TOOL_CREDENTIAL_OPERATIONS: ReadonlySet<string> = new Set([
  CORE_CHAT_TOOL_OPERATIONS.UPDATE_CREDENTIALS,
  CORE_CHAT_TOOL_OPERATIONS.TEST,
])

/** Optional Core Chat features are advertised only when the implementation is installed. */
export const CORE_CHAT_FEATURE_CAPABILITIES = {
  tools: CORE_CHAT_TOOLS_CAPABILITY,
  plugins: 'chat.plugins',
} as const

export function supportsCoreChatFeature(capabilities: readonly string[] | undefined, feature: keyof typeof CORE_CHAT_FEATURE_CAPABILITIES): boolean {
  return capabilities?.includes(CORE_CHAT_FEATURE_CAPABILITIES[feature]) ?? false
}

export interface CoreChatPublicErrorV1 {
  version: 1
  code: 'INVALID_CHAT_REQUEST' | 'CHAT_REQUEST_UNAVAILABLE'
  message: string
  /** 仅HTTP边界受理前校验可判rejected；进入操作后错误统一保守unknown。 */
  disposition: 'rejected' | 'unknown'
}

/** Core Chat持久请求的公开投影；不公开WAL、指纹、正文或文件身份。 */
export interface CoreChatAdmissionV1 {
  version: 1
  accepted: true
  conversationId: string
  runId: string
  acceptedAt: number
  userMessageId?: string
}

export interface CoreChatRequestStatusInput {
  conversationId: string
  runId: string
}

export interface CoreChatRequestStatusFound {
  version: 1
  found: true
  conversationId: string
  runId: string
  acceptedAt: number
  userMessageId?: string
  /** True only when Core has evidence that the user node was committed. */
  userMessageSaved?: boolean
  /** pending包含prepared/branch_committed/running，不证明提供方已开始。 */
  state: 'pending' | 'completed' | 'stopped' | 'failed' | 'interrupted'
  /** 只表示当前Core仍持有同run的执行/排空记录。 */
  live: boolean
  messageId?: string
  errorCode?: string
  finishedAt?: number
  /** 公开快照的相等性标识，不是时间顺序或写入CAS。 */
  revision: string
}

export interface CoreChatRequestStatusMissing {
  version: 1
  found: false
  conversationId: string
  runId: string
}

export type CoreChatRequestStatusV1 = CoreChatRequestStatusFound | CoreChatRequestStatusMissing
