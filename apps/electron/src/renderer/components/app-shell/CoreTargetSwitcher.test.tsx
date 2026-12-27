import { describe, expect, test } from 'bun:test'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import {
  emptyFixture, localEnvironment, onlyLocalFixture, pairedAndSshOnSshFixture, pairedEnvironment, sshDisconnectedFixture, sshEnvironment,
} from '@/atoms/execution-environment-fixtures'
import {
  EnvironmentPanel, environmentDisplayStatus, nextEnvironmentFocusIndex, openEnvironmentManagement, resolveEnvironmentAction,
} from './CoreTargetSwitcher'
import type { EnvironmentListSnapshot } from '@profer/shared'

function renderPanel(snapshot: EnvironmentListSnapshot, busy = false, error?: string): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <EnvironmentPanel
        snapshot={snapshot}
        busy={busy}
        error={error}
        onSelect={() => {}}
        onRetry={() => {}}
        onOpenLocal={() => {}}
        onManage={() => {}}
      />
    </TooltipProvider>,
  )
}

function button(markup: string, label: string): string | undefined {
  return markup.match(/<button[^>]+>/g)?.find(attr => attr.includes(`aria-label="${label}"`))
}

describe('会话栏执行环境切换器（D1）', () => {
  test('① 仅本机：当前本机直接运行，无重试和回到本机；仍可进入管理', () => {
    const markup = renderPanel(onlyLocalFixture)
    expect(markup).toContain('本机直接运行')
    expect(markup).toContain('aria-label="当前执行环境"')
    expect(button(markup, '这台电脑')).toContain('aria-pressed="true"')
    expect(markup).not.toContain('重试连接')
    expect(markup).not.toContain('aria-label="回到本机"')
    expect(button(markup, '管理执行环境')).toBeDefined()
    expect(markup).not.toContain('本机内核')
  })

  test('② 配对+SSH 当前 SSH：按环境（含不绑定 target 的 SSH）列举，状态独立于当前', () => {
    const markup = renderPanel(pairedAndSshOnSshFixture)
    expect(markup).toContain('切换执行环境')
    const names = [...markup.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])
    expect(names).toContain('这台电脑')
    expect(names).toContain('公司工作站')
    expect(names).toContain('Windows 开发机（WSL）')
    expect(button(markup, 'Windows 开发机（WSL）')).toContain('aria-pressed="true"')
    expect(button(markup, '公司工作站')).toContain('aria-pressed="false"')
    expect(markup).toContain('SSH 主机')
    expect(markup).toContain('已连接')
    // 当前 SSH 已连接时不显示重试；但仍可回到本机。
    expect(markup).not.toContain('重试连接')
    expect(button(markup, '回到本机')).toBeDefined()
  })

  test('状态文案：未探测不显示在线；连接中、失败、未连接独立', () => {
    expect(environmentDisplayStatus(sshEnvironment, undefined, { current: false, opening: false })).toEqual({ label: '未连接', tone: 'idle' })
    expect(environmentDisplayStatus(sshEnvironment, { status: 'connecting' }, { current: false, opening: false })).toEqual({ label: '连接中…', tone: 'pending' })
    expect(environmentDisplayStatus(sshEnvironment, { status: 'connected' }, { current: false, opening: false })).toEqual({ label: '已连接', tone: 'online' })
    expect(environmentDisplayStatus(sshEnvironment, { status: 'error', error: 'x' }, { current: false, opening: false })).toEqual({ label: '连接失败', tone: 'error' })
    expect(environmentDisplayStatus(sshEnvironment, { status: 'connected' }, { current: false, opening: true })).toEqual({ label: '正在打开…', tone: 'pending' })
    expect(environmentDisplayStatus(localEnvironment, { status: 'error' }, { current: true, opening: false })).toEqual({ label: '本机直接运行', tone: 'online' })
    const unprobed: EnvironmentListSnapshot = { ...pairedAndSshOnSshFixture, currentId: localEnvironment.id, states: { [localEnvironment.id]: { status: 'connected' } } }
    const markup = renderPanel(unprobed)
    expect(button(markup, 'Windows 开发机（WSL）')).toBeDefined()
    expect(markup).toContain('未连接')
    expect(markup).not.toContain('连接失败')
  })

  test('③ 当前 SSH 断线且重试失败：显示原因、重试与回到本机；不把失败标成已切换', () => {
    const markup = renderPanel(sshDisconnectedFixture)
    expect(markup).toContain('连接失败')
    expect(markup).toContain('SSH 连接未完成：远端转发端口不可用')
    expect(button(markup, '重试连接 Windows 开发机（WSL）')).toContain('aria-pressed="true"')
    expect(button(markup, '重试 Windows 开发机（WSL）')).toContain('aria-disabled="false"')
    expect(button(markup, '回到本机')).toBeDefined()
    expect(button(markup, '重试连接 公司工作站')).toBeUndefined()
    // 动作错误经 role=alert 展示，替换状态原因不重复堆叠
    const withError = renderPanel(pairedAndSshOnSshFixture, false, '远端转发端口不可用')
    expect(withError).toContain('role="alert"')
    expect(withError).toContain('远端转发端口不可用')
  })

  test('恢复中：列表不可点、重试禁用，但可显式回到本机', () => {
    const markup = renderPanel(sshDisconnectedFixture, true)
    expect(markup).toContain('aria-busy="true"')
    expect(markup).toContain('正在切换执行环境…')
    expect(button(markup, 'Windows 开发机（WSL）')).toContain('aria-disabled="true"')
    expect(button(markup, '重试 Windows 开发机（WSL）')).toContain('aria-disabled="true"')
    expect(button(markup, '回到本机')).toBeDefined()
    const opening = renderPanel({ ...pairedAndSshOnSshFixture, openingId: pairedEnvironment.id })
    expect(opening).toContain('正在打开「公司工作站」…')
  })

  test('④ 删光环境：没有当前环境，仍提供回到本机与管理入口', () => {
    const markup = renderPanel(emptyFixture)
    expect(markup).toContain('未选择执行环境')
    expect(markup).toContain('还没有执行环境。')
    expect(button(markup, '回到本机')).toBeDefined()
    expect(button(markup, '管理执行环境')).toBeDefined()
    expect(markup).not.toContain('重试连接')
  })

  test('点击动作解析：当前断开的远端=重试；未选中的=打开；恢复中=不动作', () => {
    expect(resolveEnvironmentAction(localEnvironment, undefined, { current: true, restoring: false })).toBe('noop')
    expect(resolveEnvironmentAction(sshEnvironment, { status: 'connected' }, { current: true, restoring: false })).toBe('noop')
    expect(resolveEnvironmentAction(sshEnvironment, { status: 'disconnected' }, { current: true, restoring: false })).toBe('retry')
    expect(resolveEnvironmentAction(sshEnvironment, { status: 'error' }, { current: true, restoring: false })).toBe('retry')
    expect(resolveEnvironmentAction(pairedEnvironment, { status: 'connected' }, { current: false, restoring: false })).toBe('open')
    expect(resolveEnvironmentAction(pairedEnvironment, undefined, { current: false, restoring: false })).toBe('open')
    expect(resolveEnvironmentAction(pairedEnvironment, undefined, { current: false, restoring: true })).toBe('noop')
  })

  test('键盘导航在环境按钮间循环；管理入口打开 environments 而非 bots', () => {
    expect(nextEnvironmentFocusIndex('ArrowDown', 0, 3)).toBe(1)
    expect(nextEnvironmentFocusIndex('ArrowRight', 2, 3)).toBe(0)
    expect(nextEnvironmentFocusIndex('ArrowUp', 0, 3)).toBe(2)
    expect(nextEnvironmentFocusIndex('ArrowLeft', 1, 3)).toBe(0)
    expect(nextEnvironmentFocusIndex('Home', 2, 3)).toBe(0)
    expect(nextEnvironmentFocusIndex('End', 0, 3)).toBe(2)
    expect(nextEnvironmentFocusIndex('Enter', 0, 3)).toBeUndefined()
    expect(nextEnvironmentFocusIndex('ArrowDown', -1, 3)).toBe(0)
    expect(nextEnvironmentFocusIndex('ArrowDown', 0, 0)).toBeUndefined()
    const store = createStore()
    store.set(settingsTabAtom, 'bots')
    store.set(settingsOpenAtom, false)
    openEnvironmentManagement(store)
    expect(store.get(settingsTabAtom)).toBe('environments')
    expect(store.get(settingsOpenAtom)).toBe(true)
  })

  test('面板不展示线路、地址或凭据字段', () => {
    const raw = { ...pairedAndSshOnSshFixture, states: { ...pairedAndSshOnSshFixture.states } } as unknown as EnvironmentListSnapshot
    const markup = renderPanel(raw)
    expect(markup).not.toContain('https://')
    expect(markup).not.toContain('token')
    expect(markup).not.toContain('127.0.0.1')
    expect(markup).not.toContain('内核')
  })
})
