import { BrowserWindow, screen, systemPreferences } from 'electron'

/**
 * macOS 27 起 `performWindowDragWithEvent:` 出现回归：自绘标题栏（Electron/Chromium）
 * 按住标题栏拖动经常完全不响应，Apple 已记录为 FB25207761，27.2 只修了一部分，
 * 27.3 上仍能复现。这里不依赖系统拖动会话，改为按光标位移直接 setPosition。
 *
 * 只在拖动期间以 16ms 轮询光标，mouseup 立即停止，不常驻。
 */

interface DragSession {
  winId: number
  startCursor: { x: number; y: number }
  startWindow: [number, number]
}

interface TitleBarDoubleClickWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  isMaximized(): boolean
  maximize(): void
  unmaximize(): void
  minimize(): void
}

const TICK_MS = 16

let session: DragSession | null = null
let timer: NodeJS.Timeout | null = null

export function performTitleBarDoubleClick(
  win: TitleBarDoubleClickWindow,
  platform: NodeJS.Platform = process.platform,
  action?: string,
): void {
  if (!win || win.isDestroyed()) return
  if (platform !== 'darwin') {
    win.isMaximized() ? win.unmaximize() : win.maximize()
    return
  }
  const resolvedAction = action ?? (
    typeof systemPreferences.getUserDefault === 'function'
      ? systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string')
      : 'Maximize'
  )
  if (resolvedAction === 'None') return
  if (resolvedAction === 'Minimize') {
    win.minimize()
    return
  }
  // macOS 默认 AppleActionOnDoubleClick 为空、'Maximize' 或 'Fill'，均对应缩放/填满而非原生全屏。
  if (win.isFullScreen()) return
  win.isMaximized() ? win.unmaximize() : win.maximize()
}

export function startWindowDrag(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return
  if (!win || win.isDestroyed()) return
  stopWindowDrag()
  const [x = 0, y = 0] = win.getPosition()
  session = { winId: win.id, startCursor: screen.getCursorScreenPoint(), startWindow: [x, y] }
  timer = setInterval(() => {
    if (!session) return
    if (win.isDestroyed()) {
      stopWindowDrag()
      return
    }
    const point = screen.getCursorScreenPoint()
    const nextX = session.startWindow[0] + (point.x - session.startCursor.x)
    const nextY = session.startWindow[1] + (point.y - session.startCursor.y)
    win.setPosition(Math.round(nextX), Math.round(nextY))
  }, TICK_MS)
}

export function stopWindowDrag(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  session = null
}

export function isWindowDragActive(): boolean {
  return session !== null
}
