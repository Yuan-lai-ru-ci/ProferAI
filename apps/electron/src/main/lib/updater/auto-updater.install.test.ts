import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { app } from 'electron'
import { getIsQuitting } from '../app-lifecycle'

const native = Object.assign(new EventEmitter(), { checkForUpdates: mock(() => {}) })
mock.module('./native-updater', () => ({ getNativeUpdater: () => native }))
const originalPlatform = process.platform
const originalPackaged = app.isPackaged
const originalTimeout = globalThis.setTimeout
const install = mock((..._args: boolean[]): void => {})
const check = mock(async () => null)
const updater = Object.assign(new EventEmitter(), {
  quitAndInstall: install, checkForUpdates: check, autoRunAppAfterInstall: true,
})
mock.module('electron-updater', () => ({ autoUpdater: updater }))
mock.module('../proxy-settings-service', () => ({ getEffectiveProxyUrl: async () => undefined }))
const { initAutoUpdater, cleanupUpdater, __resetUpdaterStateForTest, quitAndInstall, getUpdateStatus, checkForUpdates } = await import('./auto-updater')
const send = mock((_channel: string, _status: unknown) => undefined)
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const version = '99.0.0'
let timeout: (() => void) | undefined

beforeEach(() => {
  Object.assign(app, { isPackaged: true })
  Object.assign(process, { platform: 'darwin' })
  globalThis.setTimeout = ((fn: () => void) => { timeout = fn; return 1 }) as unknown as typeof setTimeout
  initAutoUpdater({ on: () => undefined, webContents: { send } } as never)
  timeout = undefined
  updater.autoRunAppAfterInstall = true
  install.mockClear()
  native.checkForUpdates.mockClear()
})

afterEach(() => {
  __resetUpdaterStateForTest()
  cleanupUpdater()
  updater.removeAllListeners()
  Object.assign(process, { platform: originalPlatform })
  Object.assign(app, { isPackaged: originalPackaged })
  globalThis.setTimeout = originalTimeout
})

test('Windows：只接管一次，非静默且不强制启动；准备期间不检查、不回退', async () => {
  Object.assign(process, { platform: 'win32' })
  quitAndInstall()
  await tick()
  expect(install).not.toHaveBeenCalled()
  updater.emit('update-downloaded', { version })
  quitAndInstall()
  quitAndInstall()
  expect(send.mock.calls.at(-1)?.[1]).toEqual({ status: 'installing', version })
  updater.emit('update-downloaded', { version })
  await checkForUpdates()
  await tick()
  expect(check).not.toHaveBeenCalled()
  expect(install.mock.calls).toEqual([[false, false]])
  expect(updater.autoRunAppAfterInstall).toBe(false)
  expect(getUpdateStatus()).toEqual({ status: 'installing', version })
  expect(timeout).toBeUndefined()
})

async function prepareMac(): Promise<void> {
  updater.emit('update-downloaded', { version })
  quitAndInstall()
  await tick()
  expect(native.checkForUpdates).toHaveBeenCalledTimes(1)
  expect(install).not.toHaveBeenCalled()
}

test('Mac：原生完成后仅无参接管一次，退出失败恢复窗口行为', async () => {
  await prepareMac()
  native.emit('update-downloaded')
  native.emit('update-downloaded')
  expect(install.mock.calls).toEqual([[]])
  expect(getIsQuitting()).toBe(false)
  native.emit('before-quit-for-update')
  expect(getIsQuitting()).toBe(true)
  updater.emit('error', new Error('模拟失败'))
  expect(getUpdateStatus()).toMatchObject({ status: 'error' })
  expect(getIsQuitting()).toBe(false)
})

test('Mac：原生完成后同步安装异常可见', async () => {
  await prepareMac()
  install.mockImplementationOnce(() => { throw new Error('同步异常') })
  native.emit('update-downloaded')
  expect(getUpdateStatus()).toMatchObject({ status: 'error', error: expect.stringContaining('同步异常') })
  expect(native.listenerCount('before-quit-for-update')).toBe(0)
})

for (const failure of ['超时', '错误']) {
  test(`Mac：准备${failure}后不响应迟到事件，保留其他订阅，不混用不同版本`, async () => {
    const other = mock(() => {})
    native.once('update-downloaded', other)
    await prepareMac()
    if (failure === '超时') timeout?.()
    else updater.emit('error', new Error(failure))
    expect(native.listenerCount('update-downloaded')).toBe(1)
    await checkForUpdates()
    updater.emit('update-downloaded', { version: '100.0.0' })
    quitAndInstall()
    await tick()
    native.emit('update-downloaded')
    expect(other).toHaveBeenCalledTimes(1)
    expect(check).not.toHaveBeenCalled()
    expect(native.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(install).not.toHaveBeenCalled()
    expect(getUpdateStatus()).toMatchObject({ status: 'error', restartRequired: true, error: expect.stringContaining(failure) })
    expect(getIsQuitting()).toBe(false)
  })
}
