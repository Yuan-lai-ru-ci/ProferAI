/**
 * PPT 视觉计划与交付审计 —— Electron 适配层。
 *
 * 判定逻辑（门禁之外的逐页计划与验收规则）已收敛到 `@profer/shared`，与 Core 共用；
 * 这里只负责用 AdmZip 打开 PPTX，把条目名和文本交给共享实现。
 */
import AdmZip from 'adm-zip'
import { existsSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { auditPptDelivery as auditEntries, type PptDeliveryAudit, type PptVisualPlan } from '@profer/shared'

export { planPptVisuals, assertPptDeliveryAccepted } from '@profer/shared'
export type { PptHeroVisual, PptVisualPlanSlide, PptVisualPlan, PptDeliveryAuditSlide, PptDeliveryAudit } from '@profer/shared'

export function auditPptDelivery(filePath: string, visualPlan?: PptVisualPlan): PptDeliveryAudit {
  const resolved = resolve(filePath)
  if (extname(resolved).toLowerCase() !== '.pptx') throw new Error('仅支持审计 .pptx 文件')
  if (!existsSync(resolved)) throw new Error(`PPT 文件不存在: ${resolved}`)
  const zip = new AdmZip(resolved)
  return auditEntries({
    filePath: resolved,
    entryNames: zip.getEntries().map(entry => entry.entryName),
    readText: entryName => zip.readAsText(entryName),
  }, visualPlan)
}
