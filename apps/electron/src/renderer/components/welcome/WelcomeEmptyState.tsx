/**
 * WelcomeEmptyState — 对话/会话空状态引导
 *
 * 在没有会话时展示：
 * 1. 个性化时段问候
 * 2. 平台感知的小 Tips
 * 3. 调用方插槽（新会话居中布局里放输入框）
 *
 * 模式切换由左侧栏顶部的 Agent/Chat 开关负责；活跃热力图统一收敛到「我的画像」
 * （GlobalUsageCard，跨工作区聚合），这里不再重复展示。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Lightbulb } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DEFAULT_USER_NAME } from '../../../types/user-profile'
import { userProfileAtom } from '@/atoms/user-profile'

import { getRandomTip, getPlatform, type Tip } from '@/lib/tips'

/** 根据小时返回时段问候 */
function getGreeting(hour: number): string {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

export interface WelcomeEmptyStateProps {
  /**
   * 布局变体：
   * - `centered`（默认）：占满消息区，为底部输入框让位（向上偏移补偿）
   * - `inline`：作为「欢迎语 + 输入框」居中布局的一部分，自身不撑满、不偏移，
   *   由外层容器负责垂直居中
   */
  variant?: 'centered' | 'inline'
  /** 插槽：inline 变体用来放输入框，紧跟在问候语与 Tips 下方 */
  children?: React.ReactNode
}

/** Profer 几何徽记：与主应用图标同构，随当前主题前景色/纸面色自适应。 */
function ProferEmblem(): React.ReactElement {
  return (
    <div
      aria-hidden="true"
      className="flex size-11 items-center justify-center rounded-[22%] bg-foreground shadow-sm ring-1 ring-foreground/10"
    >
      <svg viewBox="0 0 100 100" className="size-7" fill="none">
        <rect x="16" y="14" width="68" height="68" rx="15" fill="hsl(var(--content-area))" />
        <rect x="51" y="32" width="33" height="50" fill="hsl(var(--foreground))" />
        <rect x="66" y="46" width="18" height="36" fill="hsl(var(--muted-foreground))" />
      </svg>
    </div>
  )
}

export function WelcomeEmptyState({ variant = 'centered', children }: WelcomeEmptyStateProps = {}): React.ReactElement {
  const inline = variant === 'inline'
  const userProfile = useAtomValue(userProfileAtom)

  // 稳定的随机 Tip（组件挂载时选一条）
  const [tip] = React.useState<Tip>(() => getRandomTip(getPlatform()))

  const hour = new Date().getHours()
  const greeting = getGreeting(hour)
  const displayName = userProfile.userName?.trim()

  return (
    <div
      className={cn(
        'welcome-empty-state flex flex-col items-center px-4',
        inline
          ? 'w-full gap-4'
          : 'h-full translate-y-[72px] justify-center gap-5 [@media(max-height:820px)]:translate-y-0 [@media(max-height:700px)]:gap-3.5',
      )}
    >
      <ProferEmblem />

      {/* 问候语：中文标题采用 Medium + 轻微负字距，保留纸面呼吸感 */}
      <h1 className="text-[28px] font-medium leading-[1.3] tracking-[-0.015em] text-foreground">
        {displayName && displayName !== DEFAULT_USER_NAME ? `${displayName}，${greeting}` : `${greeting}，今天想做点什么？`}
      </h1>

      {/* Tips：柔和胶囊承托，退到视觉第二层 */}
      <div className="flex max-w-full items-center gap-2 rounded-full border border-surface-border/50 bg-foreground/[0.03] px-3.5 py-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
        <Lightbulb size={13.5} className="flex-shrink-0 text-primary" />
        <span>{tip.text}</span>
      </div>

      {/* 插槽：inline 变体放输入框。
          justify-center 让调用方的 max-w 容器真正水平居中——普通块级子元素只会左对齐。 */}
      {children != null && <div className="mt-1 flex w-full justify-center">{children}</div>}
    </div>
  )
}
