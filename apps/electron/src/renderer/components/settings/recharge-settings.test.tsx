import { afterEach, expect, mock, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createLoadedHost, nodeText } from '../../../../scripts/settings-loaded-visual-host'
import type { RechargeConfig } from '../../domains/credits/credits-types'

// 真组件、内存订单和假支付页；不触发真实支付或网络。
const config: RechargeConfig = { enabled: true, manualFallback: true, rate: 100, presetsRmb: [10, 50], customMinRmb: 1, customMaxRmb: 500, currency: 'rmb', adminWechat: 'fixture' }
let readConfig: () => Promise<RechargeConfig | null> = async () => config
let createOrder: () => Promise<unknown> = async () => ({ kind: 'failed', message: 'fixture' })
let readStatus: () => Promise<{ status: string; amountRmb?: number }> = async () => ({ status: 'paid', amountRmb: 1000 })
let cancelResult: () => Promise<unknown> = async () => ({ kind: 'success', data: { success: true, status: 'cancelled' } })
let orders = 0
let reloads = 0
let cancels = 0
mock.module('sonner', () => ({ Toaster: () => null, toast: { error() {}, success() {}, info() {} } }))
mock.module('../../hooks/useCreditsLoader', () => ({ useCreditsLoader: () => ({ reload: async () => { reloads++ } }) }))
mock.module('../../domains/credits/credits-api', () => ({
  requestRechargeConfig: () => readConfig(), createRechargeOrder: () => { orders++; return createOrder() },
  createRechargeStatusReader: async () => readStatus, openCreditsPaymentPage: async () => {},
  cancelRechargeOrder: () => { cancels++; return cancelResult() },
}))
const { RechargeSection } = await import('./RechargeSection')
const hosts: Array<ReturnType<typeof createLoadedHost>> = []
const mount = () => { const host = createLoadedHost(RechargeSection, new Set(['ManualPaymentDialog', 'PendingManualOrderCard'])); hosts.push(host); return host }
afterEach(() => { hosts.splice(0).forEach((host) => host.dispose()); orders = 0; reloads = 0; cancels = 0 })

test('充值配置未返回时只显示骨架，不展示兜底汇率或下单入口', () => {
  const html = renderToStaticMarkup(<RechargeSection />)
  expect(html).toContain('正在加载充值与套餐配置')
  expect(html).toContain('react-loading-skeleton')
  expect(html).not.toContain('立即充值')
  expect(html).not.toContain('1 元 =')
})

test('配置读取失败或空配置不显示默认充值表单，重试成功才允许选择', async () => {
  readConfig = async () => null
  const host = mount(); await host.settle()
  expect(nodeText(host.tree())).toContain('充值配置读取失败')
  expect(host.elements().some((item) => nodeText(item).startsWith('立即充值'))).toBe(false)
  readConfig = async () => config
  await host.click('重试读取充值配置')
  expect(nodeText(host.tree())).toContain('1 元 = 100 积分')
})

test('重复旧闭包提交只创建一单，失败释放同步锁可重试', async () => {
  readConfig = async () => config
  let resolve!: (value: unknown) => void
  createOrder = () => new Promise((yes) => { resolve = yes })
  const host = mount(); await host.settle(); await host.click('¥10')
  const button = host.elements().find((item) => nodeText(item) === '立即充值 ¥10')!
  const submit = button.props.onClick as () => Promise<void>
  const first = submit(); const second = submit()
  expect(orders).toBe(1)
  resolve({ kind: 'failed', message: 'fixture' }); await Promise.all([first, second]); await host.settle()
  createOrder = async () => ({ kind: 'failed', message: 'retry fixture' })
  await host.click('立即充值 ¥10')
  expect(orders).toBe(2)
})

test('在线订单查询失败保留订单不允许重下单，重试付款确认后刷新额度', async () => {
  readConfig = async () => config
  createOrder = async () => ({ kind: 'success', data: { orderId: 'fixture-order', payInfo: { method: 'online', payUrl: '' } } })
  readStatus = async () => { throw new Error('fixture query') }
  const host = mount(); await host.settle(); await host.click('¥10'); await host.click('立即充值 ¥10')
  expect(nodeText(host.tree())).toContain('订单查询失败')
  const button = host.elements().find((item) => nodeText(item) === '立即充值 ¥10')!
  expect(button.props.disabled).toBe(true)
  await (button.props.onClick as () => Promise<void>)()
  expect(orders).toBe(1)
  readStatus = async () => ({ status: 'paid', amountRmb: 1000 })
  await host.click('查询支付状态')
  expect(reloads).toBe(1)
  expect(nodeText(host.tree())).toContain('充值已到账')
})

test('微信扫码充值展示实际金额、完整订单号和备注，收起不丢单，取消需二次确认', async () => {
  readConfig = async () => ({ ...config, enabled: false })
  const qrcode = 'data:image/png;base64,ZmFrZQ=='
  createOrder = async () => ({ kind: 'success', data: { orderId: 'ab12cd34-order', amountRmb: 1000, credits: 90, createdAt: 1_760_000_000_000, payInfo: { method: 'manual', fixedAmount: true, qrcode, adminWechat: 'fixture-wechat' } } })
  readStatus = async () => ({ status: 'pending' })
  cancelResult = async () => ({ kind: 'success', data: { success: true, status: 'cancelled' } })
  const host = mount(); await host.settle(); await host.click('¥10'); await host.click('立即充值 ¥10')
  const content = () => nodeText(host.tree())
  expect(content()).toContain('¥10.00')
  expect(content()).toContain('90 积分')
  expect(content()).toContain('定额码')
  expect(content()).toContain('AB12CD34')
  expect(content()).toContain('ab12cd34-order')
  expect(content()).not.toContain('加我微信有优惠')
  expect(content()).toContain('fixture-wechat')
  expect(host.elements().find((e) => e.props.alt === '微信收款码')?.props.src).toBe(qrcode)
  await host.click('查询支付状态')
  expect(content()).toContain('请勿重复付款')
  expect(content()).toContain('仍在等待人工确认')
  expect(reloads).toBe(0)
  // 收起弹窗后保留待支付恢复卡片，不丢失备注号也不释放下单锁。
  await host.click('稍后再付（收起）')
  expect(content()).toContain('待支付：充值 90 积分')
  expect(content()).toContain('AB12CD34')
  await host.click('查看收款码')
  expect(host.elements().find((e) => e.props.alt === '微信收款码')?.props.src).toBe(qrcode)
  readStatus = async () => { throw new Error('fixture') }
  await host.click('查询支付状态')
  expect(content()).toContain('暂时无法查询')
  expect(reloads).toBe(0)
  // 主动取消需二次确认，保留订单不调取消接口。
  await host.click('取消订单')
  expect(cancels).toBe(0)
  await host.click('保留订单')
  expect(cancels).toBe(0)
  await host.click('取消订单')
  await host.click('确认取消')
  expect(cancels).toBe(1)
  expect(content()).not.toContain('AB12CD34')
})

test('微信扫码充值确认到账后才刷新额度并解除锁', async () => {
  readConfig = async () => ({ ...config, enabled: false })
  const qrcode = 'data:image/png;base64,ZmFrZQ=='
  createOrder = async () => ({ kind: 'success', data: { orderId: 'cd34ef56-order', amountRmb: 1000, credits: 90, payInfo: { method: 'manual', fixedAmount: true, qrcode, adminWechat: 'fixture-wechat' } } })
  readStatus = async () => ({ status: 'paid' })
  const host = mount(); await host.settle(); await host.click('¥10'); await host.click('立即充值 ¥10')
  await host.click('查询支付状态')
  expect(reloads).toBe(1)
  expect(orders).toBe(1)
  expect(nodeText(host.tree())).not.toContain('CD34EF56')
})

test('pricingLoading 刷新期间不会卸载打开中的付款弹窗', () => {
  const html = renderToStaticMarkup(<RechargeSection pricingLoading />)
  expect(html).toContain('正在加载充值与套餐配置')
})

test('扫码窗口自动查单，订单结束不发权益，关闭后不再轮询', async () => {
  readConfig = async () => ({ ...config, enabled: false })
  createOrder = async () => ({ kind: 'success', data: { orderId: '1ab23cd4-expire', amountRmb: 1000, payInfo: { method: 'manual', qrcode: 'data:image/png;base64,ZmFrZQ==' } } })
  readStatus = async () => ({ status: 'expired' })
  const original = globalThis.setInterval
  let poll: (() => Promise<void>) | undefined
  Object.defineProperty(globalThis, 'setInterval', { configurable: true, value: (callback: () => Promise<void>) => { poll = callback; return 111 } })
  try {
    const host = mount(); await host.settle(); await host.click('¥10'); await host.click('立即充值 ¥10')
    expect(nodeText(host.tree())).toContain('1AB23CD4')
    expect(nodeText(host.tree())).toContain('通用码')
    expect(poll).toBeDefined()
    await poll?.(); await host.settle()
    expect(nodeText(host.tree())).not.toContain('1AB23CD4')
    readStatus = async () => ({ status: 'paid' })
    await poll?.(); await host.settle()
    expect(reloads).toBe(0)
  } finally { Object.defineProperty(globalThis, 'setInterval', { configurable: true, value: original }) }
})

test('只允许选择服务端充值档位，隐藏自定义金额与区间；卸载后迟到订单不启动查询', async () => {
  readConfig = async () => config
  let resolve!: (value: unknown) => void
  createOrder = () => new Promise((yes) => { resolve = yes })
  const host = mount(); await host.settle()
  expect(host.elements().some((item) => item.props.type === 'number')).toBe(false)
  expect(nodeText(host.tree())).not.toContain('自定义')
  expect(nodeText(host.tree())).not.toContain('充值区间')
  expect(nodeText(host.tree())).not.toContain('¥30')
  expect(nodeText(host.tree())).toContain('¥50')
  const invalid = host.elements().find((item) => nodeText(item) === '立即充值')!
  expect(invalid.props.disabled).toBe(true)
  await (invalid.props.onClick as () => Promise<void>)()
  expect(orders).toBe(0)
  await host.click('¥10')
  const submit = host.elements().find((item) => nodeText(item) === '立即充值 ¥10')!.props.onClick as () => Promise<void>
  const pending = submit(); host.dispose()
  resolve({ kind: 'success', data: { orderId: 'fixture-order', payInfo: { method: 'online' } } }); await pending
  expect(reloads).toBe(0)
})
