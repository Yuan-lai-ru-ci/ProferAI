/**
 * SidebarBalanceBar — 侧栏底部积分条
 *
 * 仅在代管模式（commercialMode）且已加载到余额时显示。
 * 积分 = 美元余额 × 10，纯展示层换算。
 * 随主题变化：正常态用 primary，低积分用琥珀色，耗尽用 destructive。
 * 点击进入「积分与用量」设置页。
 */
import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Coins } from 'lucide-react'
import { cn } from '@/lib/utils'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { showCreditsInSidebarAtom } from '@/atoms/ui-preferences'
import {
  creditsPointsAtom,
  creditCycleSummaryAtom,
  creditsLowAtom,
  creditsExhaustedAtom,
  isInOverdraftAtom,
  balancePackagePointsAtom,
  balanceReferralPointsAtom,
  balancePurchasedPointsAtom,
} from '@/atoms/credits-atoms'
import { useCreditsLoader } from '@/hooks/useCreditsLoader'

interface SidebarBalanceBarProps {
  collapsed?: boolean
}

/** 积分显示（保留 1 位小数） */
function formatPoints(n: number): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 1 }) + ' 积分'
}

export function SidebarBalanceBar({ collapsed = false }: SidebarBalanceBarProps): React.ReactElement | null {
  useCreditsLoader(60_000)

  const showCreditsInSidebar = useAtomValue(showCreditsInSidebarAtom)
  const points = useAtomValue(creditsPointsAtom)
  const cycleSummary = useAtomValue(creditCycleSummaryAtom)
  const isLow = useAtomValue(creditsLowAtom)
  const isExhausted = useAtomValue(creditsExhaustedAtom)
  const isOverdraft = useAtomValue(isInOverdraftAtom)
  const pkgPts = useAtomValue(balancePackagePointsAtom)
  const refPts = useAtomValue(balanceReferralPointsAtom)
  const purPts = useAtomValue(balancePurchasedPointsAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)

  // 用户可在「设置 → 使用偏好」中隐藏；默认保持原有显示行为。
  if (!showCreditsInSidebar || points === null) return null

  const openCredits = (): void => {
    setSettingsTab('credits')
    setSettingsOpen(true)
  }

  // 进度条必须与积分页一致，以服务端的当前结算周期分母计算；绝不混入历史累计消耗。
  const cycleTotalPoints = cycleSummary ? Math.round(cycleSummary.totalAllocated * 100) / 10 : null
  const remainingPct = cycleTotalPoints && cycleTotalPoints > 0
    ? Math.max(0, Math.min(100, Math.round((points / cycleTotalPoints) * 100)))
    : 0
  const cycleTooltip = cycleTotalPoints !== null
    ? `本周期: ${formatPoints(points)} / ${formatPoints(cycleTotalPoints)}（${remainingPct}%）`
    : '本周期额度同步中…'

  const tone = isOverdraft
    ? { text: 'text-destructive-text', bar: 'bg-destructive', track: 'bg-destructive/15', ring: 'border-destructive/40 bg-destructive/10 hover:bg-destructive/15' }
    : isExhausted
      ? { text: 'text-destructive-text', bar: 'bg-destructive', track: 'bg-destructive/15', ring: 'border-destructive/30 bg-destructive/5 hover:bg-destructive/10' }
      : isLow
        ? { text: 'text-warning-text', bar: 'bg-warning', track: 'bg-warning/15', ring: 'border-warning/30 bg-warning/5 hover:bg-warning/10' }
        : { text: 'text-foreground/85', bar: 'bg-primary', track: 'bg-primary/15', ring: 'border-surface-border/70 bg-foreground/[0.02] hover:bg-foreground/[0.05]' }

  const bucketTooltip = `套餐: ${pkgPts} | 返利: ${refPts} | 充值: ${purPts}`

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={openCredits}
        aria-label={`我的积分 ${formatPoints(points)}`}
        title={`我的积分 ${formatPoints(points)}\n${cycleTooltip}\n${bucketTooltip}${isOverdraft ? '\n已透支！' : isExhausted ? '（已耗尽）' : isLow ? '（偏低）' : ''}`}
        className="flex size-[36px] flex-none items-center justify-center rounded-lg transition-colors titlebar-no-drag hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
      >
        <Coins className={cn('size-[18px]', tone.text)} />
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={openCredits}
      aria-label={`我的积分 ${formatPoints(points)}，点击查看`}
      title={`我的积分 ${formatPoints(points)}\n${cycleTooltip}\n${bucketTooltip}${isOverdraft ? '\n已透支！请尽快充值' : ''}`}
      className={cn(
        'w-full flex flex-col gap-1.5 px-3 py-2 rounded-lg border transition-colors titlebar-no-drag text-left',
        tone.ring,
      )}
    >
      <div className="flex items-center gap-2">
        <Coins className={cn('size-3.5 shrink-0', tone.text)} />
        <span className="text-xs text-muted-foreground flex-1">
          {isOverdraft ? '积分已透支' : isExhausted ? '积分已耗尽' : isLow ? '积分偏低' : '我的积分'}
        </span>
        <span className={cn('text-[13px] font-medium tabular-nums', tone.text)}>
          {formatPoints(points)}
        </span>
      </div>
      <div className={cn('h-1 rounded-full overflow-hidden', tone.track)}>
        <div
          className={cn('h-full rounded-full transition-all duration-500', tone.bar)}
          style={{ width: `${cycleTotalPoints === null ? 0 : Math.max(2, remainingPct)}%` }}
        />
      </div>
    </button>
  )
}
