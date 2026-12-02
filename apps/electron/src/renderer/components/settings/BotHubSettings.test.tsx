import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { pocketModeStatusAtom, pocketPairedDevicesAtom } from '@/atoms/pocket-atoms'
import { BotHubSettings } from './BotHubSettings'

describe('远程连接导航', () => {
  test('按设备、消息平台、偏好分组，默认进入移动端连接', () => {
    const html = renderToStaticMarkup(<BotHubSettings />)
    expect(html).toContain('设备与内核')
    expect(html).toContain('消息平台')
    expect(html).toContain('连接偏好')
    expect(html).toContain('移动端连接')
    expect(html).toContain('内核连接')
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('aria-controls="bot-settings-panel-pocket"')
    expect(html).toContain('aria-labelledby="bot-settings-tab-pocket"')
    expect(html).not.toContain('aria-live="polite"')
    expect(html).not.toContain('overflow-x-auto')
    expect(html).not.toContain('手机与平板访问本机')
    expect(html).not.toContain('切换任务运行的机器')
    expect(html).not.toContain('168px_minmax')
  })

  test('设备卡片显示移动服务与当前内核的实时状态，不只依赖进入面板后才刷新', () => {
    const store = createStore()
    store.set(coreTargetsAtom, {
      currentId: 'local', generation: 1,
      targets: [{ id: 'local', kind: 'local', name: '本机', executionOwner: 'legacy', status: 'connected' }, { id: 'remote', kind: 'remote', name: '远程内核', status: 'disconnected', baseUrl: 'https://remote.example' }],
    })
    store.set(pocketModeStatusAtom, {
      enabled: true, running: true, port: 7789, defaultPort: 7789, localUrl: 'http://127.0.0.1:7789', lanUrl: 'http://192.168.1.10:7789', token: 'secret', publicEndpoint: null, error: null, notice: null,
    })
    store.set(pocketPairedDevicesAtom, [{ id: 'p1', name: 'Pixel', createdAt: 1 }])
    const html = renderToStaticMarkup(<Provider store={store}><BotHubSettings /></Provider>)
    expect(html).toContain('可供移动端连接 · 1 台已配对')
    expect(html).toContain('本机 · 桌面直接运行 · 1 个远程内核')
  })
})
