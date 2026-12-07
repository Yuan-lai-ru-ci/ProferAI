import type { BaseWindow, BrowserWindow, MenuItemConstructorOptions, WebContents } from 'electron'

export interface DevToolsMenuContext {
  getFocusedContents(): WebContents | null
  getAllContents(): WebContents[]
  getAppWindows(): BrowserWindow[]
  getActivePage(owner: BrowserWindow): WebContents | null
}

/** 先解析 DevTools 的被检查目标，再沿 guest 宿主寻找已注册的应用窗口。 */
function resolveOwner(context: DevToolsMenuContext, menuWindow: BaseWindow | undefined): BrowserWindow | undefined {
  const windows = context.getAppWindows().filter(win => !win.isDestroyed() && !win.webContents.isDestroyed())
  let contents = context.getFocusedContents()
  if (!contents) return windows.find(win => win === menuWindow)
  const inspected = context.getAllContents().find(candidate => !candidate.isDestroyed() && candidate.devToolsWebContents === contents)
  contents = inspected ?? contents
  while (contents && !contents.isDestroyed()) {
    const owner = windows.find(win => win.webContents === contents)
    if (owner) return owner
    contents = contents.hostWebContents
  }
  // 未知窗口不能借用 primary 或最近活动窗口，以免检查另一个应用界面。
  return undefined
}

export function createDevToolsMenuItems(
  context: DevToolsMenuContext,
  platform: NodeJS.Platform = process.platform,
): MenuItemConstructorOptions[] {
  return [
    {
      label: 'Profer 开发者工具',
      accelerator: platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I',
      click: (_item, window) => {
        resolveOwner(context, window)?.webContents.toggleDevTools()
      },
    },
    {
      label: '当前网页开发者工具',
      click: (_item, window) => {
        const owner = resolveOwner(context, window)
        if (!owner) return
        const page = context.getActivePage(owner)
        if (page && !page.isDestroyed()) page.toggleDevTools()
      },
    },
  ]
}
