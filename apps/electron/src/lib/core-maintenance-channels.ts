import { STORAGE_IPC_CHANNELS, USER_PROFILE_IPC_CHANNELS } from '../types'

/** 业务维护通道；文件对话框、宿主解压临时目录清理不属于 Core 业务。 */
export const CORE_MAINTENANCE_CHANNELS: ReadonlySet<string> = new Set([
  ...Object.values(STORAGE_IPC_CHANNELS),
  // 档案访问密码：需要随当前 Core 目标附加 scope，但不属于资源/域操作目录。
  USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, USER_PROFILE_IPC_CHANNELS.UNLOCK,
  'core-domain:storage-gc-preview', 'core-domain:storage-gc-prepare', 'core-domain:storage-gc-purge',
  'migration:getExportPreview', 'migration:getShareExportPreview', 'migration:inspectImportFile',
  'migration:export', 'migration:exportV2', 'migration:cancelExport',
  'migration:parseImportFile', 'migration:confirmImport',
])
