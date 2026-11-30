/**
 * 预览扩展名集合 —— **从 `@profer/shared` 的能力表派生**，不再本地维护。
 *
 * 唯一真源是 `packages/shared/src/preview/catalog.ts`；新增格式请改那张表。
 * 历史上这里与 ofv-extensions / DiffTabContent / preview-inspection 各自维护过一整组
 * 平行清单（同一个 .doc 在不同入口得到不同答案），收敛后其余集合已无消费者、随之删除；
 * 仅保留仍被 `PreviewTabContent` 使用的静态图清单。
 */
import { previewExtensionsWhere, type PreviewCapability } from '@profer/shared'

/** 静态图：Chromium `<img>` 能直接解码的位图，走面板内自渲染（平滑缩放）。 */
export const IMAGE_PREVIEW_EXTS: ReadonlySet<string> = previewExtensionsWhere(
  (capability: PreviewCapability) => capability.human === 'image',
)
