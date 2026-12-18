import * as React from 'react'
import { Brain, ChevronRight, Zap } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Spinner } from '@profer/ui/primitives/spinner'
import { cn } from '@/lib/utils'
import { extractSkillNameFromTool, getToolDisplayName, getToolIcon } from './tool-utils'
import { getToolPhrase } from './tool-phrase'
import { StreamingActivityStatus } from '@/components/ai-elements/streaming-activity'
import { useStreamElapsed } from '@/hooks/use-stream-elapsed'
import type {
  SDKContentBlock,
  SDKToolUseBlock,
} from '@profer/shared'
import { canonicalAgentToolName, isGoalProposalToolName, isGoalUpdateToolName } from '@profer/shared'

interface ProcessBlockGroupProps {
  blocks: SDKContentBlock[]
  isStreaming?: boolean
  scrollAnchorId?: string
  keepExpandedAfterComplete: boolean
  // 该过程组是否为整条消息的末尾项：是则流式中保留最后一段为正常显示，
  // 否则（最终答案已作为后续兄弟块外置）整组统一弱化。
  isMessageTail?: boolean
  /**
   * 过程内容挂载状态变化。
   *
   * 上层据此决定何时推进渲染窗口的折叠边界：折叠会移走已渲染的段，
   * 只有内容真正不在 DOM 里（收起完成后）才推进才不会造成可见重排。
   */
  onContentVisibilityChange?: (visible: boolean) => void
  /** 用于摘要与工具图标的完整过程块；未传时退化为当前可见 blocks。 */
  summaryBlocks?: SDKContentBlock[]
  /** 本轮所有过程组的完整块集合，避免窗口裁剪导致运行步数少算。 */
  progressBlocks?: SDKContentBlock[]
  /** 本轮运行的绝对开始时间戳（epoch ms）。用于「持续 X 秒」计时跨会话切换/重挂载保持连续。 */
  startedAt?: number
  /**
   * 流式时是否显示「正在执行任务 · 已完成 N 步 · 持续 X 秒」状态条。
   * 运行中把文字外置后，一轮可能出现多个过程组；只让最后一个（尾部/当前推进点）
   * 显示状态条，其余渲染为折叠摘要行，避免冒出多条「正在执行任务」。缺省 true。
   */
  showLiveStatus?: boolean
  children: React.ReactNode
}

const MAX_PROCESS_GROUP_ICONS = 4
const PROCESS_GROUP_COLLAPSE_DURATION_MS = 220

export { buildAssistantTurnRenderItems, buildCompletedToolResultIds } from './render-block-derivation'
export type { AssistantTurnRenderItem, IndexedContentBlock } from './render-block-derivation'

export function countCompletedProcessSteps(blocks: readonly SDKContentBlock[], hasCurrentActivity: boolean): number {
  const stepCount = blocks.filter(block => block.type === 'tool_use' || block.type === 'thinking').length
  return Math.max(0, stepCount - (hasCurrentActivity ? 1 : 0))
}

export function buildProcessGroupSummary(blocks: SDKContentBlock[]): string {
  let toolCount = 0
  let thinkingCount = 0
  let messageCount = 0

  for (const block of blocks) {
    if (block.type === 'tool_use') {
      if (isGoalUpdateToolName((block as SDKToolUseBlock).name) || isGoalProposalToolName((block as SDKToolUseBlock).name)) continue
      toolCount += 1
    } else if (block.type === 'thinking') {
      // 思考与正文分开计数：思考是可读 CoT 时的主内容，笼统写「消息」会让用户
      // 在过程组里找不到自己期待的思考块（历史上就出现过「N 条消息」展开却空无一物）。
      thinkingCount += 1
    } else if (block.type === 'text') {
      messageCount += 1
    }
  }

  const parts: string[] = []
  if (toolCount > 0) parts.push(`${toolCount} 次工具调用`)
  if (thinkingCount > 0) parts.push(`${thinkingCount} 段思考`)
  if (messageCount > 0) parts.push(`${messageCount} 条消息`)
  const summary = parts.join('，') || '过程'
  return `执行过程：${summary}`
}

export function buildProcessGroupToolNames(blocks: SDKContentBlock[]): string[] {
  const toolNames: string[] = []
  const seen = new Set<string>()

  for (const block of blocks) {
    if (block.type !== 'tool_use') continue
    const toolBlock = block as SDKToolUseBlock
    if (isGoalUpdateToolName(toolBlock.name) || isGoalProposalToolName(toolBlock.name)) continue
    if (seen.has(toolBlock.name)) continue
    seen.add(toolBlock.name)
    toolNames.push(toolBlock.name)
  }

  return toolNames
}

/** 折叠摘要行里的一个工具徽标 */
export interface ProcessGroupToolBadge {
  /** 去重键：Skill 按 Skill 名去重，其他工具按工具名去重。 */
  key: string
  icon: LucideIcon
  label: string
}

/** Skill 徽标：本轮确实用到了技能的唯一可见证据（Pi 的读 SKILL.md 与 Claude 的 Skill 工具归一到此）。 */
export function isSkillBadge(badge: ProcessGroupToolBadge): boolean {
  return badge.key === 'Skill' || badge.key.startsWith('Skill:')
}

/**
 * 构建折叠摘要行的工具徽标。
 *
 * Pi Runtime 没有独立的 Skill 工具，Skill 是通过 read 读取 `SKILL.md` 生效的；
 * Claude 走 SDK 的 `Skill` 工具。两端在这里归并为同一种 Skill 徽标（闪电图标），
 * 而不是几个看起来一模一样的文件图标。每个 Skill 单独占一个徽标（按名字去重）。
 */
export function buildProcessGroupToolBadges(blocks: SDKContentBlock[]): ProcessGroupToolBadge[] {
  const badges: ProcessGroupToolBadge[] = []
  const seen = new Set<string>()

  for (const block of blocks) {
    if (block.type !== 'tool_use') continue
    const toolBlock = block as SDKToolUseBlock
    if (isGoalUpdateToolName(toolBlock.name) || isGoalProposalToolName(toolBlock.name)) continue

    const skillName = extractSkillNameFromTool(toolBlock.name, toolBlock.input ?? {})
    // 没拿到技能名的 Skill 工具调用仍然算一次技能使用，不能退化成普通扳手图标。
    const isSkillTool = !skillName && canonicalAgentToolName(toolBlock.name).toLowerCase() === 'skill'
    const key = skillName ? `Skill:${skillName}` : isSkillTool ? 'Skill' : toolBlock.name
    if (seen.has(key)) continue
    seen.add(key)

    badges.push(
      skillName
        ? { key, icon: Zap, label: `使用技能：${skillName}` }
        : isSkillTool
          ? { key, icon: Zap, label: '使用技能' }
          : { key, icon: getToolIcon(toolBlock.name), label: getToolDisplayName(toolBlock.name) },
    )
  }

  return badges
}

/**
 * 图标位有限时的取舍：Skill 徽标优先保留，其余按首次出现顺序填充，最后恢复原顺序。
 *
 * 长会话里工具种类很容易超过 4 个；如果只是 `slice(0, 4)`，本轮真正用到的 Skill
 * 会被挤进「+N」——那正是「闪电标识看不见」的来源。
 */
export function selectVisibleToolBadges(
  badges: readonly ProcessGroupToolBadge[],
  max: number = MAX_PROCESS_GROUP_ICONS,
): { visible: ProcessGroupToolBadge[]; hidden: number } {
  if (badges.length <= max) return { visible: [...badges], hidden: 0 }
  const picked = new Set<ProcessGroupToolBadge>()
  for (const badge of badges) {
    if (picked.size >= max) break
    if (isSkillBadge(badge)) picked.add(badge)
  }
  for (const badge of badges) {
    if (picked.size >= max) break
    picked.add(badge)
  }
  const visible = badges.filter((badge) => picked.has(badge))
  return { visible, hidden: badges.length - visible.length }
}

export function ProcessBlockGroup({ blocks, isStreaming, scrollAnchorId, keepExpandedAfterComplete, isMessageTail = false, onContentVisibilityChange, summaryBlocks, progressBlocks, startedAt, showLiveStatus = true, children }: ProcessBlockGroupProps): React.ReactElement {
  // 折叠只由显式意图驱动：默认态取「保持展开」偏好，之后只响应用户手动展开/收起。
  // 旧的「流式自动展开 + 完成后倒计时自动收起」已弃置——一行摘要体系下，
  // 过程中或完成后自动收起会在阅读时把内容抽走，收益为零。
  const shouldExpandByDefault = keepExpandedAfterComplete
  const [expanded, setExpanded] = React.useState(shouldExpandByDefault)
  const [shouldRenderContent, setShouldRenderContent] = React.useState(shouldExpandByDefault)
  const userToggledRef = React.useRef(false)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const [measuredHeight, setMeasuredHeight] = React.useState<number | undefined>(undefined)

  // 偏好变化时校准默认态；用户手动展开/收起过就以用户为准，不再被偏好覆盖。
  React.useEffect(() => {
    if (!userToggledRef.current) setExpanded(keepExpandedAfterComplete)
  }, [keepExpandedAfterComplete])

  // 上报内容是否真的在 DOM 里。用 shouldRenderContent 而不是 expanded：
  // 折叠动画期间内容还挂着，动画结束卸载后才算不可见。
  React.useEffect(() => {
    onContentVisibilityChange?.(shouldRenderContent)
  }, [shouldRenderContent, onContentVisibilityChange])

  // 折叠前测量一次高度；减少动态效果时直接卸载，避免无意义的布局动画和等待。
  React.useEffect(() => {
    if (expanded) {
      setShouldRenderContent(true)
      setMeasuredHeight(undefined)
      return
    }

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setShouldRenderContent(false)
      setMeasuredHeight(undefined)
      return
    }

    // 折叠时：先测量当前高度，触发 height 过渡动画，动画结束后卸载 DOM
    const el = contentRef.current
    let frame: number | undefined
    if (el) {
      const h = el.scrollHeight
      setMeasuredHeight(h)
      // 展开/卸载会取消旧帧，避免迟到的折叠写入覆盖新状态。
      frame = requestAnimationFrame(() => setMeasuredHeight(0))
    }

    const timer = window.setTimeout(() => setShouldRenderContent(false), PROCESS_GROUP_COLLAPSE_DURATION_MS)
    return () => {
      window.clearTimeout(timer)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [expanded])

  const summary = React.useMemo(
    () => buildProcessGroupSummary(summaryBlocks ?? blocks),
    [summaryBlocks, blocks],
  )
  const { visible: visibleToolBadges, hidden: hiddenToolCount } = React.useMemo(
    () => selectVisibleToolBadges(buildProcessGroupToolBadges(summaryBlocks ?? blocks)),
    [summaryBlocks, blocks],
  )

  // 内容区子项渲染策略：
  // - 流式中：每个新块有入场动画，最新一段（消息末尾过程组的最后一个 child）保持正常显示，
  //   其余步骤轻微弱化以引导视觉重心到最下方。
  // - 流式结束后用户展开：所有内容以正常颜色显示，无动画。
  const childArray = React.Children.toArray(children)
  const renderContentChildren = (): React.ReactNode =>
    childArray.map((child, i) => {
      const isLast = i === childArray.length - 1
      const dimmed = isStreaming && !(isMessageTail && isLast)
      return (
        <div
          key={React.isValidElement(child) ? child.key : i}
          className={cn(
            dimmed && 'opacity-80',
            isStreaming && 'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 motion-safe:duration-200',
          )}
        >
          {child}
        </div>
      )
    })

  // 流式中且收起时：「正在执行任务 · 已完成 N 步 · 持续 X 秒」+ 当前步骤一行。
  const liveStatusVisible = !!isStreaming && !expanded && showLiveStatus
  const elapsedSeconds = useStreamElapsed(!!isStreaming, liveStatusVisible, startedAt)
  const currentBlock = blocks[blocks.length - 1]
  const currentActivity = React.useMemo(() => {
    if (!currentBlock) return null
    if (currentBlock.type === 'thinking') return { icon: Brain, label: '正在思考…' }
    if (currentBlock.type !== 'tool_use') return null
    const tool = currentBlock as SDKToolUseBlock
    return { icon: getToolIcon(tool.name), label: getToolPhrase(tool.name, tool.input ?? {}).loadingLabel }
  }, [currentBlock])
  const completedSteps = React.useMemo(
    () => countCompletedProcessSteps(progressBlocks ?? blocks, !!currentActivity),
    [progressBlocks, blocks, currentActivity],
  )
  const toggleExpanded = (): void => {
    userToggledRef.current = true
    setExpanded((prev) => !prev)
  }

  return (
    <div className="space-y-1.5">
      {liveStatusVisible ? (
        <div data-scroll-anchor={scrollAnchorId} data-tail-activity={isMessageTail && !shouldRenderContent && currentActivity ? true : undefined}>
          <StreamingActivityStatus
            completedSteps={completedSteps}
            elapsedSeconds={elapsedSeconds}
            current={currentActivity}
            onExpand={toggleExpanded}
          />
        </div>
      ) : (
      <button
        data-scroll-anchor={scrollAnchorId}
        type="button"
        aria-expanded={expanded}
        className={cn(
          'flex max-w-full items-center gap-2 py-0.5 text-left transition-opacity group',
          'hover:opacity-70',
        )}
        onClick={toggleExpanded}
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-muted-foreground/40 motion-safe:transition-transform motion-safe:duration-150',
            expanded && 'rotate-90',
          )}
        />
        <span className="min-w-0 truncate text-[14px] text-muted-foreground">{summary}</span>
        {/* 折叠状态下的活动提示：过程收起时也必须能看出这一轮仍在运行。 */}
        {isStreaming && <Spinner size="sm" aria-hidden="true" className="shrink-0 text-primary/60" />}
        {visibleToolBadges.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground/60">
            {visibleToolBadges.map((badge) => {
              const ToolIcon = badge.icon
              return (
                <ToolIcon
                  key={badge.key}
                  className={cn('size-3.5', isSkillBadge(badge) && 'text-primary/70')}
                  aria-label={badge.label}
                />
              )
            })}
            {hiddenToolCount > 0 && (
              <span className="text-[11px] tabular-nums text-muted-foreground/60">
                +{hiddenToolCount}
              </span>
            )}
          </span>
        )}
      </button>
      )}

      {shouldRenderContent && (
        <div
          ref={contentRef}
          className="overflow-hidden motion-reduce:!transition-none"
          style={{
            height: measuredHeight !== undefined ? `${measuredHeight}px` : 'auto',
            opacity: expanded ? 1 : 0,
            transition: measuredHeight !== undefined
              ? `height ${PROCESS_GROUP_COLLAPSE_DURATION_MS}ms ease-out, opacity ${PROCESS_GROUP_COLLAPSE_DURATION_MS}ms ease-out`
              : `opacity ${PROCESS_GROUP_COLLAPSE_DURATION_MS}ms ease-out`,
          }}
        >
          <div className="space-y-2">
            {renderContentChildren()}
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                className="flex shrink-0 items-center gap-1 text-xs text-foreground/40 hover:text-foreground/70 transition-colors"
                onClick={() => {
                  userToggledRef.current = true
                  setExpanded(false)
                }}
              >
                <ChevronRight className="size-3 -rotate-90" />
                <span>收起</span>
              </button>
              <div aria-hidden="true" className="min-w-0 flex-1 border-t-2 border-dashed border-border/60" />
            </div>
            </div>
          </div>
        )}
      </div>
  )
}
