import * as React from 'react'
import { AlertTriangle, Copy, MessageCircle, QrCode, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@profer/ui/primitives/dialog'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { startVisibleInterval } from '@/lib/visible-interval'
import type { PendingOrderItem, SubscriptionPurchaseResponse } from '@/domains/credits/credits-types'

export interface ManualOrder {
  orderId: string
  amountRmb: number
  label: string
  qrcode: string
  fixedAmount: boolean
  adminWechat: string
  createdAt?: number
}

/** 人工订单只接受服务端随单返回的收款图和应付金额，不能拿标价替代折后价。 */
export function scanOrder(data: SubscriptionPurchaseResponse, label: string, wechat: string): ManualOrder | null {
  const { orderId, amountRmb, payInfo, createdAt } = data
  if (payInfo?.method !== 'manual' || !payInfo.qrcode?.startsWith('data:image/png;base64,') ||
    !orderId?.trim() || !amountRmb || !Number.isSafeInteger(amountRmb) || amountRmb <= 0) return null
  return {
    orderId,
    label,
    amountRmb,
    qrcode: payInfo.qrcode,
    fixedAmount: payInfo.fixedAmount === true,
    adminWechat: payInfo.adminWechat?.trim() || wechat,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : undefined,
  }
}

/** 从服务端待支付订单列表恢复可重开的人工收款单。 */
export function scanPendingOrder(item: PendingOrderItem, wechat: string): ManualOrder | null {
  if (item.paymentMethod !== 'manual') return null
  return scanOrder({
    orderId: item.orderId,
    amountRmb: item.amountRmb,
    createdAt: item.createdAt,
    payInfo: item.payInfo,
  }, item.label, wechat)
}

interface ManualPaymentProps {
  order: ManualOrder
  createReader: (id: string) => Promise<(() => Promise<{ status?: string } | null>) | null>
  /** 订单已确认完结（已付款/已取消/已过期）时调用，用于清理待支付状态。 */
  onClose: () => void
  /** 用户收起弹窗（点遮罩/ESC/右上角关闭/稍后再付）时调用；不销毁订单，便于恢复。 */
  onMinimize?: () => void
  /** 用户主动取消尚未付款的人工订单；返回 true 表示取消成功。 */
  onCancelOrder?: (orderId: string) => Promise<boolean>
  reloadCredits: () => Promise<void>
}

async function copy(value: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    toast.success(`已复制${label}`)
  } catch { toast.error(`复制失败，请手动复制${label}`) }
}

function formatCreatedAt(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function ManualPaymentDialog({
  order,
  createReader,
  onClose,
  onMinimize,
  onCancelOrder,
  reloadCredits,
}: ManualPaymentProps): React.ReactElement {
  const [checking, setChecking] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const [confirmCancel, setConfirmCancel] = React.useState(false)
  const [status, setStatus] = React.useState<'initial' | 'pending' | 'error'>('initial')
  const [broken, setBroken] = React.useState(false)
  const active = React.useRef(false)
  const busy = React.useRef(false)
  const note = order.orderId.slice(0, 8).toUpperCase()
  const createdLabel = order.createdAt ? formatCreatedAt(order.createdAt) : ''

  // 查询仅读取后台核账结果；手动刷新与定时查询不能重复触发到账处理。
  const check = React.useCallback(async (userAction: boolean) => {
    if (busy.current || !active.current) return
    busy.current = true
    if (userAction) setChecking(true)
    try {
      const read = await createReader(order.orderId)
      const result = await read?.()
      if (!active.current) return
      if (result?.status === 'paid') {
        active.current = false
        onClose()
        toast.success(`${order.label} · 已确认到账`)
        void reloadCredits().catch(() => toast.info('请手动刷新账户权益'))
      } else if (result?.status === 'cancelled' || result?.status === 'expired') {
        active.current = false
        onClose()
        toast.info('订单已结束。如已付款，请联系管理员核对，不要重复付款。')
      } else if (result?.status === 'pending') {
        setStatus('pending')
      } else setStatus('error')
    } catch {
      if (active.current) setStatus('error')
    } finally {
      busy.current = false
      if (userAction && active.current) setChecking(false)
    }
  }, [createReader, order.label, order.orderId, onClose, reloadCredits])

  React.useEffect(() => {
    active.current = true
    // 页面隐藏时暂停轮询，切回前台后按原周期继续查询。
    const stop = startVisibleInterval(() => { void check(false) }, 15_000)
    return () => { active.current = false; stop() }
  }, [check])

  const handleConfirmCancel = React.useCallback(async () => {
    if (!onCancelOrder || cancelling) return
    setCancelling(true)
    try {
      const cancelled = await onCancelOrder(order.orderId)
      if (!active.current) return
      if (cancelled) {
        active.current = false
        onClose()
        toast.info('已取消未付款订单')
      }
    } finally {
      if (active.current) {
        setCancelling(false)
        setConfirmCancel(false)
      }
    }
  }, [cancelling, onCancelOrder, onClose, order.orderId])

  const dismiss = onMinimize ?? onClose

  return (
    <Dialog open onOpenChange={(open) => { if (!open) dismiss() }}>
      <DialogContent className="flex max-h-[90vh] w-[calc(100%-2rem)] max-w-sm flex-col gap-0 p-0">
        <ScrollRegion className="min-h-0 overflow-y-auto px-6 py-5">
          <DialogTitle className="pr-6 text-base">微信扫码付款</DialogTitle>
          <DialogDescription className="mt-1.5 text-xs">
            {order.label} · 人工确认后到账{createdLabel ? ` · 创建于 ${createdLabel}` : ''}
          </DialogDescription>
          <div className="my-4 text-center">
            <div className="mb-3 text-3xl font-semibold tracking-tight tabular-nums">¥{(order.amountRmb / 100).toFixed(2)}</div>
            {broken ? <p role="alert" className="text-sm text-destructive-text">收款码未能加载，请联系管理员。</p> : (
              <img src={order.qrcode} alt="微信收款码" onError={() => setBroken(true)} className="mx-auto size-48 rounded-xl bg-white p-2 shadow-sm" />
            )}
            <p className="mt-2 text-xs text-muted-foreground">
              {order.fixedAmount ? '定额码 · 扫码后请核对金额' : '通用码 · 扫码后请输入上方金额'}
            </p>
            <Button
              variant="ghost"
              size="sm"
              className="mt-2"
              aria-label={`复制付款备注 ${note}`}
              onClick={() => void copy(note, '付款备注')}
            >
              付款备注 <span className="select-text font-mono text-sm tracking-wider">{note}</span><Copy size={14} aria-hidden="true" />
            </Button>
            <div className="mt-1 flex items-center justify-center gap-1 text-xs text-muted-foreground">
              <span className="max-w-[200px] truncate select-text font-mono" title={order.orderId}>订单号：{order.orderId}</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-xs"
                aria-label={`复制完整订单号 ${order.orderId}`}
                onClick={() => void copy(order.orderId, '订单号')}
              >
                复制
              </Button>
            </div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {order.adminWechat ? '付款时请填写备注编号；已付请勿重复付款。' : '付款时请填写备注编号，已付请勿重复付款。'}
            </p>
          </div>
          {order.adminWechat && (
            <div className="rounded-lg bg-primary/5 px-3 py-2.5">
              <div className="flex items-center gap-2 text-sm font-medium">
                <MessageCircle size={16} className="text-primary" aria-hidden="true" />
                付款遇到问题或需加快核账，可联系管理员
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 text-xs">
                <span className="select-text text-muted-foreground">微信号：{order.adminWechat}</span>
                <Button size="sm" variant="link" className="h-6 px-0" onClick={() => void copy(order.adminWechat, '微信号')}>复制微信号</Button>
              </div>
            </div>
          )}
          {status === 'error' && (
            <p role="alert" className="mt-3 text-xs text-destructive-text">暂时无法查询，请稍后重试。</p>
          )}
          {status === 'pending' && (
            <p role="status" className="mt-3 text-xs text-muted-foreground">仍在等待人工确认，核实后将自动刷新。</p>
          )}
          <Button className="mt-4 w-full" disabled={checking || cancelling} onClick={() => void check(true)}>
            <RefreshCw size={15} className={checking ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden="true" />
            {checking ? '查询中…' : '查询支付状态'}
          </Button>
          <div className="mt-2 flex items-center justify-between gap-2">
            {onMinimize && (
              <Button variant="ghost" size="sm" className="text-xs text-muted-foreground" disabled={cancelling} onClick={onMinimize}>
                稍后再付（收起）
              </Button>
            )}
            {onCancelOrder && !confirmCancel && (
              <Button variant="ghost" size="sm" className="ml-auto text-xs text-muted-foreground hover:text-destructive-text" disabled={cancelling} onClick={() => setConfirmCancel(true)}>
                取消订单
              </Button>
            )}
          </div>
          {onCancelOrder && confirmCancel && (
            <div role="alertdialog" aria-label="确认取消订单" className="mt-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
              <p className="font-medium text-foreground">确认取消此未付款订单？</p>
              <p className="mt-1 leading-5 text-muted-foreground">若你已完成微信转账，请勿取消订单，否则可能影响人工核账。</p>
              <div className="mt-2.5 flex justify-end gap-2">
                <Button variant="outline" size="sm" disabled={cancelling} onClick={() => setConfirmCancel(false)}>保留订单</Button>
                <Button variant="destructive" size="sm" disabled={cancelling} onClick={() => void handleConfirmCancel()}>
                  {cancelling ? '取消中…' : '确认取消'}
                </Button>
              </div>
            </div>
          )}
        </ScrollRegion>
      </DialogContent>
    </Dialog>
  )
}

interface PendingManualOrderCardProps {
  order: ManualOrder
  onResume: () => void
  onCheck?: () => void
  checking?: boolean
  onCancelOrder?: (orderId: string) => Promise<boolean>
  onCancelled?: () => void
}

/**
 * 人工待支付订单恢复卡片（SubscriptionSettings 与 RechargeSection 共用一套实现）。
 * 弹窗收起、切页或重启后仍可在设置页重新打开收款码、复制备注或主动取消未付款订单。
 */
export function PendingManualOrderCard({
  order,
  onResume,
  onCheck,
  checking = false,
  onCancelOrder,
  onCancelled,
}: PendingManualOrderCardProps): React.ReactElement {
  const [confirmCancel, setConfirmCancel] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const note = order.orderId.slice(0, 8).toUpperCase()
  const createdLabel = order.createdAt ? formatCreatedAt(order.createdAt) : ''

  const handleCancel = React.useCallback(async () => {
    if (!onCancelOrder || cancelling) return
    setCancelling(true)
    try {
      const ok = await onCancelOrder(order.orderId)
      if (ok) {
        onCancelled?.()
        toast.info('已取消未付款订单')
      }
    } finally {
      setCancelling(false)
      setConfirmCancel(false)
    }
  }, [cancelling, onCancelOrder, onCancelled, order.orderId])

  return (
    <div role="status" className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
            <AlertTriangle size={15} className="shrink-0 text-primary" aria-hidden="true" />
            <span>待支付：{order.label}</span>
            <span className="font-semibold tabular-nums">¥{(order.amountRmb / 100).toFixed(2)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            <span>付款备注：<span className="select-text font-mono font-medium text-foreground">{note}</span></span>
            {createdLabel && <span>创建于 {createdLabel}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={onResume} disabled={cancelling}>
            <QrCode size={14} aria-hidden="true" />查看收款码
          </Button>
          {onCheck && (
            <Button size="sm" variant="outline" onClick={onCheck} disabled={checking || cancelling}>
              <RefreshCw size={14} className={checking ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden="true" />
              {checking ? '查询中…' : '查询支付状态'}
            </Button>
          )}
          {onCancelOrder && !confirmCancel && (
            <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive-text" disabled={cancelling} onClick={() => setConfirmCancel(true)}>
              取消订单
            </Button>
          )}
        </div>
      </div>
      {onCancelOrder && confirmCancel && (
        <div role="alertdialog" aria-label="确认取消订单" className="mt-3 rounded-md border border-destructive/30 bg-background p-3">
          <p className="font-medium text-foreground">确认取消此未付款订单？若已完成微信转账，请勿取消。</p>
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="outline" size="sm" disabled={cancelling} onClick={() => setConfirmCancel(false)}>保留订单</Button>
            <Button variant="destructive" size="sm" disabled={cancelling} onClick={() => void handleCancel()}>
              {cancelling ? '取消中…' : '确认取消'}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
