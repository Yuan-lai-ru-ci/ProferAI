import { captureCoreMaintenanceScope } from './core-maintenance-scope'
import type { ExportOptions, ExportOptionsV2, ConfirmImportOptions, ConfirmImportOptionsV2 } from './migration-service'
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getCurrentCoreTargetId } from './core-target-service'

// S0 没有 Core 归档迁移 API；连接状态/能力声明不能授权改用桌面业务数据。
function assertDesktopMigration(): void {
  if (getCurrentCoreTargetId() !== 'local' || localCoreOwnsBusinessData()) {
    throw new Error('当前 Core 尚不支持归档迁移；不会读取或写入本机业务数据')
  }
}

/** 进度事件与窗口解耦：窗口已关闭时静默放弃。 */
function forwardProgress(event: IpcMainInvokeEvent, taskId: unknown, progress: unknown): void {
  try {
    if (event.sender.isDestroyed()) return
    event.sender.send('migration:progress', { taskId, ...(progress as Record<string, unknown>) })
  } catch {
    // 窗口关闭/渲染进程崩溃时忽略
  }
}

/** 正在进行的导出任务：taskId → AbortController，供用户取消。 */
const exportControllers = new Map<string, AbortController>()

export function registerMigrationIpc(): void {
  ipcMain.handle('migration:getExportPreview', async (_, ...rawArgs: unknown[]) => {
    const { args: [workspaceId], assertCurrent } = captureCoreMaintenanceScope<[string]>(rawArgs)
    assertDesktopMigration()
    const { getExportPreview } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    return getExportPreview(workspaceId)
  })
  ipcMain.handle('migration:getShareExportPreview', async (_, ...rawArgs: unknown[]) => {
    const { assertCurrent } = captureCoreMaintenanceScope(rawArgs)
    assertDesktopMigration()
    const { getShareExportPreview } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    return getShareExportPreview()
  })
  ipcMain.handle('migration:inspectImportFile', async (_, ...rawArgs: unknown[]) => {
    const { args: [filePath], assertCurrent } = captureCoreMaintenanceScope<[string]>(rawArgs)
    assertDesktopMigration()
    const { inspectImportFile } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    return inspectImportFile(filePath)
  })
  ipcMain.handle('migration:export', async (event, ...rawArgs: unknown[]) => {
    const { args: [options], assertCurrent } = captureCoreMaintenanceScope<[ExportOptions & { taskId?: unknown }]>(rawArgs)
    assertDesktopMigration()
    const { exportData } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    const { taskId, ...rest } = options ?? {}
    return exportData({
      ...rest,
      onProgress: (progress) => forwardProgress(event, taskId, progress),
    })
  })
  ipcMain.handle('migration:exportV2', async (event, ...rawArgs: unknown[]) => {
    const { args: [options], assertCurrent } = captureCoreMaintenanceScope<[ExportOptionsV2 & { taskId?: unknown }]>(rawArgs)
    assertDesktopMigration()
    const { exportDataV2 } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    const { taskId: rawTaskId, ...rest } = options ?? {}
    const taskId = typeof rawTaskId === 'string' && rawTaskId ? rawTaskId : null
    const controller = taskId ? new AbortController() : null
    if (controller && taskId) exportControllers.set(taskId, controller)
    try {
      return await exportDataV2({
        ...rest,
        signal: controller?.signal,
        onProgress: (progress) => forwardProgress(event, taskId, progress),
      })
    } finally {
      if (taskId) exportControllers.delete(taskId)
    }
  })
  ipcMain.handle('migration:cancelExport', (_, ...rawArgs: unknown[]) => {
    const { args: [taskId] } = captureCoreMaintenanceScope<[unknown]>(rawArgs)
    assertDesktopMigration()
    if (typeof taskId !== 'string') return false
    const controller = exportControllers.get(taskId)
    if (!controller) return false
    controller.abort()
    return true
  })
  ipcMain.handle('migration:parseImportFile', async (_, ...rawArgs: unknown[]) => {
    const { args: [filePath, passphrase], assertCurrent } = captureCoreMaintenanceScope<[string, string?]>(rawArgs)
    assertDesktopMigration()
    const { parseImportFile } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    return parseImportFile(filePath, passphrase)
  })
  ipcMain.handle('migration:confirmImport', async (_, ...rawArgs: unknown[]) => {
    const { args: [options], assertCurrent } = captureCoreMaintenanceScope<[ConfirmImportOptions | ConfirmImportOptionsV2]>(rawArgs)
    assertDesktopMigration()
    const { confirmImport } = await import('./migration-service')
    // lazy import 等待后先核对来源代次，再判断业务所有权。
    assertCurrent()
    assertDesktopMigration()
    return confirmImport(options)
  })
  ipcMain.handle('migration:openFileDialog', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择迁移文件',
      filters: [
        { name: 'Profer 迁移文件', extensions: ['profer-backup', 'profer-share'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    })
    return result.canceled ? null : result.filePaths[0]
  })
  ipcMain.handle('migration:saveFileDialog', async (_, mode: string) => {
    const ext = mode === 'personal' ? 'profer-backup' : 'profer-share'
    const defaultName = `profer-migration-${new Date().toISOString().slice(0, 10)}.${ext}`
    const result = await dialog.showSaveDialog({
      title: '保存迁移文件',
      defaultPath: defaultName,
      filters: [{ name: mode === 'personal' ? 'Profer 个人备份' : 'Profer 分享包', extensions: [ext] }],
    })
    return result.canceled ? null : result.filePath
  })
}
