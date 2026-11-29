/**
 * 预览扩展名集合 —— **从 `@profer/shared` 的能力表派生**，不再本地维护。
 *
 * 历史教训：这里曾经是 8 份平行清单之一（另有 OFV 清单、DiffTabContent 的本地 Set、
 * file-path-chip、FilePreviewDialog、preview-inspection 的 kindFromPath、core 的 .pptx 硬编码，
 * 以及 chat 的附件白名单），同一个 `.doc` 在不同入口得到不同答案。
 *
 * 唯一真源是 `packages/shared/src/preview/catalog.ts`。
 * 新增格式请改那张表，**不要在这里加字符串**。
 */

import { previewExtensionsWhere, type PreviewCapability } from '@profer/shared'

/** Profer 现有链路明确不支持预览的格式（渲染面显示"不支持"）。 */
export const UNSUPPORTED_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.human === 'none',
)

/**
 * 其中「连当文本看都没有意义」的纯二进制 / 磁盘映像子集。
 *
 * 保留这份视图只为让调用方能给出比"不支持"更具体的解释（例如提示这是安装包/镜像）；
 * 判定本身仍来自能力表。
 */
const NON_PREVIEWABLE_BINARY = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.data', '.raw', '.pak',
  '.class', '.pyc', '.pyo', '.o', '.a', '.lib', '.obj',
  '.iso', '.dmg', '.pkg', '.msi', '.deb', '.rpm', '.apk', '.ipa',
])
export const NON_PREVIEWABLE_BINARY_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.human === 'none' && NON_PREVIEWABLE_BINARY.has(capability.ext),
)

/**
 * 静态图：Chromium `<img>` 能直接解码的位图，走面板内自渲染
 * （平滑缩放优于 OFV 的档位式 zoom）。解不了的 `.tif/.heic/.jxl` 在能力表里归 `ofv`。
 */
export const IMAGE_PREVIEW_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.human === 'image',
)

/**
 * 面板里**可直接编辑**的纯文本格式（`.md` 另有富文本编辑器，不在此列）。
 * 与 `DiffTabContent` 的 `isPlainTextEditable` 同源。
 */
export const EDITABLE_TEXT_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.editable === true,
)
