import { describe, expect, test } from 'bun:test'
import type { BrowserWindow, WebContents } from 'electron'
import { createDevToolsMenuItems, type DevToolsMenuContext } from './devtools-menu'

function contents(id: number, host: WebContents | null = null) {
  let opened = false
  let toggles = 0
  const value = {
    id, hostWebContents: host, devToolsWebContents: null as WebContents | null,
    isDestroyed: () => false,
    toggleDevTools: () => { opened = !opened; toggles++ },
  }
  return { value: value as unknown as WebContents, state: value, opened: () => opened, toggles: () => toggles }
}
function fixture() {
  const a = contents(1), b = contents(2), pageA = contents(3, a.value), pageB = contents(4, b.value)
  const win = (wc: WebContents) => ({ webContents: wc, isDestroyed: () => false }) as BrowserWindow
  const wa = win(a.value), wb = win(b.value)
  let focused: WebContents | null = pageA.value
  let activeA: WebContents | null = pageA.value
  const context: DevToolsMenuContext = {
    getFocusedContents: () => focused,
    getAllContents: () => [a.value, b.value, pageA.value, pageB.value],
    getAppWindows: () => [wa, wb],
    getActivePage: owner => owner === wa ? activeA : pageB.value,
  }
  const items = createDevToolsMenuItems(context, 'darwin')
  const click = (index: number, owner: BrowserWindow = wa) => items[index]!.click!({} as Electron.MenuItem, owner, {} as Electron.KeyboardEvent)
  return { a, b, pageA, pageB, wa, wb, items, click, context, focus: (wc: WebContents | null) => { focused = wc }, active: (wc: WebContents | null) => { activeA = wc } }
}

describe('开发者工具菜单归属', () => {
  test('网页聚焦时默认快捷键仍切换宿主，网页菜单独立切换网页', () => {
    const f = fixture()
    expect(f.items[0]!.accelerator).toBe('Alt+Command+I')
    expect(f.items[0]!.role).toBeUndefined()
    f.click(0); expect(f.a.opened()).toBe(true); expect(f.pageA.opened()).toBe(false)
    f.click(0); expect(f.a.opened()).toBe(false)
    f.click(1); expect(f.pageA.opened()).toBe(true); expect(f.a.opened()).toBe(false)
    f.click(1); expect(f.pageA.opened()).toBe(false)
  })
  test('没有活动网页时不回退宿主或其他窗口', () => {
    const f = fixture(); f.active(null); f.click(1)
    expect(f.a.toggles() + f.pageA.toggles() + f.pageB.toggles()).toBe(0)
  })
  test('第二窗口网页聚焦时以真实归属优先于菜单回调窗口', () => {
    const f = fixture(); f.focus(f.pageB.value); f.click(0); f.click(1)
    expect(f.b.opened()).toBe(true); expect(f.pageB.opened()).toBe(true)
    expect(f.a.toggles() + f.pageA.toggles()).toBe(0)
  })
  for (const target of ['host', 'page'] as const) test(`${target} detached DevTools 聚焦时解析被检查目标的所属窗口`, () => {
    const f = fixture(); const tools = contents(9)
    ;(target === 'host' ? f.b : f.pageB).state.devToolsWebContents = tools.value
    f.focus(tools.value); f.click(0); f.click(1)
    expect(f.b.opened()).toBe(true); expect(f.pageB.opened()).toBe(true)
    expect(f.a.toggles() + f.pageA.toggles()).toBe(0)
  })
  test('未知焦点不借用其他窗口；无 webContents 焦点时使用菜单所属窗口', () => {
    const f = fixture(); f.focus(contents(99).value); f.click(0); f.click(1)
    expect(f.a.toggles()).toBe(0)
    f.focus(null); f.click(0, f.wb); expect(f.b.opened()).toBe(true)
  })
  test('已销毁目标不执行，其他平台保留 Ctrl+Shift+I', () => {
    const f = fixture(); f.pageA.state.isDestroyed = () => true; f.click(1)
    expect(f.pageA.toggles()).toBe(0)
    expect(createDevToolsMenuItems(f.context, 'win32')[0]!.accelerator).toBe('Ctrl+Shift+I')
    expect(createDevToolsMenuItems(f.context, 'linux')[0]!.accelerator).toBe('Ctrl+Shift+I')
  })
})
