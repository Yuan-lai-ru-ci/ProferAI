import { STORAGE_IPC_CHANNELS } from '../types'

/** 业务维护通道；文件对话框、宿主解压临时目录清理不属于 Core 业务。 */
export const CORE_MAINTENANCE_CHANNELS: ReadonlySet<string> = new Set([
  ...Object.values(STORAGE_IPC_CHANNELS),
  'core-domain:storage-gc-preview', 'core-domain:storage-gc-prepare', 'core-domain:storage-gc-purge',
  'migration:getExportPreview', 'migration:getShareExportPreview', 'migration:inspectImportFile',
  'migration:export', 'migration:exportV2', 'migration:cancelExport',
  'migration:parseImportFile', 'migration:confirmImport',
])
