/**
 * RechargeSection — 用户自助充值积分块
 *
 * 位于订阅设置页的套餐卡片之后。加载服务端充值配置（档位/汇率/是否在线支付/微信兜底），
 * 仅展示服务端配置的固定档位，在线支付时可选微信/支付宝并跳转易支付；
 * 人工订单展示服务端收款码，未配置收款码时保留微信联系入口。
 *
 * 汇率：1 元 = rate 积分（默认 10）。
 */
import * as React from 'react'
import { Skeleton, SkeletonGroup } from '@profer/ui'
import { toast } from 'sonner'
import { Zap, Copy, Loader2, Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  cancelRechargeOrder,
  createRechargeOrder,
  createRechargeStatusReader,
  openCreditsPaymentPage,
  requestRechargeConfig,
} from '@/domains/credits/credits-api'
import type { PendingOrderItem, RechargeConfig } from '@/domains/credits/credits-types'
import { useCreditsLoader } from '@/hooks/useCreditsLoader'
import { ManualPaymentDialog, PendingManualOrderCard, scanOrder, scanPendingOrder, type ManualOrder } from './ManualPaymentDialog'

const DEFAULT_CONFIG: RechargeConfig = {
  enabled: false,
  manualFallback: true,
  rate: 10,
  presetsRmb: [10, 30, 50, 100, 300],
  customMinRmb: 1,
  customMaxRmb: 1000,
  currency: 'rmb',
  adminWechat: '',
}

interface RechargeSectionProps {
  pricingLoading?: boolean
  restoredOrders?: PendingOrderItem[]
}

export function RechargeSection({ pricingLoading = false, restoredOrders }: RechargeSectionProps = {}): React.ReactElement {
  const { reload: reloadCredits } = useCreditsLoader(0)
  const [config, setConfig] = React.useState<RechargeConfig>(DEFAULT_CONFIG)
  const [configLoaded, setConfigLoaded] = React.useState(false)
  const [configError, setConfigError] = React.useState('')
  const submittingRef = React.useRef(false)
  const pendingOrderRef = React.useRef<string | null>(null)
  const mountedRef = React.useRef(false)
  const pollGenerationRef = React.useRef(0)
  const pollWaitRef = React.useRef<{ timer: ReturnType<typeof setTimeout>; resolve: () => void } | null>(null)

  const [effectiveAmount, choosePreset] = React.useState(0)
  const [payType, setPayType] = React.useState<'wxpay' | 'alipay'>('wxpay')
  const [submitting, setSubmitting] = React.useState(false)
  const [checkingPending, setCheckingPending] = React.useState(false)
  const [pendingOrderId, setPendingOrderId] = React.useState<string | null>(null)
  const [pendingQrcode, setPendingQrcode] = React.useState<string>('')
  const [orderMessage, setOrderMessage] = React.useState('')
  const [orderError, setOrderError] = React.useState(false)
  const [manualOrder, setManualOrder] = React.useState<ManualOrder | null>(null)
  const [manualDialogOpen, setManualDialogOpen] = React.useState(false)

  const resolveManualOrder = React.useCallback(() => {
    pendingOrderRef.current = null
    setManualOrder(null)
    setManualDialogOpen(false)
  }, [])

  const minimizeManualOrder = React.useCallback(() => {
    setManualDialogOpen(false)
  }, [])

  const cancelManualOrder = React.useCallback(async (orderId: string): Promise<boolean> => {
    try {
      const result = await cancelRechargeOrder(orderId)
      if (result.kind === 'unauthenticated') {
        toast.error('未登录，请先登录')
        return false
      }
      if (result.kind === 'failed') {
        toast.error(result.message || '取消订单失败，请稍后重试')
        return false
      }
      return true
    } catch {
      toast.error('取消订单失败，请检查网络后重试')
      return false
    }
  }, [])

  // 从父级统一拉取的待支付列表中恢复充值订单，不自动弹窗打扰用户。
  React.useEffect(() => {
    if (!restoredOrders?.length || pendingOrderRef.current) return
    const latest = restoredOrders[0]
    if (!latest) return
    if (latest.paymentMethod === 'manual') {
      const restored = scanPendingOrder(latest, config.adminWechat)
      if (restored) {
        pendingOrderRef.current = restored.orderId
        setManualOrder(restored)
        setManualDialogOpen(false)
      }
    } else if (latest.orderId) {
      pendingOrderRef.current = latest.orderId
      setPendingOrderId(latest.orderId)
      setOrderError(false)
      setOrderMessage(`发现待支付充值订单：${latest.label}（¥${(latest.amountRmb / 100).toFixed(2)}）`)
    }
  }, [config.adminWechat, restoredOrders])

  const loadConfig = React.useCallback(async (): Promise<void> => {
    setConfigLoaded(false)
    setConfigError('')
    try {
      const data = await requestRechargeConfig()
      if (!data || !Number.isFinite(data.rate) || data.rate <= 0 || !Number.isFinite(data.customMinRmb) || !Number.isFinite(data.customMaxRmb) || data.customMinRmb <= 0 || data.customMaxRmb < data.customMinRmb || !Array.isArray(data.presetsRmb) || !data.presetsRmb.length || data.presetsRmb.some((amount) => !Number.isSafeInteger(amount) || amount <= 0)) {
        throw new Error('无效充值配置')
      }
      if (mountedRef.current && data) setConfig({ ...DEFAULT_CONFIG, ...data })
    } catch {
      if (mountedRef.current) setConfigError('充值配置读取失败，请重试；配置未确认前不能下单')
    } finally {
      if (mountedRef.current) setConfigLoaded(true)
    }
  }, [])

  React.useEffect(() => {
    mountedRef.current = true
    void loadConfig()
    return () => {
      mountedRef.current = false
      pollGenerationRef.current++
      if (pollWaitRef.current) clearTimeout(pollWaitRef.current.timer)
      pollWaitRef.current?.resolve()
      pollWaitRef.current = null
    }
  }, [loadConfig])

  // 等值积分
  const selected = config.presetsRmb.includes(effectiveAmount)
  const estimatedPoints = Math.floor(config.rate * effectiveAmount)

  const payTypeOptions: { value: 'wxpay' | 'alipay'; label: string }[] = [
    { value: 'wxpay', label: '微信' },
    { value: 'alipay', label: '支付宝' },
  ]

  const copyWechat = React.useCallback(async () => {
    if (!config.adminWechat) {
      toast.error('暂未配置管理员微信号，请联系管理员')
      return
    }
    try {
      await navigator.clipboard.writeText(config.adminWechat)
      toast.success(`已复制管理员微信号 ${config.adminWechat}，备注「积分充值 ¥${effectiveAmount}」`)
    } catch {
      toast.error('复制失败，请手动复制 ' + config.adminWechat)
    }
  }, [config.adminWechat, effectiveAmount])

  const openPay = React.useCallback(async (payUrl: string, qrcode: string) => {
    if (qrcode) {
      setPendingQrcode(qrcode)
    }
    if (payUrl) {
      await openCreditsPaymentPage(payUrl).catch(() => toast.info('请在浏览器中完成支付'))
    }
  }, [])

  const checkManualOrderOnce = React.useCallback(async () => {
    if (!manualOrder || checkingPending) return
    setCheckingPending(true)
    try {
      const read = await createRechargeStatusReader(manualOrder.orderId)
      const result = await read?.()
      if (!mountedRef.current) return
      if (result?.status === 'paid') {
        resolveManualOrder()
        toast.success(`${manualOrder.label} · 已确认到账`)
        await reloadCredits().catch(() => toast.info('请手动刷新账户权益'))
      } else if (result?.status === 'cancelled' || result?.status === 'expired') {
        resolveManualOrder()
        toast.info('订单已结束。如已付款，请联系管理员核对，不要重复付款。')
      } else if (result?.status === 'pending') {
        toast.info('仍在等待人工确认，核实后将自动刷新')
      } else {
        toast.error('暂时无法查询，请稍后重试')
      }
    } catch {
      if (mountedRef.current) toast.error('暂时无法查询，请稍后重试')
    } finally {
      if (mountedRef.current) setCheckingPending(false)
    }
  }, [checkingPending, manualOrder, reloadCredits, resolveManualOrder])

  const pollStatus = React.useCallback(async (orderId: string): Promise<boolean> => {
    const generation = ++pollGenerationRef.current
    const current = () => mountedRef.current && generation === pollGenerationRef.current
    setOrderError(false)
    setOrderMessage('订单已生成，等待付款确认')
    try {
      const readStatus = await createRechargeStatusReader(orderId)
      if (!current()) return false
      if (!readStatus) throw new Error('无法读取订单')
      for (let i = 0; i < 30; i++) {
        if (i > 0) await new Promise<void>((resolve) => {
          pollWaitRef.current = { timer: setTimeout(() => { pollWaitRef.current = null; resolve() }, 5000), resolve }
        })
        if (!current()) return false
        const d = await readStatus()
        if (!current()) return false
        if (d?.status === 'paid') {
          toast.success(`充值成功，已到账 ${Math.round(((d.amountRmb ?? 0) / 100) * config.rate)} 积分`)
          await reloadCredits()
          if (!current()) return false
          pendingOrderRef.current = null
          setPendingOrderId(null)
          setPendingQrcode('')
          setOrderError(false)
          setOrderMessage('充值已到账')
          return true
        }
        if (d?.status === 'cancelled' || d?.status === 'expired') {
          pendingOrderRef.current = null
          setPendingOrderId(null)
          setPendingQrcode('')
          setOrderError(false)
          setOrderMessage(d.status === 'expired' ? '充值订单已过期' : '充值订单已取消')
          return false
        }
      }
    } catch {
      if (current()) {
        setOrderError(true)
        setOrderMessage('订单查询失败，可重新查询；请勿重复下单')
      }
      return false
    }
    if (current()) {
      setOrderError(false)
      setOrderMessage('暂未确认到账，可重新查询；请勿重复下单')
    }
    return false
  }, [config.rate, reloadCredits])

  const handleRecharge = React.useCallback(async () => {
    if (submittingRef.current || !configLoaded || configError || pendingOrderRef.current) return
    const amount = effectiveAmount
    if (!selected) {
      toast.error('请选择充值金额')
      return
    }
    if (amount < config.customMinRmb || amount > config.customMaxRmb) {
      toast.error(`充值金额需在 ${config.customMinRmb}～${config.customMaxRmb} 元之间`)
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    try {
      const result = await createRechargeOrder(amount * 100, payType)
      if (!mountedRef.current) return
      if (result.kind === 'unauthenticated') {
        toast.error('未登录，请先登录')
        return
      }
      if (result.kind === 'failed') {
        toast.error(result.message || '充值下单失败，请重试')
        return
      }
      const d = result.data
      if (d.payInfo?.method === 'online') {
        if (!d.orderId) {
          toast.error('充值订单响应无效，请重试')
          return
        }
        pendingOrderRef.current = d.orderId
        setPendingOrderId(d.orderId)
        await openPay(d.payInfo.payUrl || '', d.payInfo.qrcode || '')
        void pollStatus(d.orderId)
      } else {
        const order = scanOrder(d, d.credits ? `充值 ${d.credits} 积分` : '充值积分', config.adminWechat)
        if (order) {
          pendingOrderRef.current = order.orderId
          setOrderError(false)
          setOrderMessage('')
          setManualOrder(order)
          setManualDialogOpen(true)
          return
        }
        // 旧服务端或未设置收款图时仅提示，不静默覆写剪贴板。
        toast.success(`已生成充值订单，请向管理员微信转账 ¥${amount}（${Math.round(amount * config.rate)} 积分）${config.adminWechat ? `，微信号：${config.adminWechat}` : ''}`)
      }
    } catch {
      toast.error('充值下单失败，请检查网络后重试')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [configLoaded, configError, selected, effectiveAmount, config.customMinRmb, config.customMaxRmb, config.rate, config.adminWechat, payType, openPay, pollStatus])

  const hasOrderUi = Boolean(manualOrder || pendingOrderId || orderMessage || pendingQrcode)
  const pendingSection = hasOrderUi && (
    <>
      {manualOrder && manualDialogOpen && (
        <ManualPaymentDialog
          order={manualOrder}
          createReader={createRechargeStatusReader}
          onClose={resolveManualOrder}
          onMinimize={minimizeManualOrder}
          onCancelOrder={cancelManualOrder}
          reloadCredits={reloadCredits}
        />
      )}
      {manualOrder && !manualDialogOpen && (
        <PendingManualOrderCard
          order={manualOrder}
          checking={checkingPending}
          onResume={() => setManualDialogOpen(true)}
          onCheck={() => void checkManualOrderOnce()}
          onCancelOrder={cancelManualOrder}
          onCancelled={resolveManualOrder}
        />
      )}
      {orderMessage && (
        <p role={orderError ? 'alert' : 'status'} aria-live="polite" className={cn('mt-3 text-sm', orderError ? 'text-destructive-text' : 'text-muted-foreground')}>
          {orderMessage}
        </p>
      )}
      {pendingOrderId && (
        <button
          type="button"
          onClick={() => {
            if (pollWaitRef.current) clearTimeout(pollWaitRef.current.timer)
            pollWaitRef.current?.resolve()
            pollWaitRef.current = null
            void pollStatus(pendingOrderId)
          }}
          className="mt-2 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          查询支付状态
        </button>
      )}
      {pendingQrcode && (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-border bg-card p-3">
          <img src={pendingQrcode} alt="收款二维码" className="h-32 w-32 rounded bg-white object-contain p-2" />
          <div className="space-y-1.5 text-xs text-muted-foreground">
            <div className="flex items-center gap-1 font-medium text-foreground">
              <Check size={13} className="text-success" aria-hidden="true" /> 订单已生成，请扫码或打开链接支付
            </div>
            <div>支付完成后会自动到账，也可稍后重新打开本页继续查询</div>
            {config.adminWechat && (
              <button type="button" onClick={() => void copyWechat()} className="inline-flex items-center gap-1 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
                <Copy size={12} aria-hidden="true" /> 复制管理员微信号
              </button>
            )}
          </div>
        </div>
      )}
    </>
  )

  // 配置加载或套餐刷新期间仍保持待支付弹窗与恢复卡片挂载，避免中断用户付款核账。
  if (!configLoaded || pricingLoading) {
    return (
      <>
        <SkeletonGroup label="正在加载充值与套餐配置" className="space-y-3 rounded-xl border border-border p-5">
          <Skeleton width="36%" height={16} />
          <div className="flex flex-wrap gap-2">
            {Array.from({ length: 5 }, (_, i) => <Skeleton key={i} width="3.5rem" height="2.25rem" />)}
          </div>
          <div className="flex flex-wrap gap-3">
            <Skeleton width="8rem" height="2.25rem" />
            <Skeleton width="6rem" height="2.25rem" />
          </div>
          <Skeleton width="76%" height={12} />
        </SkeletonGroup>
        {pendingSection}
      </>
    )
  }

  const onlineEnabled = config.enabled

  if (configError) {
    return (
      <>
        <div className="rounded-lg border border-destructive/40 p-4 text-sm">
          <p role="alert" className="text-destructive-text">{configError}</p>
          <button type="button" onClick={() => void loadConfig()} className="mt-3 rounded-lg border border-border bg-card px-3 py-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            重试读取充值配置
          </button>
        </div>
        {pendingSection}
      </>
    )
  }

  return (
    <div className="rounded-xl border border-primary/30 bg-gradient-to-br from-primary/[0.05] to-transparent p-5">
      <div className="mb-1 flex items-center gap-2">
        <Zap size={16} className="text-primary" aria-hidden="true" />
        <h3 className="text-sm font-semibold">充值积分</h3>
        <span className="text-xs text-muted-foreground">1 元 = {config.rate} 积分 · 付款确认后到账</span>
      </div>

      {/* 档位 */}
      <div role="group" aria-label="充值档位" className="my-3 flex flex-wrap gap-2">
        {config.presetsRmb.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={effectiveAmount === p}
            disabled={submitting || !!manualOrder || !!pendingOrderId}
            onClick={() => choosePreset(p)}
            className={cn(
              'rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 disabled:cursor-not-allowed',
              effectiveAmount === p
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-card text-foreground hover:border-primary/50',
            )}
          >
            ¥{p}
          </button>
        ))}
      </div>

      {/* 支付方式 + 充值按钮 */}
      <div className="flex flex-wrap items-center gap-3">
        {onlineEnabled ? (
          <div role="group" aria-label="支付方式" className="flex overflow-hidden rounded-lg border border-border">
            {payTypeOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={payType === opt.value}
                onClick={() => setPayType(opt.value)}
                className={cn(
                  'px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  payType === opt.value ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:text-foreground',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">微信付款 · 人工确认后到账</span>
        )}

        {selected && <span className="text-xs font-medium tabular-nums">预计到账 {estimatedPoints} 积分</span>}
        <button
          type="button"
          onClick={handleRecharge}
          disabled={submitting || !!manualOrder || !selected || !!pendingOrderId}
          className="ml-auto rounded-lg bg-primary px-5 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? (
            <span className="flex items-center gap-1.5"><Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> 下单中…</span>
          ) : (
            `立即充值${selected ? ` ¥${effectiveAmount}` : ''}`
          )}
        </button>
      </div>

      {pendingSection}

      {/* 底部说明 */}
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-border/60 pt-3 text-xs text-muted-foreground">
        <span>充值积分进入独立「充值积分」桶，套餐到期不清空</span>
        <span>扣费顺序：套餐 → 返利 → 充值</span>
      </div>
    </div>
  )
}
