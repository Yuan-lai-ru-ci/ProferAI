import { captureCoreMaintenanceScope } from './core-maintenance-scope'
import { captureCoreDomainRoute } from './core-domain-routing'
import { ipcMain } from 'electron'
import type { SDKMessage } from '@profer/shared'
import { STORAGE_IPC_CHANNELS } from '../../types'
import { getSettings } from './settings-service'
import { calculateStorageStats, cleanupStorage, cleanupTempFiles, type CleanupOptions } from './storage-service'
import { compactAgentSessionStorage, previewAgentSessionCompaction } from './agent-session-compaction'
import { autoArchiveAgentSessions, cleanupStaleAttachedPaths, DEFAULT_ARCHIVE_KEEP_PER_WORKSPACE, resolveMessageBlobs } from './agent-session-manager'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getCurrentCoreTargetId } from './core-target-service'
import { autoArchiveConversations } from './conversation-manager'
import { cleanupStaleWorkspaceAttachedPaths } from './agent-workspace-manager'
import { isMainAppWindowSender } from './main-app-windows'

// 所有权与连接状态无关；只有真正属于桌面的数据才走 legacy manager。
function desktopStorageAvailable(): boolean {
  return getCurrentCoreTargetId() === 'local' && !localCoreOwnsBusinessData()
}

function assertDesktopStorage(operation: string): void {
  if (!desktopStorageAvailable()) throw new Error(`当前 Core 尚不支持存储操作：${operation}；不会回退本机`)
}

export function registerStorageIpc(): void {
  const coreMaintenance = {
    'core-domain:storage-gc-preview': 'storageGcPreview',
    'core-domain:storage-gc-prepare': 'storageGcPrepareDeletedChats',
    'core-domain:storage-gc-quarantine': 'storageGcQuarantine',
    'core-domain:storage-gc-purge': 'storageGcPurge',
  } as const
  for (const [channel, operation] of Object.entries(coreMaintenance)) {
    ipcMain.handle(channel, async (event, ...rawArgs: unknown[]) => {
      if (event.sender.isDestroyed() || !isMainAppWindowSender(event.sender)) throw new Error('当前窗口不能执行 Core 维护操作')
      const route = captureCoreDomainRoute(rawArgs)
      if (!route) throw new Error('当前数据由桌面旧版存储管理，不能执行 Core 维护操作')
      return route.dispatch(operation, route.args)
    })
  }
  const runAutoArchive = (): void => {
    if (!desktopStorageAvailable()) return
    try {
      const settings = getSettings()
      const days = settings.archiveAfterDays ?? 7
      const keepRecent = settings.archiveKeepRecentPerWorkspace ?? DEFAULT_ARCHIVE_KEEP_PER_WORKSPACE
      if (days > 0) {
        const archivedChats = autoArchiveConversations(days)
        const archivedSessions = autoArchiveAgentSessions(days, keepRecent)
        if (archivedChats + archivedSessions > 0) {
          console.log(`[自动归档] 已归档 ${archivedChats} 个对话, ${archivedSessions} 个 Agent 会话`)
        }
      }
    } catch (error) {
      console.error('[自动归档] 自动归档失败:', error)
    }
  }

  runAutoArchive()
  setInterval(runAutoArchive, 24 * 60 * 60 * 1000)

  if (desktopStorageAvailable()) {
    try {
      cleanupStaleAttachedPaths()
      cleanupStaleWorkspaceAttachedPaths()
    } catch (error) {
      console.error('[启动清理] 清理失效附加路径失败:', error)
    }
  }

  ipcMain.handle(STORAGE_IPC_CHANNELS.GET_STATS, async (_, ...rawArgs: unknown[]) => {
    const route = captureCoreDomainRoute(rawArgs)
    if (route) return route.dispatch('storageOverview', [])
    assertDesktopStorage(STORAGE_IPC_CHANNELS.GET_STATS)
    return calculateStorageStats()
  })
  ipcMain.handle(STORAGE_IPC_CHANNELS.CLEANUP, async (_, ...rawArgs: unknown[]) => {
    const { args: [options] } = captureCoreMaintenanceScope<[CleanupOptions]>(rawArgs)
    assertDesktopStorage(STORAGE_IPC_CHANNELS.CLEANUP)
    return cleanupStorage(options)
  })
  ipcMain.handle(STORAGE_IPC_CHANNELS.CLEANUP_TEMP, async (_, ...rawArgs: unknown[]) => {
    captureCoreMaintenanceScope(rawArgs)
    assertDesktopStorage(STORAGE_IPC_CHANNELS.CLEANUP_TEMP)
    return cleanupTempFiles()
  })
  ipcMain.handle(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_PREVIEW, async (_, ...rawArgs: unknown[]) => {
    const route = captureCoreDomainRoute(rawArgs)
    if (route) return route.dispatch('storageCompactionPreview', [])
    assertDesktopStorage(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_PREVIEW)
    return previewAgentSessionCompaction()
  })
  ipcMain.handle(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_APPLY, async (_, ...rawArgs: unknown[]) => {
    const route = captureCoreDomainRoute(rawArgs)
    if (route) return route.dispatch('storageCompactionApply', [])
    assertDesktopStorage(STORAGE_IPC_CHANNELS.SESSION_COMPACTION_APPLY)
    return compactAgentSessionStorage()
  })
  ipcMain.handle(STORAGE_IPC_CHANNELS.SESSION_RESOLVE_BLOBS, async (_, ...rawArgs: unknown[]) => {
    const { args: [message] } = captureCoreMaintenanceScope<[SDKMessage]>(rawArgs)
    assertDesktopStorage(STORAGE_IPC_CHANNELS.SESSION_RESOLVE_BLOBS)
    return resolveMessageBlobs(message)
  })

  const runStartupCleanup = async (): Promise<void> => {
    if (!desktopStorageAvailable()) return
    try {
      const settings = getSettings()
      if (settings.autoCleanupTempOnStart !== false) {
        const result = await cleanupTempFiles()
        if (result.freedBytes > 0) {
          console.log(`[存储清理] 启动时清理了 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 临时文件`)
        }
      }
      // 临时清理 await 期间目标/所有权可能改变，继续归档删除前复查。
      if (!desktopStorageAvailable()) return
      const archiveDays = settings.autoCleanupArchivedDays ?? 0
      if (archiveDays > 0) {
        const result = await cleanupStorage({
          categories: ['agent-sessions', 'sdk-config'],
          orphansOnly: false,
          archivedBeforeDays: archiveDays,
        })
        if (result.freedBytes > 0) {
          console.log(`[存储清理] 启动时清理了 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 归档数据`)
        }
      }
    } catch (error) {
      console.error('[存储清理] 启动时清理失败:', error)
    }
  }
  void runStartupCleanup()
}
