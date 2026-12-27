import { Button } from '@profer/ui/primitives/button'
import { confirmAction } from '@/atoms/confirm-dialog-atom'
import { EmptyState as SharedEmptyState } from '@profer/ui/primitives/empty-state'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
/**
 * 定时任务列表视图（codex Automations 风格）
 *
 * 由侧边栏 Automations 入口触发显示，全屏占据中间内容区（隐藏 TabBar）。
 *
 * 结构：
 * - 内容：分组列表（页标题与「+ 新建」按钮由规划中心提供）
 *   - Current（启用中）：active=true
 *   - Paused（已暂停 / 草稿）：active=false
 * - 每行：名称 + prompt 摘要 + 调度文案
 * - 点击行 → 通过 automationFormAtom 打开编辑表单 overlay
 */

import * as React from 'react'
import * as automationApi from '@/domains/automation/automation-api'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Clock, Pause, Play, Power, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { AutomationRecommendations } from './AutomationRecommendations'
import type { Recommendation } from '@profer/shared'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { agentWorkspacesAtom } from '@/atoms/agent-atoms'
import {
  automationsAtom,
  automationFormAtom,
  automationToDraft,
  createEmptyDraft,
} from '@/atoms/automation-atoms'
import type { Automation } from '@profer/shared'

/** 把调度配置格式化为可读文案 */
interface ScheduleText {
  summary: string
  detail?: string
}

/**
 * 列表右栏须保持紧凑，避免多时刻文字溢出覆盖任务摘要；完整计划由 hover 提示提供。
 */
function formatSchedule(a: Automation): ScheduleText {
  if (a.scheduleType === 'once') return { summary: a.scheduledAt ? new Date(a.scheduledAt).toLocaleString() : '一次执行' }
  const times = Array.isArray(a.timeOfDay) ? a.timeOfDay : a.timeOfDay ? [a.timeOfDay] : []
  const timesStr = (times.length ? times : ['09:00']).join(' / ')
  const timeSummary = times.length > 1 ? `${times.length} 个时刻` : timesStr

  if (a.scheduleType === 'daily') {
    return { summary: `每天 ${timeSummary}`, detail: `每天 ${timesStr}` }
  }
  if (a.scheduleType === 'weekly') {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    const days = (Array.isArray(a.dayOfWeek) ? a.dayOfWeek : a.dayOfWeek !== undefined ? [a.dayOfWeek] : [1])
      .map((d) => names[d])
      .join('')
    return { summary: `每${days} ${timeSummary}`, detail: `每${days} ${timesStr}` }
  }
  if (a.scheduleType === 'monthly') {
    const doms = (Array.isArray(a.dayOfMonth) ? a.dayOfMonth : a.dayOfMonth !== undefined ? [a.dayOfMonth] : [1])
    const domStr = doms.length <= 3 ? doms.map((d) => `${d} 号`).join(' / ') : `${doms.length} 个日期`
    const hasShort = doms.some((d) => d >= 29)
    const suffix = hasShort ? '（短月落在最后一天）' : ''
    return { summary: `每月 ${domStr} ${timeSummary}`, detail: `每月 ${domStr} ${timesStr}${suffix}` }
  }
  const min = a.intervalMinutes
  if (min < 60) return { summary: `每 ${min} 分钟` }
  if (min < 1440) return { summary: `每 ${min / 60} 小时` }
  return { summary: `每 ${min / 1440} 天` }
}

export function AutomationsListView({ embedded = false, scope = 'all' }: { embedded?: boolean; scope?: string } = {}): React.ReactElement {
  const all = useAtomValue(automationsAtom)
  const automations = React.useMemo(() => all.filter(a => scope === 'all' || (a.workspaceId ?? 'inbox') === scope), [all, scope])
  const setAutomations = useSetAtom(automationsAtom)
  const setForm = useSetAtom(automationFormAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  /** 预设 ID → 名称 映射（跨工作区合并，列表 badge 展示用） */
  const [presetNames, setPresetNames] = React.useState<Map<string, string>>(new Map())
  const [recommendations, setRecommendations] = React.useState<Recommendation[]>([])

  React.useEffect(() => {
    let cancelled = false
    const slugs = new Set(
      automations
        .map((a) => workspaces.find((w) => w.id === a.workspaceId)?.slug)
        .filter((s): s is string => !!s),
    )
    for (const slug of slugs) {
      void automationApi.listAgentPresets(slug)
        .then((ps) => {
          if (cancelled) return
          setPresetNames((prev) => {
            const next = new Map(prev)
            for (const p of ps) next.set(p.id, p.name)
            return next
          })
        })
        .catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [automations, workspaces])

  const refreshList = React.useCallback(async () => {
    const list = await automationApi.listAutomations()
    setAutomations(list)
    // 推荐是派生结果：Core 断线或刷新失败不应连带丢掉任务列表，也不能冒泡成未处理异常。
    try { setRecommendations(await automationApi.refreshRecommendations()) }
    catch (error) { console.warn('[定时任务] 推荐刷新失败:', error) }
  }, [setAutomations])

  React.useEffect(() => {
    const refresh = (): void => {
      void refreshList().catch((error: unknown) => {
        console.error('[定时任务] 列表加载失败:', error)
        toast.error('定时任务加载失败', { description: error instanceof Error ? error.message : String(error) })
      })
    }
    refresh()
    return automationApi.onRecommendationsChanged(refresh)
  }, [refreshList])

  const current = automations.filter((a) => a.active)
  const paused = automations.filter((a) => !a.active)

  const handleCreate = (): void => {
    // 自动命名「定时任务 N」：取现有最大 X + 1
    let maxN = 0
    for (const a of automations) {
      const m = /^定时任务\s*(\d+)$/.exec(a.name.trim())
      if (m) maxN = Math.max(maxN, Number(m[1]))
    }
    const draft = createEmptyDraft()
    if (scope !== 'all' && scope !== 'inbox') draft.workspaceId = scope
    draft.name = `定时任务 ${maxN + 1}`
    setForm({ open: true, draft })
  }

  const handleEdit = (a: Automation): void => {
    setForm({ open: true, draft: automationToDraft(a) })
  }

  return (
    <div className={cn('h-full flex flex-col overflow-hidden', embedded && 'rounded-b-2xl bg-card')}>
      <ScrollRegion className="flex-1 min-h-0 overflow-y-auto">
        {recommendations.length > 0 && (
          <div className="w-full px-2 pt-2">
            <AutomationRecommendations recommendations={recommendations} onRefresh={refreshList} />
          </div>
        )}
        {automations.length === 0 ? (
          <EmptyState onCreate={handleCreate} />
        ) : (
          <div className="flex flex-col gap-8 w-full px-2 pb-8 pt-2">
            {current.length > 0 && (
              <Section title="启用中" automations={current} onEdit={handleEdit} onRefresh={refreshList} variant="active" presetNames={presetNames} />
            )}
            {paused.length > 0 && (
              <Section title="已暂停" automations={paused} onEdit={handleEdit} onRefresh={refreshList} variant="paused" presetNames={presetNames} />
            )}
          </div>
        )}
      </ScrollRegion>
    </div>
  )
}

interface SectionProps {
  title: string
  automations: Automation[]
  onEdit: (a: Automation) => void
  onRefresh: () => Promise<void>
  variant: 'active' | 'paused'
  /** 预设 ID → 名称 映射（列表 badge 展示） */
  presetNames: Map<string, string>
}

function Section({ title, automations, onEdit, onRefresh, variant, presetNames }: SectionProps): React.ReactElement {
  /** 列表上的任务是否具备运行 / 启用所需的最小完整度 */
  const projects = useAtomValue(agentWorkspacesAtom)
  const isRunnable = (a: Automation): boolean => !!a.channelId && !!a.workspaceId

  const handleRunNow = async (e: React.MouseEvent, a: Automation): Promise<void> => {
    e.stopPropagation()
    if (!isRunnable(a)) {
      toast.error('请先为该任务配置模型与工作区')
      onEdit(a)
      return
    }
    try {
      await automationApi.runAutomationNow(a.id)
      toast.success(`已提交「${a.name}」的运行请求`, { description: '请在运行记录中查看排队、阻塞或执行结果。' })
    } catch (err) {
      toast.error('运行失败')
      console.error('[定时任务] 立即运行失败:', err)
    }
  }

  const handleToggle = async (e: React.MouseEvent, a: Automation): Promise<void> => {
    e.stopPropagation()
    // 启用前必须配齐模型与工作区，否则打开编辑面板让用户补全
    if (!a.active && !isRunnable(a)) {
      toast.error('请先为该任务配置模型与工作区')
      onEdit(a)
      return
    }
    try {
      await automationApi.toggleAutomation(a.id, !a.active)
      await onRefresh()
      toast.success(a.active ? '已暂停' : '已启用')
    } catch (err) {
      toast.error('操作失败')
      console.error('[定时任务] 切换状态失败:', err)
    }
  }

  const handleDelete = async (e: React.MouseEvent, a: Automation): Promise<void> => {
    e.stopPropagation()
    const confirmed = await confirmAction({
      title: `删除定时任务「${a.name}」？`,
      description: '删除后该任务将不再执行，历史记录不会恢复。',
      confirmLabel: '删除',
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await automationApi.deleteAutomation(a.id)
      await onRefresh()
      toast.success('已删除')
    } catch (err) {
      toast.error('删除失败')
      console.error('[定时任务] 删除失败:', err)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="text-[13px] font-medium text-foreground/55 px-1">{title}</div>
      <div className="rounded-xl border border-border/50 overflow-hidden bg-content-area">
        {automations.map((a, i) => (
          // 行容器：用 div + role=button，避免与内部 button（立即运行/删除/暂停）
          // 形成嵌套 button 的非法 HTML，同时通过 keyDown 维持键盘可达。
          <div
            key={a.id}
            role="button"
            tabIndex={0}
            onClick={() => onEdit(a)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onEdit(a)
              }
            }}
            className={cn(
              'group w-full flex items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-foreground/[0.15] cursor-pointer focus:outline-none focus-visible:bg-foreground/[0.18]',
              i > 0 && 'border-t border-border/40',
            )}
          >
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-2">
                <span className="text-[14px] font-medium text-foreground truncate">{a.name}</span>
                <span className="truncate text-xs text-muted-foreground">{projects.find(p => p.id === a.workspaceId)?.name ?? '未配置工作区'} · {a.boundSessionId ? '指定会话' : ({ daily: '按天复用', reuse: '长期续跑', fresh: '每次新建' })[a.sessionMode ?? 'daily']}</span>
                {a.presetId && presetNames.get(a.presetId) && (
                  <span className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] text-foreground/50">
                    {presetNames.get(a.presetId)}
                  </span>
                )}
                <span className="text-[12px] text-foreground/45 truncate">
                  {a.prompt.slice(0, 60)}{a.prompt.length > 60 ? '…' : ''}
                </span>
              </div>
            </div>
            {/* 右侧槽位固定宽度，只切透明度，避免 hover 时列表行横向跳动。 */}
            <div className="relative h-7 w-24 shrink-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className={cn(
                    'absolute right-0 top-1/2 -translate-y-1/2 text-[12px] tabular-nums whitespace-nowrap transition-opacity group-hover:opacity-0',
                    variant === 'active' ? 'text-foreground/55' : 'text-foreground/35',
                  )}>
                    {variant === 'paused' ? '已暂停' : formatSchedule(a).summary}
                  </span>
                </TooltipTrigger>
                {variant === 'active' && formatSchedule(a).detail && (
                  <TooltipContent side="top">{formatSchedule(a).detail}</TooltipContent>
                )}
              </Tooltip>
              <div className="pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`立即运行 ${a.name}`}
                      onClick={(e) => { void handleRunNow(e, a) }}
                      className="p-1.5 rounded-md text-foreground/50 hover:text-foreground/85 hover:bg-foreground/[0.08] transition-colors"
                    >
                      <Play className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">立即运行一次</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`删除 ${a.name}`}
                      onClick={(e) => { void handleDelete(e, a) }}
                      className="p-1.5 rounded-md text-foreground/50 hover:text-destructive hover:bg-destructive/10 transition-colors"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">删除任务</TooltipContent>
                </Tooltip>
              </div>
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={a.active ? `暂停 ${a.name}` : `启用 ${a.name}`}
                  onClick={(e) => { void handleToggle(e, a) }}
                  className={cn(
                    'p-1.5 -m-1.5 shrink-0 flex items-center justify-center rounded-md transition-colors',
                    a.active
                      ? 'text-foreground/35 hover:bg-foreground/[0.06] hover:text-foreground/70 group-hover:text-foreground/55'
                      : 'text-foreground/30 hover:bg-emerald-500/10 hover:text-emerald-500 group-hover:text-foreground/45',
                  )}
                >
                  {a.active ? <Pause className="size-3.5" /> : <Power className="size-3.5" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {a.active ? '暂停任务：从当前开始不再继续后续自动处理' : '启用任务'}
              </TooltipContent>
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  )
}

function EmptyState({ onCreate }: { onCreate: () => void }): React.ReactElement {
  return <SharedEmptyState icon={<Clock />} title="暂无定时任务" description="按设定时间运行任务，也可在对话中创建。" action={<Button size="sm" onClick={onCreate}><Plus size={14} />新建定时任务</Button>} />
}
