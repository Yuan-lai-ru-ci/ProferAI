/**
 * Agent 本地图片输出 —— Electron 适配层。
 *
 * 实现已下沉到 `@profer/agent-runtime`，与 Core 共用同一套路径授权边界与写入布局。
 * 这里只保留原有模块路径，避免 20+ 调用点与既有 mock 断言改动。
 */
export {
  MAX_AGENT_IMAGE_OUTPUT_SIZE,
  detectAgentImage,
  readAuthorizedAgentImage,
  writeAgentImageOutput,
  sendAgentLocalImage,
} from '@profer/agent-runtime/image-output'
export type {
  AgentImageOutputContext,
  AgentImageMediaType,
  AgentImageOutputResult,
  AuthorizedAgentImage,
} from '@profer/agent-runtime/image-output'
