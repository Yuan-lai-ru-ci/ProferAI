import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'
import { atom, createStore } from 'jotai/vanilla'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import type { PricingData } from '../../domains/credits/credits-types'

// 隔离 hook 宿主执行真实页面事件；全部 API 为内存 fixture，不读用户配置、不联网。
const store = createStore()
type AtomTarget = Parameters<typeof store.get>[0]
type WritableTarget = Parameters<typeof store.set>[0]
const setters = new Map<WritableTarget, (value: unknown) => void>()
const setterFor = (target: WritableTarget) => {
  let setter = setters.get(target)
  if (!setter) { setter = (value) => store.set(target, value); setters.set(target, setter) }
  return setter
}
mock.module('jotai', () => ({
  atom, useAtom: (target: WritableTarget) => [store.get(target), setterFor(target)],
  useAtomValue: (target: AtomTarget) => store.get(target), useSetAtom: setterFor, useStore: () => store,
}))
const errors: string[] = []
mock.module('sonner', () => ({ Toaster: () => null, toast: { error: (message: string) => errors.push(message), success() {}, info() {} } }))
let reloads = 0
mock.module('../../hooks/useCreditsLoader', () => ({ useCreditsLoader: () => ({ reload: async () => { reloads += 1 } }) }))
mock.module('./RechargeSection', () => ({ RechargeSection: () => <section>Fixture recharge</section> }))
const pricingFixture: PricingData = {
  plans: {
    standard: { id: 'standard', name: 'Standard', monthlyRmb: 2915, yearlyRmb: 30100, welcomeBonus: 73, dailyDrip: 9 },
    plus: { id: 'plus', name: 'Plus', monthlyRmb: 4915, yearlyRmb: 50100, welcomeBonus: 203, dailyDrip: 21 },
    pro: { id: 'pro', name: 'Pro', monthlyRmb: 9915, yearlyRmb: 100100, welcomeBonus: 451, dailyDrip: 41 },
  }, vip: { price: 70015, discount: 0.85, extraDrip: 23 }, adminWechat: 'fixture-contact',
}
let pricingReader: () => Promise<PricingData | null> = async () => pricingFixture
let usageReader: () => Promise<{ logs?: []; modelUsage?: [] }> = async () => ({ logs: [], modelUsage: [] })
let purchases = 0
let lastPurchase: unknown = null
let purchaseReader: () => Promise<unknown> = async () => ({ kind: 'failed', message: 'fixture purchase failure' })
let statusReader: () => Promise<{ status?: string } | null> = async () => ({ status: 'paid' })
let paymentPages = 0
let claims = 0
let claimReader: () => Promise<unknown> = async () => ({ claimed: true, message: 'fixture claim' })
let redeems = 0
mock.module('../../domains/credits/credits-api', () => ({
  requestSubscriptionPricing: () => pricingReader(), requestCreditsUsage: () => usageReader(),
  requestCredits: async () => ({ kind: 'disabled' }),
  createSubscriptionPurchase: async (input: unknown) => { purchases += 1; lastPurchase = input; return purchaseReader() },
  createSubscriptionStatusReader: async () => statusReader,
  requestPendingOrders: async () => ({ orders: [] }),
  cancelSubscriptionOrder: async () => ({ kind: 'success', data: { success: true, status: 'cancelled' } }),
  openCreditsPaymentPage: async () => { paymentPages += 1 }, redeemCredits: async () => { redeems += 1; return { kind: 'failed' } },
  claimCreditsDrip: async () => { claims += 1; return claimReader() },
}))
const { CreditsSettings } = await import('./CreditsSettings')
const { DevicesSettings } = await import('./DevicesSettings')
const { SubscriptionSettings } = await import('./SubscriptionSettings')
const { DataManagementSettings } = await import('./DataManagementSettings')
const { creditsBalanceAtom, creditsLoadingAtom, subscriptionAtom } = await import('../../domains/credits/credits-state')
const { agentWorkspacesAtom, agentSDKMessagesCacheAtom, resolvedBlobMessagesAtom, currentAgentSessionIdAtom, agentMessageRefreshAtom } = await import('../../atoms/agent-atoms')

type Props = Record<string, unknown>
interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }
interface Internals { ReactCurrentDispatcher: { current: unknown } }
const internals = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: Internals }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
function elements(tree: unknown): React.ReactElement<Props>[] {
  const result: React.ReactElement<Props>[] = []
  const visit = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!React.isValidElement<Props>(node)) return
    result.push(node); visit(node.props.children); visit(node.props.action)
  }
  visit(tree); return result
}
function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  return React.isValidElement<Props>(node) ? text(node.props.children) : ''
}
const hosts: Array<{ dispose: () => void }> = []
function mount(component: () => React.ReactElement | null) {
  const slots: Slot[] = []
  let index = 0, changed = false
  let effects: Array<() => void> = []
  let tree: React.ReactElement | null = null
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const useMemo = <T,>(factory: () => T, deps: readonly unknown[]): T => {
    const slot = slots[index++] ?? (slots[index - 1] = {})
    if (!same(slot.deps, deps)) { slot.value = factory(); slot.deps = deps }
    return slot.value as T
  }
  const useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const slot = slots[index++] ?? (slots[index - 1] = {})
    if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() || undefined }) }
  }
  const dispatcher = {
    useState<T>(initial: T | (() => T)) {
      const current = index++
      const slot = slots[current] ?? (slots[current] = { value: typeof initial === 'function' ? (initial as () => T)() : initial })
      return [slot.value, (next: T | ((previous: T) => T)) => {
        const value = typeof next === 'function' ? (next as (previous: T) => T)(slot.value as T) : next
        if (!Object.is(value, slot.value)) { slot.value = value; changed = true }
      }]
    },
    useRef<T>(value: T) { return useMemo(() => ({ current: value }), []) },
    useMemo, useCallback<T>(callback: T, deps: readonly unknown[]) { return useMemo(() => callback, deps) },
    useEffect, useLayoutEffect: useEffect,
  }
  const render = () => {
    let rounds = 0
    do {
      if (++rounds > 30) throw new Error('fixture render loop')
      changed = false; index = 0
      const previous = internals.ReactCurrentDispatcher.current
      internals.ReactCurrentDispatcher.current = dispatcher
      try { tree = component() } finally { internals.ReactCurrentDispatcher.current = previous }
      const pending = effects; effects = []; pending.forEach((effect) => effect())
    } while (changed)
  }
  render()
  const host = {
    render, text: () => text(tree), elements: () => elements(tree),
    field: (label: string) => elements(tree).find((item) => item.props.label === label || item.props['aria-label'] === label)!.props,
    button: (label: string) => elements(tree).find((item) => item.props.onClick && (text(item).includes(label) || item.props['aria-label'] === label))!.props,
    dispose: () => slots.forEach((slot) => slot.cleanup?.()),
  }
  hosts.push(host); return host
}
const tick = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
const click = (props: Props) => (props.onClick as (event: { preventDefault: () => void; stopPropagation: () => void }) => unknown)({ preventDefault() {}, stopPropagation() {} })
const change = (props: Props, value: string) => (props.onChange as (event: unknown) => void)({ target: { value } })
const fail = async () => { throw new Error('fixture failure') }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  return { promise: new Promise<T>((yes, no) => { resolve = yes; reject = no }), resolve: (value: T) => resolve(value), reject: (reason: Error) => reject(reason) }
}
const workspace = (id: string) => ({ id, name: id, slug: id, type: 'personal' as const, createdAt: 1, updatedAt: 1 })
const compactFixture = { scannedFiles: 1, rewrittenFiles: 1, rewrittenLines: 2, skippedFiles: 0, failedFiles: 0, charsBefore: 1000, charsAfter: 100, blobRefs: 1, blobCount: 1, blobBytes: 900, errors: [], backupDir: '/fixture/backup' }
function api(overrides: Props = {}) {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {
    getSettings: async () => ({}), updateSettings: async () => {},
    getStorageStats: async () => ({ totalBytes: 1024, calculatedAt: 1, categories: [{ key: 'temp-files', label: '临时文件', bytes: 1024, count: 1, orphanBytes: 0, orphanCount: 0, hasOrphans: false }] }),
    cleanupTempStorage: async () => ({ freedBytes: 1024, deletedCount: 1, errors: [] }),
    cleanupStorage: async () => ({ freedBytes: 100, deletedCount: 1, errors: [] }),
    previewSessionCompaction: async () => compactFixture, applySessionCompaction: async () => compactFixture,
    listAgentWorkspaces: async () => [], migrationSaveFileDialog: async () => '/fixture/export.profer-share', migrationExportV2: async () => ({ success: true, filePath: '/fixture/export.profer-share' }),
    auth: { getServerInfo: async () => [] },
    ...overrides,
  } } })
}
function childComponent(parent: () => React.ReactElement, name: string) {
  return elements(parent()).find((item) => typeof item.type === 'function' && item.type.name === name)!.type as () => React.ReactElement
}
afterEach(() => { hosts.splice(0).forEach((host) => host.dispose()); errors.length = 0; reloads = 0; purchases = 0; lastPurchase = null; claims = 0; redeems = 0 })

test('登录设备在标题下方预留通栏列表，首次读取不显示空态或登出操作', () => {
  const html = renderToStaticMarkup(<DevicesSettings />)
  expect(html).toContain('id="settings-account-devices"')
  expect(html).toContain('aria-label="正在加载登录设备"')
  expect(html).toContain('react-loading-skeleton')
  expect(html).not.toContain('暂无登录设备')
  expect(html).not.toContain('登出该设备')
  expect(html.indexOf('登录设备')).toBeLessThan(html.indexOf('aria-label="正在加载登录设备"'))
  const styles = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  expect(styles).not.toContain('account-settings-devices .settings-section {\n    display: grid')
})

describe('CreditsSettings 余额与用量互不冒充', () => {
  test('SSR 未加载不展示 0 余额或分桶，不错误断言免费账户', () => {
    store.set(creditsBalanceAtom, null); store.set(creditsLoadingAtom, false); store.set(subscriptionAtom, null)
    const html = renderToStaticMarkup(<CreditsSettings />)
    expect(html).toContain('暂不可用')
    expect(html).toContain('账户状态待同步')
    expect(html).not.toContain('套餐积分')
    expect(html).not.toContain('免费版')
    expect(html).toContain('重试余额')
  })
  test('部分用量失败显示错误且可重试；不覆盖余额的全局 loading', async () => {
    store.set(creditsBalanceAtom, 12); store.set(creditsLoadingAtom, true)
    usageReader = async () => ({ logs: [] })
    const host = mount(CreditsSettings); await tick(); host.render()
    expect(host.text()).toContain('部分用量明细无法获取')
    expect(store.get(creditsLoadingAtom)).toBe(true)
    usageReader = async () => ({ logs: [], modelUsage: [] })
    click(host.button('重试用量')); await tick(); host.render()
    expect(host.text()).toContain('近 30 天暂无用量记录')
    expect(host.text()).not.toContain('部分用量明细无法获取')
  })
  test('领取按钮在途保护，同一事件多次触发仅执行一次', async () => {
    store.set(creditsBalanceAtom, 12); store.set(creditsLoadingAtom, false)
    store.set(subscriptionAtom, { hasSubscription: true, status: 'active', plan: 'plus', dailyDripRate: 20, dripAvailableThisWeek: 50000 })
    const pending = deferred<{ claimed: boolean; message: string }>()
    claimReader = () => pending.promise
    const host = mount(CreditsSettings)
    const button = host.button('领取本周 1 积分')
    click(button); click(button)
    expect(claims).toBe(1)
    pending.resolve({ claimed: true, message: 'fixture' }); await tick(); host.render()
    expect(reloads).toBe(1)
    store.set(subscriptionAtom, null)
  })
})

describe('SubscriptionSettings 只用真实报价', () => {
  test('加载、失败和报价恢复后都隐藏 VIP，重试只展示服务端套餐价格', async () => {
    api(); pricingReader = async () => null
    const html = renderToStaticMarkup(<SubscriptionSettings />)
    expect(html).toContain('aria-label="正在获取套餐价格"')
    expect(html).not.toContain('正在加载会员权益')
    expect(html.match(/border-radius:50%/g)).toHaveLength(4)
    expect((html.match(/react-loading-skeleton/g) ?? []).length).toBeGreaterThan(12)
    expect(html).not.toContain('价格暂不可用')
    expect(html).not.toContain('免费方案')
    expect(html).not.toContain('¥')
    expect(html).not.toContain('购买 VIP')
    expect(html).not.toContain('升级到')
    const pending = deferred<PricingData>()
    pricingReader = () => pending.promise
    const pendingHost = mount(SubscriptionSettings)
    expect(pendingHost.text()).not.toContain('Free')
    expect(pendingHost.text()).not.toContain('免费方案')
    expect(pendingHost.text()).not.toContain('正在获取套餐价格')
    expect(pendingHost.text()).toContain('月付')
    pending.reject(new Error('fixture pricing failure')); await tick(); pendingHost.render()
    expect(pendingHost.text()).toContain('价格加载失败')
    expect(pendingHost.text()).not.toContain('免费方案')
    pendingHost.dispose()
    pricingReader = async () => null
    const host = mount(SubscriptionSettings); await tick(); host.render()
    expect(host.text()).not.toContain('VIP')
    expect(host.text()).not.toContain('升级到')
    expect(purchases).toBe(0)
    expect(host.text()).toContain('价格加载失败')
    pricingReader = async () => pricingFixture
    click(host.button('重试价格')); await tick(); host.render()
    expect(host.text()).toContain('¥29.15')
    expect(host.text()).toContain('首购红包73 积分')
    expect(host.text()).not.toContain('8.5 折')
    expect(host.text()).not.toContain('VIP')
    expect(host.button('升级到 Standard').disabled).toBe(false)
  })
  test('刷新时保留已加载的四档，报价更新后恢复购买', async () => {
    api(); pricingReader = async () => pricingFixture
    const host = mount(SubscriptionSettings); await tick(); host.render()
    const next = deferred<PricingData>()
    pricingReader = () => next.promise
    click(host.button('刷新')); host.render()
    for (const name of ['Free', 'Standard', 'Plus', 'Pro']) expect(host.text()).toContain(name)
    expect(host.button('升级到 Standard').disabled).toBe(true)
    expect(host.text()).not.toContain('VIP')
    next.resolve(pricingFixture); await tick(); host.render()
    expect(host.button('升级到 Standard').disabled).toBe(false)
    expect(purchases).toBe(0)
  })
  test('损坏/非有限报价阻断；购买重复事件只创建一单，失败后可重试', async () => {
    api(); pricingReader = async () => ({ ...pricingFixture, plans: { ...pricingFixture.plans, plus: { ...pricingFixture.plans.plus, monthlyRmb: Number.NaN } } })
    const bad = mount(SubscriptionSettings); await tick(); bad.render()
    expect(bad.text()).toContain('价格加载失败')
    expect(bad.text()).not.toContain('升级到')
    pricingReader = async () => pricingFixture
    const pending = deferred<unknown>()
    purchaseReader = () => pending.promise
    const host = mount(SubscriptionSettings); await tick(); host.render()
    const initialMonthly = host.elements().find((item) => item.props['aria-pressed'] === true && text(item) === '月付')!
    await click(initialMonthly.props); await tick(); host.render()
    const button = host.button('升级到 Standard')
    click(button); click(button); expect(purchases).toBe(1)
    expect(lastPurchase).toMatchObject({ product: 'subscription', plan: 'standard', cycle: 'monthly' })
    pending.resolve({ kind: 'failed', message: 'fixture failure' }); await tick(); host.render()
    expect(host.button('升级到 Standard').disabled).toBe(false)
    expect(errors).toContain('fixture failure')
  })
  test('兑换失败保留输入，未显示伪成功，真实充值组件入口保持', async () => {
    api()
    const parent = mount(SubscriptionSettings)
    const redeem = parent.elements().find((item) => typeof item.type === 'function' && item.type.name === 'RedeemInput')!
    const component = redeem.type as (props: { onRedeemed: () => Promise<void> }) => React.ReactElement
    const host = mount(() => component({ onRedeemed: async () => { reloads += 1 } }))
    change(host.field('兑换码'), 'fixture-code'); host.render()
    await click(host.button('兑换')); await tick(); host.render()
    expect(redeems).toBe(1)
    expect(host.field('兑换码').value).toBe('fixture-code')
    expect(reloads).toBe(0)
    expect(renderToStaticMarkup(<SubscriptionSettings />)).toContain('Fixture recharge')
  })
  test('在线订单 mock 轮询确认付费才刷新；超时保留订单并可手动重试查询', async () => {
    api(); pricingReader = async () => pricingFixture
    purchaseReader = async () => ({ kind: 'success', data: { orderId: 'fixture-order', payInfo: { method: 'online', payUrl: 'https://fixture.invalid/pay', qrcode: 'data:image/png;base64,fixture' } } })
    statusReader = async () => ({ status: 'paid' }); paymentPages = 0
    const originalTimer = globalThis.setTimeout
    Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (callback: () => void) => { queueMicrotask(callback); return 1 } })
    try {
      const paid = mount(SubscriptionSettings); await tick(); paid.render()
      const monthly = paid.elements().find((item) => item.props['aria-pressed'] === true && text(item) === '月付')!
      await click(monthly.props); await tick(); paid.render()
      await click(paid.button('升级到 Standard')); await tick(); paid.render()
      expect(purchases).toBe(1); expect(lastPurchase).toMatchObject({ product: 'subscription', plan: 'standard', cycle: 'monthly' }); expect(paymentPages).toBe(1); expect(reloads).toBe(1)
      expect(paid.text()).not.toContain('等待支付：')

      statusReader = async () => null
      const waiting = mount(SubscriptionSettings); await tick(); waiting.render()
      await click(waiting.button('年付')); waiting.render()
      expect(waiting.button('年付')['aria-pressed']).toBe(true)
      expect(waiting.text()).toContain('¥301')
      await click(waiting.button('升级到 Standard')); waiting.render()
      expect(lastPurchase).toMatchObject({ product: 'subscription', plan: 'standard', cycle: 'yearly' })
      expect(waiting.text()).toContain('等待支付：')
      expect(waiting.button('升级到 Standard').disabled).toBe(true)
      expect(waiting.button('查询支付状态').disabled).toBe(false)
      statusReader = async () => ({ status: 'paid' })
      click(waiting.button('查询支付状态')); await tick(); waiting.render()
      expect(reloads).toBe(2)
      expect(waiting.button('升级到 Standard').disabled).toBe(false)
    } finally { Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: originalTimer }) }
  })
  test('扫码购买只展示服务端折后应付金额；收起保留恢复条，完结后才释放', async () => {
    api(); pricingReader = async () => pricingFixture; paymentPages = 0
    purchaseReader = async () => ({ kind: 'success', data: { orderId: 'bafed013-plan', amountRmb: 4178, payInfo: { method: 'manual', qrcode: 'data:image/png;base64,ZmFrZQ==', adminWechat: 'fixture-operator' } } })
    const host = mount(SubscriptionSettings); await tick(); host.render()
    await click(host.button('升级到 Plus')); host.render()
    const dialog = host.elements().find((item) => typeof item.type === 'function' && item.type.name === 'ManualPaymentDialog')!
    expect(dialog.props.order).toMatchObject({ orderId: 'bafed013-plan', amountRmb: 4178, label: 'Plus 月付', adminWechat: 'fixture-operator' })
    expect(host.button('升级到 Plus').disabled).toBe(true)
    ;(dialog.props.onMinimize as () => void)(); host.render()
    expect(host.button('升级到 Plus').disabled).toBe(true)
    expect(host.elements().some((item) => typeof item.type === 'function' && item.type.name === 'PendingManualOrderCard')).toBe(true)
    const card = host.elements().find((item) => typeof item.type === 'function' && item.type.name === 'PendingManualOrderCard')!
    ;(card.props.onResume as () => void)(); host.render()
    const reopened = host.elements().find((item) => typeof item.type === 'function' && item.type.name === 'ManualPaymentDialog')!
    ;(reopened.props.onClose as () => void)(); host.render()
    expect(host.button('升级到 Plus').disabled).toBe(false)
    expect(paymentPages).toBe(0); expect(reloads).toBe(0)
  })
  test('手动订单与取消订单保留既有分支，不伪称开通', async () => {
    api(); pricingReader = async () => pricingFixture
    purchaseReader = async () => ({ kind: 'success', data: { orderId: 'fixture-manual', payInfo: { method: 'manual' } } })
    const manual = mount(SubscriptionSettings); await tick(); manual.render()
    await click(manual.button('升级到 Standard')); manual.render()
    expect(reloads).toBe(0)
    expect(manual.button('升级到 Standard').disabled).toBe(false)
    purchaseReader = async () => ({ kind: 'success', data: { orderId: 'fixture-cancelled', payInfo: { method: 'online' } } })
    statusReader = async () => ({ status: 'cancelled' })
    const originalTimer = globalThis.setTimeout
    Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (callback: () => void) => { queueMicrotask(callback); return 1 } })
    try {
      await click(manual.button('升级到 Standard')); manual.render()
      expect(reloads).toBe(0)
      expect(manual.text()).not.toContain('等待支付：')
      expect(errors.at(-1)).toBe('订单未完成支付')
    } finally { Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: originalTimer }) }
  })
})

describe('DataManagementSettings 迁移与清理安全', () => {
  test('统计/配置失败可重试，加载失败不写入自动清理默认值；失败保存保留原值', async () => {
    let reads = 0, writes = 0
    api({ getSettings: async () => { if (++reads === 1) throw new Error('fixture failure'); return { autoCleanupTempOnStart: false } }, getStorageStats: fail, updateSettings: async () => { writes += 1; throw new Error('fixture failure') } })
    const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
    expect(host.field('启动时清理临时文件').disabled).toBe(true)
    await (host.field('启动时清理临时文件').onCheckedChange as (value: boolean) => Promise<void>)(false)
    expect(writes).toBe(0)
    expect(host.text()).toContain('存储统计加载失败')
    click(host.button('重试清理配置')); await tick(); host.render()
    expect(host.field('启动时清理临时文件').checked).toBe(false)
    await (host.field('启动时清理临时文件').onCheckedChange as (value: boolean) => Promise<void>)(true); host.render()
    expect(host.field('启动时清理临时文件').checked).toBe(false)
    expect(errors.at(-1)).toContain('保留原设置')
  })
  test('临时文件清理确认前不执行，失败保留确认并可重试成功', async () => {
    let cleanups = 0
    api({ cleanupTempStorage: async () => { if (++cleanups === 1) throw new Error('fixture failure'); return { freedBytes: 1024, deletedCount: 1, errors: [] } } })
    const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
    click(host.button('清理')); host.render(); expect(cleanups).toBe(0)
    click(host.button('确认执行')); await tick(); host.render()
    expect(cleanups).toBe(1)
    expect(host.elements().find((item) => item.props.onOpenChange && item.props.open !== undefined)!.props.open).toBe(true)
    click(host.button('确认执行')); await tick(); host.render()
    expect(cleanups).toBe(2)
    expect(host.text()).toContain('已释放 1.0 KB')
  })
  test('归档清理需确认；检测后整理需二次确认，成功刷新会话缓存', async () => {
    let applies = 0
    const patches: unknown[] = []
    api({ updateSettings: async (patch: unknown) => { patches.push(patch) }, applySessionCompaction: async () => { applies += 1; return compactFixture } })
    store.set(currentAgentSessionIdAtom, 'fixture-session')
    const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
    const select = host.elements().find((item) => item.props.onValueChange)!.props
    ;(select.onValueChange as (value: string) => void)('30'); host.render(); expect(patches).toHaveLength(0)
    click(host.button('确认执行')); await tick(); host.render()
    expect(patches).toEqual([{ autoCleanupArchivedDays: 30 }])
    expect(host.button('立即整理').disabled).toBe(true)
    await click(host.button('检测')); await tick(); host.render()
    click(host.button('立即整理')); host.render(); expect(applies).toBe(0)
    click(host.button('确认执行')); await tick(); host.render()
    expect(applies).toBe(1)
    expect(store.get(agentSDKMessagesCacheAtom).size).toBe(0)
    expect(store.get(resolvedBlobMessagesAtom).size).toBe(0)
    expect(store.get(agentMessageRefreshAtom).get('fixture-session')).toBeGreaterThan(0)
  })
  test('自定义预览失败阻止导出；全取消阻止扩大为全部；export success:false 不报成功', async () => {
    store.set(agentWorkspacesAtom, [workspace('fixture')])
    let reads = 0, dialogs = 0
    api({ migrationGetShareExportPreview: async () => { if (++reads === 1) throw new Error('fixture failure'); return { workspaces: [{ workspace: workspace('fixture'), skills: [{ slug: 'fixture', name: 'Fixture', enabled: true }], mcpServers: [] }], agentSessionCount: 0, chatConversationCount: 0 } }, migrationSaveFileDialog: async () => { dialogs += 1; return '/fixture/backup' }, migrationExportV2: async () => ({ success: false, error: 'fixture export rejection' }) })
    const host = mount(childComponent(DataManagementSettings, 'MigrationSection'))
    click(host.elements().find((item) => item.props.title === '团队分发')!.props); host.render()
    click(host.button('自定义选择手动挑选要导出的项目')); host.render(); await tick(); host.render()
    expect(host.button('自定义选择手动挑选要导出的项目')['aria-pressed']).toBe(true)
    expect(host.button('所有工作区导出全部工作区的 Skills 和 MCP')['aria-pressed']).toBe(false)
    expect(host.button('选择保存位置并导出').disabled).toBe(true)
    click(host.button('重试预览')); await tick(); host.render()
    click(host.button('取消全选')); host.render()
    await click(host.button('选择保存位置并导出')); host.render()
    expect(dialogs).toBe(0)
    expect(host.text()).toContain('空选择不会导出全部工作区')
    click(host.button('全选')); host.render()
    await click(host.button('选择保存位置并导出')); await tick(); host.render()
    expect(host.text()).toContain('fixture export rejection')
    expect(host.text()).not.toContain('已导出至')
  })
  test('分类孤儿与全部孤儿均确认后调用，保留真实清理类别与 orphansOnly 契约', async () => {
    const patches: unknown[] = []
    api({ getStorageStats: async () => ({ totalBytes: 2048, calculatedAt: 1, categories: [{ key: 'agent-sessions', label: '会话', bytes: 2048, count: 2, orphanBytes: 1024, orphanCount: 1, hasOrphans: true }] }), cleanupStorage: async (options: unknown) => { patches.push(options); return { freedBytes: 1024, deletedCount: 1, errors: [] } } })
    const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
    click(host.button('清理孤儿')); host.render(); expect(patches).toHaveLength(0)
    click(host.button('确认执行')); await tick(); host.render()
    expect(patches[0]).toEqual({ categories: ['agent-sessions'], orphansOnly: true, archivedBeforeDays: 0 })
    click(host.button('一键清理')); host.render(); expect(patches).toHaveLength(1)
    click(host.button('确认执行')); await tick(); host.render()
    expect(patches[1]).toEqual({ categories: ['agent-sessions', 'sdk-config', 'agent-checkpoints', 'workspaces', 'session-blobs'], orphansOnly: true, archivedBeforeDays: 0 })
  })
  test('归档自动清理写失败保留原值与确认，用户可在同一确认重试', async () => {
    let writes = 0
    api({ getSettings: async () => ({ autoCleanupArchivedDays: 0 }), updateSettings: async () => { if (++writes === 1) throw new Error('fixture settings failure') } })
    const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
    const select = () => host.elements().find((item) => item.props.onValueChange)!.props
    ;(select().onValueChange as (value: string) => void)('7'); host.render()
    click(host.button('确认执行')); await tick(); host.render()
    expect(select().value).toBe('0')
    expect(host.elements().find((item) => item.props.onOpenChange && item.props.open !== undefined)!.props.open).toBe(true)
    click(host.button('确认执行')); await tick(); host.render()
    expect(select().value).toBe('7')
  })
})

test('SSR 分层/响应式结构保持', () => {
  api(); store.set(creditsBalanceAtom, null); store.set(subscriptionAtom, null)
  const data = renderToStaticMarkup(<DataManagementSettings />)
  expect(data).toContain('备份与迁移'); expect(data).toContain('磁盘与清理')
  expect(data).toContain('grid-cols-1 sm:grid-cols-2')
  expect(data).toContain('aria-pressed="true"')
  const subscription = renderToStaticMarkup(<SubscriptionSettings />)
  expect(subscription).toContain('subscription-plans')
  expect(subscription).toContain('aria-label=\"正在获取套餐价格\"')
  const styles = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  expect(styles).toContain('@container (min-width: 48rem)')
  expect(styles).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))')
  const panel = readFileSync(new URL('./SettingsPanel.tsx', import.meta.url), 'utf8')
  expect(panel).not.toContain('team management settings')
  expect(readFileSync(new URL('./SettingsDialog.tsx', import.meta.url), 'utf8')).not.toContain("activeTab === 'subscription'")
  expect(readFileSync(new URL('./SettingsPanel.tsx', import.meta.url), 'utf8')).not.toContain('id: \"devices\"')
})

test('文件检查点分类展示已归档占用，回收是独立的显式动作', async () => {
  const patches: unknown[] = []
  api({
    getStorageStats: async () => ({
      totalBytes: 4096, calculatedAt: 1,
      categories: [{
        key: 'agent-checkpoints', label: '文件检查点', bytes: 4096, count: 10,
        orphanBytes: 0, orphanCount: 0, hasOrphans: false,
        archivedBytes: 4096, archivedCount: 10, archivedSessions: 2,
      }],
    }),
    cleanupStorage: async (options: unknown) => { patches.push(options); return { freedBytes: 4096, deletedCount: 2, errors: [] } },
  })
  const host = mount(childComponent(DataManagementSettings, 'StorageSection')); await tick(); host.render()
  // 归档占用必须在面板上可见：这正是「归档不省空间」的误解来源
  expect(host.text()).toContain('2 个已归档会话占')
  click(host.button('回收已归档')); host.render()
  expect(patches).toHaveLength(0)          // 先弹确认，不得直接删
  click(host.button('确认执行')); await tick(); host.render()
  expect(patches[0]).toEqual({ categories: ['agent-checkpoints'], orphansOnly: false, archivedBeforeDays: 0, includeArchivedSessions: true })
})
