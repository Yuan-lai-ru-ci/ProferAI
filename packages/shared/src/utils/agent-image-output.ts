/**
 * Agent 图片工具的唯一契约（桌面与 Core 共用）：工具名、描述、结果文案与正文展示规则。
 *
 * 两类图片工具的展示责任不同：
 * - `send_local_image` 是上下文/落盘工具：图片复制到会话输出目录并返回相对路径，不直接展示；用户可见图片由模型在正文用 Markdown 引用。
 * - `generate_image` 是交付工具：结果图由 Profer 直接展示，正文不要再重复引用。
 */

export const SEND_LOCAL_IMAGE_TOOL_NAME = 'send_local_image'
export const GENERATE_IMAGE_TOOL_NAME = 'generate_image'

/** generate_image 等交付型图片工具：结果图自动展示，正文不要重复引用。 */
export const AGENT_IMAGE_OUTPUT_TEXT_RULE =
  'Profer 会自动展示这张图；不要再用 Markdown 图片、file:// 链接、HTML img 标签或任何内部图片协议标记重复引用。'

/** send_local_image 的上下文规则：工具结果不展示，用户可见图片由正文 Markdown 负责。 */
export const AGENT_CONTEXT_IMAGE_TEXT_RULE =
  '工具结果不会展示给用户。需要让用户看到时，在回复正文用 Markdown 图片语法引用返回的相对路径，例如 ![说明](相对路径)；同一张图只展示一次。如需自己查看图片内容，可用 Read 读取该路径。'

export const SEND_LOCAL_IMAGE_TOOL_DESCRIPTION =
  'Stage an existing local PNG/JPEG/GIF/WebP into the current session output directory and return its relative path. The image is not shown to the user by this tool. Use it when you need a session-local copy of an image to reference later; to show the image, write Markdown image syntax with the returned relative path (e.g. ![caption](relativePath)); show each image once. To inspect the pixels yourself, read the returned path with the Read tool. Relative paths resolve from the session cwd; absolute paths must be inside the session cwd or an authorized attached directory. Does not generate or edit images.'

export function formatSendLocalImageToolResultText(relativePath: string): string {
  return `图片已加入当前轮上下文，不会展示给用户。相对路径：${relativePath}。${AGENT_CONTEXT_IMAGE_TEXT_RULE}`
}
