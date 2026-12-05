/**
 * 桌面操作（computer use）的设置页 IPC。
 *
 * 只提供两件事：读取真实授权状态、打开对应的系统设置面板。
 * 不开「测试执行」入口——真正验证能力应当走一次真实任务，而不是在设置页里点按钮。
 */
import { BrowserWindow, dialog, ipcMain, shell, systemPreferences, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron'
import { updateSettings } from './settings-service'
import { COMPUTER_IPC_CHANNELS, type ComputerPermissionKind, type ComputerStatus, type ComputerTestResult } from '../../types'
import { computerController } from './computer-controller'

const MAC_SETTINGS_PANE: Record<ComputerPermissionKind, string> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
}

function readStatus(): ComputerStatus {
  const availability = computerController.availability()
  const platform: ComputerStatus['platform'] =
    process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'other'
  const driverStatus = {
    driverAvailable: availability.available,
    driverPath: availability.path,
    driverPathSource: availability.source,
    driverReason: availability.reason,
  }
  if (platform !== 'darwin') {
    // Windows/Linux 没有对应的 TCC 授权门禁；驱动可用即视为就绪。
    return {
      platform,
      platformSupported: availability.available,
      permissionsRequired: false,
      ...driverStatus,
      accessibility: availability.available,
      screenRecording: availability.available,
      runtimeConnected: computerController.status().running,
    }
  }
  return {
    platform,
    platformSupported: true,
    permissionsRequired: true,
    ...driverStatus,
    // 只读查询，不触发系统提示；提示只在用户点「去开启」时发。
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screenRecording: systemPreferences.getMediaAccessStatus('screen') === 'granted',
    runtimeConnected: computerController.status().running,
  }
}

export function registerComputerIpc(assertSender?: (event: IpcMainInvokeEvent) => void): void {
  ipcMain.handle(COMPUTER_IPC_CHANNELS.STATUS, async (event): Promise<ComputerStatus> => {
    assertSender?.(event)
    return readStatus()
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.SELECT_DRIVER, async (event: IpcMainInvokeEvent) => {
    assertSender?.(event)
    const options: OpenDialogOptions = {
      title: '选择 Cua Driver',
      properties: process.platform === 'darwin' ? ['openDirectory'] : ['openFile', 'openDirectory'],
      filters: process.platform === 'darwin' ? [{ name: 'Cua Driver', extensions: ['app'] }] : undefined,
    }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const selected = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options)
    if (selected.canceled || selected.filePaths.length === 0) return { cancelled: true, status: readStatus() }
    const path = computerController.validateDriverSelection(selected.filePaths[0]!)
    updateSettings({ computerDriverPath: path })
    await computerController.stop()
    return { cancelled: false, status: readStatus() }
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.RESET_DRIVER, async (event: IpcMainInvokeEvent) => {
    assertSender?.(event)
    updateSettings({ computerDriverPath: undefined })
    await computerController.stop()
    return readStatus()
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.RESET_SETUP, async (event: IpcMainInvokeEvent) => {
    assertSender?.(event)
    updateSettings({ computerUseEnabled: false, computerDriverPath: undefined })
    await computerController.stop()
    return { status: readStatus(), clearedDriverPath: true }
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.TEST, async (event: IpcMainInvokeEvent): Promise<ComputerTestResult> => {
    assertSender?.(event)
    try {
      const result = await computerController.testConnection()
      const text = result.content.find(block => block.type === 'text')?.text ?? ''
      const count = text.match(/(\d+)\s*app/i)?.[1]
      return { ok: true, message: count ? `连接正常，识别到 ${count} 个应用` : '连接正常' }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '测试失败' }
    }
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.DISCONNECT, async (event: IpcMainInvokeEvent): Promise<boolean> => {
    assertSender?.(event)
    const wasConnected = computerController.status().running
    await computerController.stop()
    return wasConnected
  })

  ipcMain.handle(COMPUTER_IPC_CHANNELS.OPEN_SETTINGS, async (event: IpcMainInvokeEvent, kind: ComputerPermissionKind): Promise<void> => {
    assertSender?.(event)
    if (process.platform !== 'darwin') return
    if (kind === 'accessibility') {
      // 这个调用会弹出「Profer 想要控制这台电脑」并打开面板；返回值是当前瞬时状态。
      systemPreferences.isTrustedAccessibilityClient(true)
      return
    }
    await shell.openExternal(MAC_SETTINGS_PANE['screen-recording'])
  })
}
