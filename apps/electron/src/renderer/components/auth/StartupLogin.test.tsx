import { expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { themeModeAtom } from '@/atoms/theme'
import { authStatusAtom } from '@/atoms/identity-atoms'
import StartupLogin from './StartupLogin'
import { readStartupAccount } from './startup-account'

test('开源版不读账号，商业版以主进程为准，不凭缓存跳过登录', async () => {
  let checks = 0
  const auth = {
    getAuthStatus: async () => { checks++; return { isLoggedIn: false } },
    getServerInfo: async () => [],
  }
  expect(await readStartupAccount('oss', auth)).toBeNull()
  expect(checks).toBe(0)
  expect(await readStartupAccount('commercial', auth)).toEqual({ isLoggedIn: false })
  expect(checks).toBe(1)
})

test('有效会话直接进入，过期会话给主进程的并发恢复留出时间', async () => {
  const account = { isLoggedIn: true, teamAccountId: 'user' }
  const auth = {
    getAuthStatus: async () => account,
    getServerInfo: async () => { throw new Error('有效会话不应读取服务器列表') },
  }
  expect(await readStartupAccount('commercial', auth)).toEqual(account)
  let restored = false
  expect(await readStartupAccount('commercial', {
    getAuthStatus: async () => restored ? account : { isLoggedIn: false },
    getServerInfo: async () => [{ email: 'test@example.invalid' }],
  }, async () => { restored = true })).toEqual(account)
})

test('断网恢复失败不会阻塞本地入口；读取异常由首屏提示重试', async () => {
  const auth = {
    getAuthStatus: async () => ({ isLoggedIn: false }),
    getServerInfo: async () => [{ email: 'test@example.invalid' }],
  }
  expect(await readStartupAccount('commercial', auth, async () => {})).toEqual({ isLoggedIn: false })
  await expect(readStartupAccount('commercial', {
    ...auth, getAuthStatus: async () => { throw new Error('IPC') },
  })).rejects.toThrow('IPC')
})

test('首屏随主题呈现；可注册、查看密码或仅本次跳过，不修改身份', () => {
  for (const mode of ['dark', 'light'] as const) {
    const store = createStore()
    store.set(themeModeAtom, mode)
    const html = renderToStaticMarkup(<Provider store={store}>
      <StartupLogin onReady={() => {}} onContinue={() => { throw new Error('不应自动跳过') }} />
    </Provider>)
    expect(html).toContain(`data-theme="${mode}"`)
    expect(html).toContain('创建账户')
    expect(html).toContain('显示密码')
    expect(html).toContain('autoComplete="current-password"')
    expect(html).toContain('暂不登录')
    expect(store.get(authStatusAtom).isLoggedIn).toBeFalse()
  }
})
