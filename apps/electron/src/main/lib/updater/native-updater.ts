/** 仅 macOS 安装时需要原生退出信号；检查、下载仍使用 electron-updater。 */
export function getNativeUpdater(): Electron.AutoUpdater {
  return (require('electron') as typeof import('electron')).autoUpdater
}
