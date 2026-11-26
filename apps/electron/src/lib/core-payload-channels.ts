import { AGENT_IPC_CHANNELS } from '@profer/shared'

/** Agent历史业务读取，不属于resources.manage或桌面维护权限。 */
export const CORE_PAYLOAD_CHANNELS: ReadonlySet<string> = new Set([
  AGENT_IPC_CHANNELS.GET_SDK_MESSAGES,
  AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD,
])
