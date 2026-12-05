/**
 * Agent 图片输出工具契约 —— 唯一实现在 `@profer/shared`，桌面与 Core 共用。
 * 保留本模块路径供既有调用点使用。
 */
export {
  SEND_LOCAL_IMAGE_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  AGENT_IMAGE_OUTPUT_TEXT_RULE,
  AGENT_CONTEXT_IMAGE_TEXT_RULE,
  SEND_LOCAL_IMAGE_TOOL_DESCRIPTION,
  formatSendLocalImageToolResultText,
} from '@profer/shared'
