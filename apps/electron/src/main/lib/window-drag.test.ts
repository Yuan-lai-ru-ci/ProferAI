import { describe, expect, test } from 'bun:test'
import { performTitleBarDoubleClick } from './window-drag'

function createFakeWindow(options?: { destroyed?: boolean; fullScreen?: boolean; maximized?: boolean }) {
  const calls: string[] = []
  return {
    calls,
    isDestroyed: () => options?.destroyed ?? false,
    isFullScreen: () => options?.fullScreen ?? false,
    isMaximized: () => options?.maximized ?? false,
    maximize: () => { calls.push('maximize') },
    unmaximize: () => { calls.push('unmaximize') },
    minimize: () => { calls.push('minimize') },
  }
}

describe('performTitleBarDoubleClick', () => {
  test('macOS 默认/Maximize/Fill 执行缩放与还原，不切换全屏', () => {
    for (const action of ['', undefined, 'Maximize', 'Fill'] as const) {
      const normalWin = createFakeWindow({ maximized: false })
      performTitleBarDoubleClick(normalWin, 'darwin', action)
      expect(normalWin.calls).toEqual(['maximize'])

      const zoomedWin = createFakeWindow({ maximized: true })
      performTitleBarDoubleClick(zoomedWin, 'darwin', action)
      expect(zoomedWin.calls).toEqual(['unmaximize'])
    }
  })

  test('macOS 尊重 Minimize 与 None 系统设置', () => {
    const minWin = createFakeWindow()
    performTitleBarDoubleClick(minWin, 'darwin', 'Minimize')
    expect(minWin.calls).toEqual(['minimize'])

    const noneWin = createFakeWindow()
    performTitleBarDoubleClick(noneWin, 'darwin', 'None')
    expect(noneWin.calls).toEqual([])
  })

  test('macOS 全屏态和已销毁窗口不触发动作', () => {
    const fullScreenWin = createFakeWindow({ fullScreen: true })
    performTitleBarDoubleClick(fullScreenWin, 'darwin', 'Maximize')
    expect(fullScreenWin.calls).toEqual([])

    const destroyedWin = createFakeWindow({ destroyed: true })
    performTitleBarDoubleClick(destroyedWin, 'darwin', 'Maximize')
    expect(destroyedWin.calls).toEqual([])
  })

  test('非 macOS 执行最大化/还原切换', () => {
    const win = createFakeWindow({ maximized: false })
    performTitleBarDoubleClick(win, 'win32', 'None')
    expect(win.calls).toEqual(['maximize'])
  })
})
