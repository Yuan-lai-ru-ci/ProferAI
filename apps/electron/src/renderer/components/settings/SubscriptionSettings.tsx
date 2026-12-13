/**
 * SubscriptionSettings — 套餐订阅页
 *
 * 定价从服务端 /v1/account/config/plans 动态获取，Admin 操控面板可实时调整。
 * 价格未就绪时不展示兜底报价，不允许创建付费订单。
 *
 * 支持在线订单和管理员手动收款，支付完成后刷新套餐权益。
 */
import * as React from 'react'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { Check, Copy, Users, Gift, Crown, Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { Skeleton, SkeletonGroup } from '@profer/ui'
import { SettingsSection } from './primitives'
import { cn } from '@/lib/utils'
import { RechargeSection } from './RechargeSection'
import {
  inviteCodeAtom,
} from '@/atoms/credits-atoms'
import {
  createSubscriptionPurchase,
  createSubscriptionStatusReader,
  openCreditsPaymentPage,
  redeemCredits,
  requestSubscriptionPricing,
} from '@/domains/credits/credits-api'
import type { PricingData, SubscriptionPurchaseInput } from '@/domains/credits/credits-types'
import { useCreditsLoader } from '@/hooks/useCreditsLoader'


/** 套餐定义 */
interface PlanDef {
  id: string
  name: string
  monthlyRmb: number
  yearlyRmb: number
  welcomeBonus: number
  dailyDrip: number
  features: string[]
  featured?: boolean
}

const FREE_PLAN: PlanDef = {
  id: 'free', name: 'Free', monthlyRmb: 0, yearlyRmb: 0,
  welcomeBonus: 0, dailyDrip: 0,
  features: ['已有账户权益以账户状态为准', '模型与工具以渠道、预设和权限配置为准'],
}

interface PurchaseState {
  orderId: string
  label: string
  qrcode: string
}

type BillingCycle = 'monthly' | 'yearly'

const PLAN_GRID = 'subscription-plans grid gap-3'
const PLAN_CARD = 'relative flex min-w-0 flex-col rounded-lg border px-4 py-5 shadow-sm'

function PlanSkeletons(): React.ReactElement {
  return (
    <SkeletonGroup label="正在获取套餐价格" className={PLAN_GRID}>
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className={cn(PLAN_CARD, 'border-surface-border/70 bg-card')}>
          <div className="absolute left-4 top-4"><Skeleton width={18} height={12} /></div>
          <div className="mx-auto mb-3 grid size-[76px] place-items-center">
            <Skeleton circle width={56} height={56} />
          </div>
          <div className="flex h-8 items-center"><Skeleton width="55%" height={22} /></div>
          <div className="mb-4 mt-2 flex min-h-12 items-start"><Skeleton width="65%" height={32} /></div>
          <div className="mb-5 flex-1 border-t border-surface-border/70">
            {[0, 1].map(row => (
              <div key={row} className="flex min-h-12 items-center justify-between border-b border-surface-border/70">
                <Skeleton width="35%" height={12} />
                <Skeleton width="28%" height={12} />
              </div>
            ))}
            <div className="flex flex-col gap-2 py-3"><Skeleton height={12} /><Skeleton width="46%" height={12} /></div>
          </div>
          <Skeleton height="2.75rem" borderRadius="2rem" />
        </div>
      ))}
    </SkeletonGroup>
  )
}

function PlanGlyph({ plan }: { plan: PlanDef }): React.ReactElement {
  const segments = plan.id === 'free' ? 1 : plan.id === 'standard' ? 2 : plan.id === 'plus' ? 4 : 8
  const tone = plan.id === 'pro' ? 'text-foreground' : plan.featured ? 'text-primary' : 'text-muted-foreground'
  return (
    <div aria-hidden="true" className={cn('relative mx-auto mb-3 grid size-[76px] place-items-center', tone)}>
      <span className="absolute size-[68px] rotate-45 border border-current/25 bg-current/[0.04]" />
      <svg viewBox="0 0 72 72" className="relative size-[72px] drop-shadow-sm">
        {segments === 1 ? (
          <circle cx="36" cy="36" r="28" fill="currentColor" fillOpacity=".18" stroke="hsl(var(--raised-surface))" strokeWidth="2.5" />
        ) : Array.from({ length: segments }, (_, index) => {
          const center = 36
          const radius = 28
          const start = (Math.PI * 2 * index / segments) - Math.PI / 2
          const end = (Math.PI * 2 * (index + 1) / segments) - Math.PI / 2
          const x1 = center + Math.cos(start) * radius
          const y1 = center + Math.sin(start) * radius
          const x2 = center + Math.cos(end) * radius
          const y2 = center + Math.sin(end) * radius
          return <path key={index} d={`M ${center} ${center} L ${x1} ${y1} A ${radius} ${radius} 0 0 1 ${x2} ${y2} Z`} fill="currentColor" fillOpacity={index % 2 ? '.12' : '.22'} stroke="hsl(var(--raised-surface))" strokeWidth="2.5" />
        })}
        <circle cx="36" cy="36" r="28" fill="none" stroke="currentColor" strokeOpacity=".45" strokeWidth="1" />
      </svg>
    </div>
  )
}

/** 将 API 返回的分值价格转换为元（API 返回人民币分） */
function rmbToYuan(fen: number): number {
  return fen / 100
}

/** 只采用完整、有限的服务端报价，避免损坏响应进入购买界面。 */
function buildPlans(data: PricingData): PlanDef[] {
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
  if (!data.vip || !finite(data.vip.price) || !finite(data.vip.discount) || data.vip.discount > 1 || !finite(data.vip.extraDrip)) throw new Error('无效的 VIP 报价')
  const paid = (['standard', 'plus', 'pro'] as const).map((id) => {
    const plan = data.plans?.[id]
    if (!plan || ![plan.monthlyRmb, plan.yearlyRmb, plan.welcomeBonus, plan.dailyDrip].every(finite)) throw new Error('无效的套餐报价')
    return {
      id, name: id[0]!.toUpperCase() + id.slice(1),
      monthlyRmb: rmbToYuan(plan.monthlyRmb), yearlyRmb: rmbToYuan(plan.yearlyRmb),
      welcomeBonus: plan.welcomeBonus, dailyDrip: plan.dailyDrip,
      features: [`首购红包 ${plan.welcomeBonus} 积分`, `每日 drip ${plan.dailyDrip} 积分`, '模型与工具以渠道、预设和权限配置为准'],
      featured: id === 'plus',
    }
  })
  return [FREE_PLAN, ...paid]
}

/** 兑换码输入组件 */
function RedeemInput({ onRedeemed }: { onRedeemed: () => Promise<void> }): React.ReactElement {
  const [code, setCode] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const redeemRef = React.useRef(false)

  const handleRedeem = React.useCallback(async () => {
    const trimmed = code.trim()
    if (redeemRef.current) return
    if (!trimmed) {
      toast.error('请输入兑换码')
      return
    }
    redeemRef.current = true
    setLoading(true)
    try {
      const result = await redeemCredits(trimmed)
      if (result.kind === 'unauthenticated') {
        toast.error('未登录，请先登录')
        return
      }
      if (result.kind === 'failed') {
        toast.error(result.message || '兑换失败')
        return
      }
      await onRedeemed()
      toast.success(result.data.description || '兑换成功！套餐与积分已刷新')
      setCode('')
    } catch {
      toast.error('兑换失败，请检查网络后重试')
    } finally {
      redeemRef.current = false
      setLoading(false)
    }
  }, [code, onRedeemed])

  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        aria-label="兑换码"
        type="text"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleRedeem() }}
        placeholder="输入兑换码"
        className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-colors"
        disabled={loading}
      />
      <button
        onClick={handleRedeem}
        disabled={loading || !code.trim()}
        className="rounded-lg bg-primary text-primary-foreground px-4 py-2 text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {loading ? '兑换中...' : '兑换'}
      </button>
    </div>
  )
}

export function SubscriptionSettings(): React.ReactElement {
  const { reload: reloadCredits } = useCreditsLoader(60_000)
  const inviteCode = useAtomValue(inviteCodeAtom)

  const [plans, setPlans] = React.useState<PlanDef[]>([FREE_PLAN])
  const [billingCycle, setBillingCycle] = React.useState<BillingCycle>('monthly')
  const [pricing, setPricing] = React.useState<PricingData | null>(null)
  const [adminWechat, setAdminWechat] = React.useState('')
  const [pricingLoading, setPricingLoading] = React.useState(true)
  const awaitingPricing = pricingLoading && !pricing
  const [pricingError, setPricingError] = React.useState(false)
  const [purchasing, setPurchasing] = React.useState(false)
  const purchasingRef = React.useRef(false)
  const alive = React.useRef(true)
  const pricingRequest = React.useRef(0)
  const [purchaseState, setPurchaseState] = React.useState<PurchaseState | null>(null)

  const loadPricing = React.useCallback(async () => {
    const request = ++pricingRequest.current
    setPricingLoading(true)
    setPricingError(false)
    try {
      const data = await requestSubscriptionPricing()
      if (request !== pricingRequest.current) return
      if (!data) throw new Error('价格未返回')
      const nextPlans = buildPlans(data)
      setPlans(nextPlans)
      setPricing(data)
      setAdminWechat(data.adminWechat || '')
    } catch {
      if (request === pricingRequest.current) {
        setPricingError(true)
        setPricing(null)
        setPlans([FREE_PLAN])
      }
    } finally {
      if (request === pricingRequest.current) setPricingLoading(false)
    }
  }, [])

  React.useEffect(() => {
    alive.current = true
    void loadPricing()
    return () => { alive.current = false; pricingRequest.current += 1 }
  }, [loadPricing])

  const vipFeatures = React.useMemo(() => [
    '终身买断，一次付费永久有效',
    `套餐购买 ${(pricing ? pricing.vip.discount * 10 : 0).toLocaleString()} 折`,
    `每日额外 +${pricing?.vip.extraDrip ?? 0} drip`,
    '需另购套餐（VIP 不替代套餐）',
  ], [pricing])

  const copyWechat = React.useCallback(async (note?: string) => {
    try {
      await navigator.clipboard.writeText(adminWechat)
      toast.success(`已复制微信号 ${adminWechat}${note ? `，备注「${note}」` : ''}`)
    } catch {
      toast.error('复制失败，请手动复制微信号 ' + adminWechat)
    }
  }, [adminWechat])

  const startPurchase = React.useCallback(async (input: Omit<SubscriptionPurchaseInput, 'payType'> & { label: string }) => {
    if (!pricing || pricingLoading || pricingError || purchasingRef.current || purchaseState) return
    purchasingRef.current = true
    setPurchasing(true)
    try {
      const result = await createSubscriptionPurchase({
        product: input.product, plan: input.plan, cycle: input.cycle, payType: 'wxpay',
      })
      if (result.kind === 'unauthenticated') {
        toast.error('未登录，请先登录')
        return
      }
      if (result.kind === 'failed') {
        toast.error(result.message || '创建订单失败，请稍后重试')
        return
      }
      if (!alive.current) return
      const data = result.data

      if (data.payInfo?.method === 'manual') {
        if (data.payInfo.adminWechat) {
          await navigator.clipboard.writeText(data.payInfo.adminWechat).catch(() => {})
          toast.success(`订单已创建，请联系管理员微信 ${data.payInfo.adminWechat} 完成支付`)
        } else {
          toast.info('订单已创建，请联系管理员完成支付')
        }
        return
      }

      if (!data.orderId) {
        toast.error('创建订单失败，请稍后重试')
        return
      }
      setPurchaseState({ orderId: data.orderId, label: input.label, qrcode: data.payInfo?.qrcode || '' })
      if (data.payInfo?.payUrl) {
        await openCreditsPaymentPage(data.payInfo.payUrl).catch(() => {
          toast.info('支付页已生成，请在浏览器中完成支付')
        })
      }

      const readStatus = await createSubscriptionStatusReader(data.orderId)
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5000))
        if (!alive.current) return
        const status = await readStatus?.()
        if (!alive.current) return
        if (status?.status === 'paid') {
          await reloadCredits()
          setPurchaseState(null)
          toast.success(`${input.label} 已开通`)
          return
        }
        if (status?.status === 'cancelled' || status?.status === 'expired') {
          setPurchaseState(null)
          toast.error('订单未完成支付')
          return
        }
      }
      toast.info('仍在等待支付结果，可稍后刷新额度查看')
    } catch {
      if (alive.current) toast.error('购买失败，请检查网络后重试')
    } finally {
      purchasingRef.current = false
      if (alive.current) setPurchasing(false)
    }
  }, [pricing, pricingLoading, pricingError, purchaseState, reloadCredits])

  const checkPendingOrder = async (): Promise<void> => {
    if (!purchaseState || purchasingRef.current) return
    purchasingRef.current = true
    setPurchasing(true)
    try {
      const read = await createSubscriptionStatusReader(purchaseState.orderId)
      const status = await read?.()
      if (!alive.current) return
      if (status?.status === 'paid') {
        await reloadCredits()
        setPurchaseState(null)
        toast.success('支付已确认，账户权益已刷新')
      } else if (status?.status === 'cancelled' || status?.status === 'expired') {
        setPurchaseState(null)
        toast.info('订单已结束，可重新购买')
      } else toast.info(status ? '订单仍待支付' : '订单状态暂不可用，请重试')
    } catch { toast.error('订单查询失败，请重试') }
    finally { purchasingRef.current = false; if (alive.current) setPurchasing(false) }
  }

  const handleSubscribe = React.useCallback(async (plan: PlanDef, cycle: 'monthly' | 'yearly') => {
    await startPurchase({ product: 'subscription', plan: plan.id, cycle, label: `${plan.name} ${cycle === 'yearly' ? '年付' : '月付'}` })
  }, [startPurchase])

  const handleBuyVip = React.useCallback(async () => {
    await startPurchase({ product: 'vip', label: 'VIP 终身会员' })
  }, [startPurchase])

  return (
    <div className="subscription-settings min-w-0 space-y-8">
      {/* ---- 四档定价卡 ---- */}
      <SettingsSection title="套餐方案" description="不同套餐提供不同积分额度，可随时调整订阅周期。价格与权益来自当前服务端配置。" action={
        <Button variant="outline" size="sm" onClick={() => void loadPricing()} disabled={pricingLoading || purchasing}>
          <RefreshCw size={14} className={pricingLoading ? 'animate-spin' : ''} />刷新
        </Button>
      }>
        {pricingError && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-l-2 border-destructive pl-3 text-sm">
            <span className="text-destructive">价格加载失败，套餐和 VIP 购买暂不可用。</span>
            <Button variant="outline" size="sm" onClick={() => void loadPricing()}>重试价格</Button>
          </div>
        )}
        <div className="flex justify-center">
          <div role="group" aria-label="订阅周期" className="inline-flex rounded-full bg-muted p-1">
            {(['monthly', 'yearly'] as const).map((cycle) => (
              <button key={cycle} type="button" aria-pressed={billingCycle === cycle} onClick={() => setBillingCycle(cycle)} className={cn('min-w-24 rounded-full px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', billingCycle === cycle ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                {cycle === 'monthly' ? '月付' : '年付'}
              </button>
            ))}
          </div>
        </div>
        {awaitingPricing ? <PlanSkeletons /> : !pricingError && <div aria-busy={pricingLoading} className={PLAN_GRID}>
          {plans.map((plan, index) => {
            const price = billingCycle === 'yearly' ? plan.yearlyRmb : plan.monthlyRmb
            const cadence = billingCycle === 'yearly' ? '年' : '月'
            return (
            <div key={plan.id} className={cn(PLAN_CARD, plan.featured ? 'border-primary bg-primary/[0.045] ring-1 ring-primary/25' : 'border-surface-border/70 bg-card')}>
              <span className="absolute left-4 top-4 text-xs font-semibold tabular-nums text-muted-foreground">0{index + 1}</span>
              {plan.featured && <span className="absolute right-3 top-3 rounded-full bg-primary/10 px-2 py-1 text-[11px] font-semibold text-primary">最常用</span>}
              <PlanGlyph plan={plan} />
              <h3 className="text-2xl font-bold">{plan.name}</h3>
              <div className="mb-4 mt-2 flex min-h-12 items-baseline gap-1">
                <span className="text-base font-medium">¥</span>
                <span className="text-3xl font-semibold tabular-nums">{price.toLocaleString()}</span>
                <span className="whitespace-nowrap text-sm text-muted-foreground">/ {cadence}</span>
              </div>
              <dl className="mb-5 flex-1 border-t border-surface-border/70 text-sm">
                <div className="flex min-h-12 items-center justify-between gap-2 border-b border-surface-border/70">
                  <dt className="text-muted-foreground">首购红包</dt><dd className="text-right font-semibold tabular-nums">{plan.welcomeBonus ? `${plan.welcomeBonus.toLocaleString()} 积分` : '无'}</dd>
                </div>
                <div className="flex min-h-12 items-center justify-between gap-2 border-b border-surface-border/70">
                  <dt className="text-muted-foreground">每日领取</dt><dd className="text-right font-semibold tabular-nums">{plan.dailyDrip ? `${plan.dailyDrip.toLocaleString()} 积分` : '无'}</dd>
                </div>
                {plan.features.slice(2).map((feature) => <div key={feature} className="py-2 text-xs leading-relaxed text-muted-foreground">{feature}</div>)}
              </dl>
              {plan.id === 'free' ? (
                <div className="flex min-h-11 items-center justify-between rounded-full bg-muted px-4 text-sm font-medium text-muted-foreground">免费方案<Check size={17} aria-hidden="true" /></div>
              ) : (
                <button type="button" onClick={() => handleSubscribe(plan, billingCycle)} disabled={purchasing || !!purchaseState || pricingLoading || !!pricingError} className={cn('flex min-h-11 w-full items-center justify-between rounded-full px-3 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50', plan.featured ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'border border-surface-border bg-background text-foreground hover:bg-muted')}>
                  <span>{purchasing ? '处理中…' : `升级到 ${plan.name}`}</span><span aria-hidden="true">→</span>
                </button>
              )}
            </div>
            )
          })}
        </div>}
      </SettingsSection>

      {/* ---- 待支付订单 ---- */}
      {purchaseState && (
        <div role="status" className="rounded-lg border border-primary/30 bg-primary/5 p-4 flex flex-wrap items-center gap-4">
          {purchaseState.qrcode ? (
            <img src={purchaseState.qrcode} alt="支付二维码" className="size-28 rounded bg-white object-contain" />
          ) : (
            <Loader2 size={22} className="animate-spin text-primary" />
          )}
          <div className="min-w-0">
            <div className="text-sm font-semibold">等待支付：{purchaseState.label}</div>
            <div className="mt-1 text-xs text-muted-foreground">完成支付后，权益会自动刷新。订单号：{purchaseState.orderId.slice(0, 8)}…</div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={purchasing} onClick={() => void checkPendingOrder()}>检查支付结果</Button>
              <Button size="sm" variant="ghost" disabled={purchasing} onClick={() => setPurchaseState(null)}>隐藏订单状态</Button>
            </div>
          </div>
        </div>
      )}

      {/* ---- 充值积分块（用户自助充值） ---- */}
      <RechargeSection pricingLoading={pricingLoading} />

      {/* ---- VIP 叠加层 ---- */}
      <SettingsSection title="VIP 终身会员" description="VIP 为叠加权益，不替代套餐">
        {awaitingPricing ? (
          <SkeletonGroup label="正在加载会员权益" className="flex items-start justify-between gap-4 border-y border-border py-4">
            <div className="flex flex-1 flex-col gap-3">
              <Skeleton width="40%" height={24} />
              {[0, 1, 2, 3].map(row => <Skeleton key={row} width="60%" height={12} />)}
            </div>
            <Skeleton width="6rem" height="2.5rem" />
          </SkeletonGroup>
        ) : <div className="flex flex-wrap items-start justify-between gap-4 border-y border-border py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <Crown size={18} className="text-muted-foreground" />
              <span className="text-base font-bold">VIP 终身会员</span>
              <span className="text-lg font-semibold">{pricing ? `¥${rmbToYuan(pricing.vip.price)}` : '价格暂不可用'}</span>
            </div>
            {pricing && <ul className="space-y-1">
              {vipFeatures.map((f) => (
                <li key={f} className="flex items-start gap-1.5 text-xs text-foreground/70">
                  <Check size={12} className="mt-0.5 shrink-0 text-primary" />
                  {f}
                </li>
              ))}
            </ul>}
          </div>
          <button
            onClick={handleBuyVip}
            disabled={!pricing || pricingLoading || pricingError || purchasing || !!purchaseState}
            className="shrink-0 rounded-md bg-primary text-primary-foreground px-5 py-2 text-sm font-medium hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            购买 VIP
          </button>
        </div>}
      </SettingsSection>

      {/* ---- 兑换码 ---- */}
      <SettingsSection title={<span className="flex items-center gap-2"><Gift size={16} />兑换码</span>} description="管理员发放的套餐或积分兑换码">
        <RedeemInput onRedeemed={reloadCredits} />
      </SettingsSection>

      {/* ---- 团队版 banner ---- */}
      {adminWechat && <div className="border-y border-border py-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-full bg-green-500/15 flex items-center justify-center shrink-0">
            <Users size={18} className="text-green-600" />
          </div>
          <div>
            <div className="text-sm font-semibold text-foreground">Profer 团队版</div>
            <div className="text-xs text-muted-foreground mt-0.5">
              团队额度共享，联系微信号 {adminWechat} 开通
            </div>
          </div>
        </div>
        <button
          onClick={() => void copyWechat()}
          aria-label="复制管理员微信号" title="复制管理员微信号"
          className="shrink-0 rounded-md p-2 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
        >
          <Copy size={15} />
        </button>
      </div>}

      {/* ---- 邀请码 ---- */}
      {inviteCode && (
        <div className="border-b border-border pb-4 flex items-center justify-between gap-3">
          <div className="min-w-0 flex flex-wrap items-center gap-2 break-all">
            <Users size={16} className="text-muted-foreground" />
            <span className="text-sm">你的邀请码：<span className="font-mono font-bold">{inviteCode}</span></span>
          </div>
          <button
            aria-label="复制我的邀请码" title="复制我的邀请码"
            onClick={() => {
              void (async () => {
                try {
                  await navigator.clipboard.writeText(inviteCode)
                  toast.success('已复制邀请码')
                } catch {
                  toast.error('复制失败')
                }
              })()
            }}
            className="p-1.5 rounded-md hover:bg-muted transition-colors"
          >
            <Copy size={15} />
          </button>
        </div>
      )}
    </div>
  )
}
