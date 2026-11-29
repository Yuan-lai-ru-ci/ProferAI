/**
 * Open File Viewer（OFV）承担范围 —— **从 `@profer/shared` 的能力表派生**。
 *
 * 2026-11 起这份清单不再表达"注释里的承诺"，而是按**实际渲染行为**登记：
 * - 旧版 Office（`.doc/.xls/.ppt`）与长尾格式确实由 OFV 承接（`human === 'ofv'`）；
 * - `.psd/.ai/.zip/.mp4/.ttf/.wasm/.db` 这批历史上被并入 OFV、却被 `DiffTabContent`
 *   的 `isUnsupported` 短路抢先拦掉的格式，已在能力表里如实标为 `none`，
 *   不再对外宣称"交给 OFV"。
 *
 * 消费点：
 * - `components/diff/DiffTabContent.tsx`：`capability.human === 'ofv'` 时挂 `OfvPreview`；
 * - 浏览器列的独立 viewer 页（`viewer.html`）由 `browser-controller.previewOpen` 服务
 *   `BrowserPreviewOpen` 工具，**不是**文件预览入口（`openFileInBrowser` 在 renderer 已零调用）。
 */
import { previewExtensionsWhere, previewFileExtension, type PreviewCapability } from '@profer/shared'

/** 由 OFV 承接的扩展名（含点）。 */
export const OFV_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.ofvCapable,
)

/** 取小写扩展名（含点）；无扩展名返回空串 */
export function fileExtension(filePath: string): string {
  return previewFileExtension(filePath)
}

/** 这个文件是否应由 Open File Viewer 承担预览 */
export function isOfvBackedPath(filePath: string): boolean {
  return OFV_EXTS.has(fileExtension(filePath))
}
