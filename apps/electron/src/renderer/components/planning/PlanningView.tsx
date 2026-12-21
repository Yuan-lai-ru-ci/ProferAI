import { todoList } from './todo-list'
import { EmptyState } from '@profer/ui/primitives/empty-state'
import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { TodoExecution } from './TodoExecution'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { TodoCreateAdvanced, TodoCreateAdvancedToggle, emptyAdvancedDraft, advancedTodoIssue } from './TodoCreateAdvanced'
import { executionLabel } from './TodoSchedule'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { CalendarDays, Check, ChevronRight, Flag, ListTodo, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { PLANNING_CONFLICT_ERROR } from '@profer/shared'
import type { PlanningGroup, Todo, UpdateTodoInput, StartTodoAgentInput } from '@profer/shared'
import { cn } from '@/lib/utils'
import { automationsAtom, automationFormAtom, createEmptyDraft } from '@/atoms/automation-atoms'
import { AutomationsListView } from '@/components/automation/AutomationsListView'
import { CalendarWorkspace } from '@/components/planning/CalendarWorkspace'
import { GoalOverviewList } from '@/components/planning/GoalOverviewList'
import { PlanningFloatingInspector } from '@/components/planning/PlanningFloatingInspector'
import { PlanningGroupManager } from '@/components/planning/PlanningGroupManager'
import { agentPendingPromptAtom, agentSessionsAtom, agentWorkspacesAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { planningCalendarCreateRequestAtom, planningSelectedTodoIdAtom, planningTabAtom, planningTagsAtom, planningTodoCreateRequestAtom, todoPlanningGroupsAtom, todosAtom, type PlanningTab } from '@/atoms/planning-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { useShortcut } from '@/hooks/useShortcut'
import { upsertAgentSession } from '@/lib/agent-session-list'
import { buildTodoAgentPrompt } from '@/lib/todo-agent-prompt'
import { Input } from '@profer/ui/primitives/input'
import { Textarea } from '@profer/ui/primitives/textarea'
import { Button } from '@profer/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { Dialog, DialogContent, DialogTitle } from '@profer/ui/primitives/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@profer/ui/primitives/popover'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@profer/ui/primitives/alert-dialog'
import { TodoDatePicker, formatTodoDueDate } from '@profer/ui/primitives/todo-date-picker'
import { ShortcutKeycaps } from '@/components/shortcuts/ShortcutKeycaps'
import {
  FullScreenView,
  ViewBody,
  ViewHeader,
  ViewToolbar,
} from '@/components/app-shell/FullScreenView'
import { activeViewAtom } from '@/atoms/active-view'
import { getVisibleAgentWorkspaces, GOAL_OVERVIEW_ENTRY_ENABLED } from '@/lib/product-feature-flags'

const ALL_TABS: Array<{ id: PlanningTab; label: string }> = [
  { id: 'todos', label: 'Todo' },
  { id: 'calendar', label: '日程' },
  { id: 'automations', label: '定时任务' },
  { id: 'goals', label: 'Goal' },
]

/**
 * Goal 总览入口雪藏期间，主窗口侧栏按钮与独立规划窗口的 tab 一起藏。
 * 分区组件、数据与测试都保留：Goal 的日常入口是会话内的 `/goal` 与顶部状态栏，
 * 没有人会专门开规划窗口去发目标。
 */
export const PLANNING_TABS = ALL_TABS.filter((item) => item.id !== 'goals' || GOAL_OVERVIEW_ENTRY_ENABLED)
const TABS = PLANNING_TABS

const SECTION_LABELS: Record<PlanningTab, string> = {
  todos: 'Todo',
  calendar: '日程',
  automations: '定时任务',
  goals: 'Goal',
}

function CreateShortcutHint(): React.ReactElement | null {
  return (
    <ShortcutKeycaps
      shortcutId="new-session"
      className="ml-1.5 hidden min-[1280px]:inline-flex"
      keycapClassName="border-primary-foreground/30 bg-primary-foreground/10 text-primary-foreground shadow-none"
      separatorClassName="text-primary-foreground/70"
    />
  )
}

function PlanningStat({ label, value }: { label: string; value: number }): React.ReactElement {
  return <span className="inline-flex items-center gap-1 rounded-full bg-muted/65 px-2 py-1 tabular-nums"><span>{label}</span><strong className="font-semibold text-foreground">{value}</strong></span>
}

export function PlanningView({ standalone = false }: { standalone?: boolean } = {}): React.ReactElement {
  const [tab, setTab] = useAtom(planningTabAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const tabButtonRefs = React.useRef<Array<HTMLButtonElement | null>>([])
  const [calendarToolbarTarget, setCalendarToolbarTarget] = React.useState<HTMLDivElement | null>(null)
  const automations = useAtomValue(automationsAtom)
  const projects = getVisibleAgentWorkspaces(useAtomValue(agentWorkspacesAtom))
  const core = useAtomValue(coreTargetsAtom)
  const activeProject = useAtomValue(currentAgentWorkspaceIdAtom)
  const [scope, setScope] = React.useState(standalone ? 'all' : activeProject ?? 'all')
  const workspaceFilter = projects.some(project => project.id === scope) || scope === 'inbox' ? scope : 'all'
  const allTodos = useAtomValue(todosAtom)
  const dayStart = useLocalDayVersion()
  const list = React.useMemo(() => todoList(allTodos, workspaceFilter, dayStart), [allTodos, workspaceFilter, dayStart])
  const generation = React.useRef(core.generation)
  React.useEffect(() => {
    if (core.generation !== generation.current) setScope('all')
    generation.current = core.generation
  }, [core.generation])
  const openTodoCount = list.openTodos.length
  const setAutomationForm = useSetAtom(automationFormAtom)
  const requestTodoCreate = useSetAtom(planningTodoCreateRequestAtom)
  const requestCalendarCreate = useSetAtom(planningCalendarCreateRequestAtom)
  const setPlanningTab = useSetAtom(planningTabAtom)
  const setSelectedTodoId = useSetAtom(planningSelectedTodoIdAtom)
  const nextPlannedTodo = list.next?.todo
  const todayLabel = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }).format(new Date())
  const openNextPlannedTodo = React.useCallback(() => {
    if (!nextPlannedTodo) return
    setPlanningTab('todos')
    setSelectedTodoId(nextPlannedTodo.id)
  }, [nextPlannedTodo, setPlanningTab, setSelectedTodoId])
  // 分区入口雪藏后 tab 可能残留在 'goals'（快捷键、历史状态、其它窗口写过同一个 atom）：
  // 归一回 Todo，避免停在一个既没有入口也没有 tab 条的空白页。
  React.useEffect(() => {
    if (!GOAL_OVERVIEW_ENTRY_ENABLED && tab === 'goals') setTab('todos')
  }, [setTab, tab])

  const handleTabKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = TABS.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const nextTab = TABS[nextIndex]
    if (!nextTab) return
    setTab(nextTab.id)
    tabButtonRefs.current[nextIndex]?.focus()
  }, [setTab])
  const createAutomation = (): void => {
    let maxN = 0
    for (const automation of automations) {
      const match = /^定时任务\s*(\d+)$/.exec(automation.name.trim())
      if (match) maxN = Math.max(maxN, Number(match[1]))
    }
    const draft = createEmptyDraft()
    if (workspaceFilter !== 'all' && workspaceFilter !== 'inbox') draft.workspaceId = workspaceFilter
    draft.name = `定时任务 ${maxN + 1}`
    setAutomationForm({ open: true, draft })
  }

  const triggerTodoCreate = React.useCallback(() => {
    requestTodoCreate((count) => count + 1)
  }, [requestTodoCreate])
  const triggerCalendarCreate = React.useCallback(() => {
    requestCalendarCreate((count) => count + 1)
  }, [requestCalendarCreate])
  useShortcut('new-session', React.useCallback(() => {
    if (tab === 'todos') triggerTodoCreate()
    else if (tab === 'calendar') triggerCalendarCreate()
    else createAutomation()
  }, [createAutomation, tab, triggerCalendarCreate, triggerTodoCreate]), true, { exclusive: true })

  // 主窗口的导航已交给 rail 的三个入口，页面内不再重复一层 tab；
  // 独立规划窗口（standalone）没有 rail，仍用 tab 在三个分区之间切换。
  const showTabs = standalone
  const sectionLabel = SECTION_LABELS[tab]
  // 主操作统一放页头右侧：四个 rail 入口共用同一位置，不再塞进内容卡片的工具条。
  const primaryAction = tab === 'todos' ? (
    <Button type="button" size="sm" onClick={triggerTodoCreate} data-planning-primary-action="todos" className="h-8 shrink-0 gap-1.5 px-3 text-[13px] font-medium" aria-keyshortcuts="Meta+N Control+N"><Plus size={15} /> 新建 Todo<CreateShortcutHint /></Button>
  ) : tab === 'calendar' ? (
    <Button type="button" size="sm" onClick={triggerCalendarCreate} data-planning-primary-action="calendar" className="h-8 shrink-0 gap-1.5 px-3 text-[13px] font-medium" aria-keyshortcuts="Meta+N Control+N"><Plus size={15} /> 新建日程<CreateShortcutHint /></Button>
  ) : tab === 'automations' ? (
    <Button type="button" size="sm" onClick={createAutomation} data-planning-primary-action="automations" className="h-8 shrink-0 gap-1.5 px-3 text-[13px] font-medium" aria-keyshortcuts="Meta+N Control+N"><Plus size={15} /> 新建定时任务<CreateShortcutHint /></Button>
  ) : null
  // 标题右侧那行字：Todo 说今天与「下一项」，其它分区给一句用途说明。
  const headerSubtitle = tab === 'todos' ? (
    <div className="flex min-w-0 items-center gap-2">
      <span className="shrink-0">{todayLabel}</span>
      <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border/70" />
      {nextPlannedTodo && list.next ? (
        <button type="button" onClick={openNextPlannedTodo} title={`查看：${nextPlannedTodo.title}`} className="group flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted/55 hover:text-foreground">
          <span className="shrink-0 text-xs">下一项</span>
          <span className="max-w-56 truncate font-medium text-foreground/85 group-hover:text-foreground">{nextPlannedTodo.title}</span>
          <span className="hidden shrink-0 text-xs text-muted-foreground lg:inline">· {dateTimeLabel(list.next.at, list.next.kind)}</span>
        </button>
      ) : (
        <span className="truncate">{openTodoCount ? '今天没有安排，留出时间专注' : '从一个清晰的待办开始'}</span>
      )}
    </div>
  ) : tab === 'calendar' ? '按日、按周查看与安排日程'
    : tab === 'automations' ? '管理 Agent 的周期性任务'
    : '跨会话查看进行中与最近结束的目标'
  const tabNav = showTabs ? (
    <nav className="inline-flex h-8 shrink-0 rounded-xl border border-surface-border/40 bg-surface-sunken/45 p-0.5 shadow-sm" aria-label="任务日程视图" role="tablist" aria-orientation="horizontal">
      {TABS.map((item, index) => <button key={item.id} ref={(element) => { tabButtonRefs.current[index] = element }} type="button" role="tab" aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)} onKeyDown={(event) => handleTabKeyDown(event, index)} className={cn('h-7 rounded-lg px-3.5 text-[13px] transition-colors', tab === item.id ? 'bg-surface-raised font-semibold text-foreground shadow-sm ring-1 ring-surface-border/35' : 'text-muted-foreground hover:bg-surface-selected/60 hover:text-foreground')}>{item.label}</button>)}
    </nav>
  ) : null
  return (
    <FullScreenView region="planning" controlsId="planning">
      <ViewHeader
        width="full"
        title={sectionLabel}
        meta={tab === 'todos' ? (
          <>
            <PlanningStat label="待完成" value={openTodoCount} />
            <PlanningStat label="今天" value={list.today.length} />
            <PlanningStat label="未来 7 天" value={list.upcoming.length} />
          </>
        ) : undefined}
        subtitle={headerSubtitle}
        back={standalone ? undefined : { label: '返回当前 Agent 会话', onClick: () => setActiveView('conversations') }}
        actions={<>{tab !== 'goals' && <Select value={workspaceFilter} onValueChange={value => { setScope(value); setSelectedTodoId(null) }}>
          <SelectTrigger className="h-8 w-28 sm:w-40" aria-label="工作区筛选"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">全部工作区</SelectItem>{projects.map(w => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}<SelectItem value="inbox">{tab !== 'automations' ? '收件箱' : '未配置工作区'}</SelectItem></SelectContent>
        </Select>}{primaryAction}</>}
      />
      {/* 独立规划窗口没有 rail，分区切换仍留在页头下方的工具条里。 */}
      {showTabs && <ViewToolbar width="full">{tabNav}</ViewToolbar>}
      <ViewBody width="full" className="pb-6">
        <section data-tour="planning-panel" className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-surface-border/50 bg-surface-raised shadow-lg">
          {/* 日历自带一条工具条（时间导航 / 视图切换），通过 portal 挂到卡片顶边。 */}
          {tab === 'calendar' && <div ref={setCalendarToolbarTarget} className="shrink-0 titlebar-drag-region" />}
          <div className="min-h-0 flex-1 overflow-hidden">
            {tab === 'todos' && <TodoWorkspace list={list} onScopeChange={setScope} standalone={standalone} embedded scope={workspaceFilter} />}
            {tab === 'calendar' && <CalendarWorkspace embedded scope={workspaceFilter} onOpenTodo={id => {
              if (!list.todos.some(todo => todo.id === id)) setScope('inbox')
              setSelectedTodoId(id)
              setTab('todos')
            }} toolbarTarget={calendarToolbarTarget} />}
            {tab === 'automations' && <AutomationsListView embedded scope={workspaceFilter} />}
            {tab === 'goals' && <GoalOverviewList />}
          </div>
        </section>
      </ViewBody>
    </FullScreenView>
  )
}

type TodoListView = 'all' | 'today' | 'upcoming' | 'completed' | `group:${string}`

function endOfToday(value: number | Date = Date.now()): number {
  const date = new Date(value)
  date.setHours(23, 59, 59, 999)
  return date.getTime()
}

function useLocalDayVersion(): number {
  const [dayStart, setDayStart] = React.useState(() => {
    const date = new Date()
    date.setHours(0, 0, 0, 0)
    return date.getTime()
  })
  React.useEffect(() => {
    const scheduleNextMidnight = (): (() => void) => {
      const now = new Date()
      const next = new Date(now)
      next.setHours(24, 0, 0, 50)
      const timer = window.setTimeout(() => {
        const today = new Date()
        today.setHours(0, 0, 0, 0)
        setDayStart(today.getTime())
        cleanup = scheduleNextMidnight()
      }, Math.max(1_000, next.getTime() - now.getTime()))
      return () => window.clearTimeout(timer)
    }
    let cleanup = scheduleNextMidnight()
    return () => cleanup()
  }, [])
  return dayStart
}

/** Todo 默认以“当天”为计划单位；只有用户主动选时间时才显示精确时分。 */
function dateTimeLabel(timestamp: number, kind: '开始' | '自动开始' | '截止'): string {
  const [day, time] = formatTodoDueDate(timestamp).split(' · ')
  return `${day}${kind}${time ? ` · ${time}` : ''}`
}

function TodoWorkspace({ list, onScopeChange, standalone, embedded, scope }: {
  onScopeChange: (scope: string) => void
  list: ReturnType<typeof todoList<Todo>>
  standalone: boolean
  embedded: boolean
  scope: string
}): React.ReactElement {
  const allTodos = useAtomValue(todosAtom)
  const { todos, openTodos, today, upcoming, todayEnd } = list
  const groups = useAtomValue(todoPlanningGroupsAtom)
  const tags = useAtomValue(planningTagsAtom)
  const todoCreateRequest = useAtomValue(planningTodoCreateRequestAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const allAgentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const agentWorkspaces = React.useMemo(() => getVisibleAgentWorkspaces(allAgentWorkspaces), [allAgentWorkspaces])
  const openSession = useOpenSession()
  const setTodos = useSetAtom(todosAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setCurrentWorkspaceId = useSetAtom(currentAgentWorkspaceIdAtom)
  const setPendingPrompt = useSetAtom(agentPendingPromptAtom)
  const setGroups = useSetAtom(todoPlanningGroupsAtom)
  const [view, setView] = React.useState<TodoListView>('all')
  const [selectedId, setSelectedId] = useAtom(planningSelectedTodoIdAtom)
  const [createOpen, setCreateOpen] = React.useState(false)
  const [quickTitle, setQuickTitle] = React.useState('')
  const [quickPriority, setQuickPriority] = React.useState<Todo['priority']>('medium')
  const [quickGroupId, setQuickGroupId] = React.useState<string>('__none__')
  const [quickDueAt, setQuickDueAt] = React.useState<number | undefined>(endOfToday)
  const [advanced, setAdvanced] = React.useState(false)
  const [draft, setDraft] = React.useState(() => emptyAdvancedDraft(scope))
  const { notes, tagIds, project, start, until, plan } = draft

  const [isCreatingTodo, setIsCreatingTodo] = React.useState(false)
  const creatingTodoRef = React.useRef(false)
  const [detailTitle, setDetailTitle] = React.useState('')
  const [detailNotes, setDetailNotes] = React.useState('')
  const [todoConflict, setTodoConflict] = React.useState(false)
  const selectedTodoIdRef = React.useRef<string | null>(null)
  const todoBaseUpdatedAtRef = React.useRef<number | null>(null)
  const detailTitleRef = React.useRef('')
  const detailNotesRef = React.useRef('')
  const savedDetailTitleRef = React.useRef('')
  const savedDetailNotesRef = React.useRef('')
  const [todoPendingDeletion, setTodoPendingDeletion] = React.useState<Todo | null>(null)
  const [startingTodoId, setStartingTodoId] = React.useState<string | null>(null)
  const [assigningTodoId, setAssigningTodoId] = React.useState<string | null>(null)
  const [projectPickerOpen, setProjectPickerOpen] = React.useState(false)

  const applyTodoDetailDraft = React.useCallback((todo: Todo): void => {
    const title = todo.title
    const notes = todo.notes ?? ''
    selectedTodoIdRef.current = todo.id
    todoBaseUpdatedAtRef.current = todo.updatedAt
    detailTitleRef.current = title
    detailNotesRef.current = notes
    savedDetailTitleRef.current = title
    savedDetailNotesRef.current = notes
    setDetailTitle(title)
    setDetailNotes(notes)
    setTodoConflict(false)
  }, [])

  const selected = todos.find((todo) => todo.id === selectedId)
  React.useEffect(() => {
    if (!selected) {
      selectedTodoIdRef.current = null
      todoBaseUpdatedAtRef.current = null
      return
    }
    if (selectedTodoIdRef.current !== selected.id) {
      applyTodoDetailDraft(selected)
      return
    }
    if (selected.updatedAt === todoBaseUpdatedAtRef.current) return
    const hasDirtyDraft = detailTitleRef.current !== savedDetailTitleRef.current || detailNotesRef.current !== savedDetailNotesRef.current
    if (hasDirtyDraft) {
      setTodoConflict(true)
      return
    }
    applyTodoDetailDraft(selected)
  }, [applyTodoDetailDraft, selected?.id, selected?.updatedAt])

  const updateTodo = React.useCallback(async (
    id: string,
    input: Omit<Parameters<typeof window.electronAPI.updateTodo>[0], 'id'>,
    savedField?: 'title' | 'notes',
  ) => {
    try {
      const updated = await window.electronAPI.updateTodo({ id, ...input })
      if (updated) {
        setTodos((items) => items.map((item) => item.id === id ? updated : item))
        if (selectedTodoIdRef.current === id) {
          todoBaseUpdatedAtRef.current = updated.updatedAt
          if (savedField === 'title') {
            detailTitleRef.current = updated.title
            savedDetailTitleRef.current = updated.title
            setDetailTitle(updated.title)
          }
          if (savedField === 'notes') {
            const notes = updated.notes ?? ''
            detailNotesRef.current = notes
            savedDetailNotesRef.current = notes
            setDetailNotes(notes)
          }
        }
      }
      return updated
    } catch (error) {
      if (error instanceof Error && error.message.includes(PLANNING_CONFLICT_ERROR)) {
        if (selectedTodoIdRef.current === id) setTodoConflict(true)
        toast.error('Todo 已在其他窗口更新，请重新加载后再试')
      } else {
        console.error('[任务/日程] 更新 Todo 失败:', error)
        toast.error((input.execution !== undefined || input.arrangement !== undefined) && error instanceof Error ? error.message : '更新 Todo 失败')
      }
      return undefined
    }
  }, [setTodos])

  const reloadTodoDetail = (): void => {
    if (selected) applyTodoDetailDraft(selected)
  }

  const openCreateDialog = React.useCallback((): void => {
    setQuickTitle('')
    setQuickPriority('medium')
    setQuickGroupId(view.startsWith('group:') ? view.slice('group:'.length) : '__none__')
    setQuickDueAt(endOfToday())
    setAdvanced(false)
    setDraft(emptyAdvancedDraft(scope))
    setCreateOpen(true)
  }, [view, scope])
  const handledTodoCreateRequest = React.useRef(todoCreateRequest)
  React.useEffect(() => {
    if (todoCreateRequest === handledTodoCreateRequest.current) return
    handledTodoCreateRequest.current = todoCreateRequest
    openCreateDialog()
  }, [openCreateDialog, todoCreateRequest])

  const advancedEdited = !!(notes.trim() || tagIds.length || start || project !== emptyAdvancedDraft(scope).project)
  const advancedIssue = advancedTodoIssue(draft, quickDueAt)

  const createTodo = async (): Promise<void> => {
    const title = quickTitle.trim()
    if (!title || creatingTodoRef.current) return
    // 高级字段有冲突时展开并提示，不提交。
    if (advancedTodoIssue(draft, quickDueAt)) {
      setAdvanced(true)
      return
    }
    creatingTodoRef.current = true
    setIsCreatingTodo(true)
    const dueAt = quickDueAt
    try {
      const todo = await window.electronAPI.createTodo({
        title,
        workspaceId: project || undefined,
        priority: quickPriority,
        groupId: quickGroupId === '__none__' ? undefined : quickGroupId,
        dueAt,
        assigneeId: undefined,
        notes: notes.trim() || undefined,
        tagIds: tagIds.length ? tagIds : undefined,
        arrangement: start ? { startAt: start, endAt: until, remind: plan.remind } : undefined,
        execution: plan.agent && start ? { startAt: start, target: plan.target } : undefined,
        // 数据层会以计划完成时间创建默认提醒。
      })
      setTodos((items) => [todo, ...items])
      // 不自动打开详情；同时切换到新任务实际所属的视图，确保创建后立即可见。
      setSelectedId(null)
      if (scope !== 'all' && (todo.workspaceId ?? 'inbox') !== scope) onScopeChange('all')
      setView(quickGroupId === '__none__' ? (dueAt && dueAt <= todayEnd ? 'today' : 'all') : `group:${quickGroupId}`)
      setCreateOpen(false)
    } catch (error) {
      console.error('[任务/日程] 创建 Todo 失败:', error)
      toast.error(error instanceof Error ? error.message : '创建 Todo 失败')
    } finally {
      creatingTodoRef.current = false
      setIsCreatingTodo(false)
    }
  }

  const createTodoGroup = React.useCallback(async (name: string): Promise<PlanningGroup | undefined> => {
    try {
      const group = await window.electronAPI.createPlanningGroup({ scope: 'todo', name })
      setGroups((items) => [...items, group].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN')))
      return group
    } catch (error) {
      console.error('[任务/日程] 创建 Todo 分组失败:', error)
      toast.error('创建 Todo 分组失败：名称可能已存在')
      return undefined
    }
  }, [setGroups])

  const renameTodoGroup = React.useCallback(async (group: PlanningGroup, name: string): Promise<PlanningGroup | undefined> => {
    try {
      const updated = await window.electronAPI.updatePlanningGroup({ id: group.id, scope: 'todo', name })
      if (!updated) throw new Error('分组不存在')
      setGroups((items) => items.map((item) => item.id === updated.id ? updated : item))
      setTodos((items) => items.map((item) => item.groupId === updated.id ? { ...item, group: updated } : item))
      toast.success('已重命名 Todo 分组')
      return updated
    } catch (error) {
      console.error('[任务/日程] 重命名 Todo 分组失败:', error)
      toast.error('重命名 Todo 分组失败：名称可能已存在')
      return undefined
    }
  }, [setGroups, setTodos])

  const deleteTodoGroup = React.useCallback(async (group: PlanningGroup): Promise<boolean> => {
    try {
      const deleted = await window.electronAPI.deletePlanningGroup('todo', group.id)
      if (!deleted) throw new Error('分组不存在')
      setGroups((items) => items.filter((item) => item.id !== group.id))
      setTodos((items) => items.map((item) => item.groupId === group.id ? { ...item, groupId: undefined, group: undefined } : item))
      setView((current) => current === `group:${group.id}` ? 'all' : current)
      toast.success('已删除 Todo 分组')
      return true
    } catch (error) {
      console.error('[任务/日程] 删除 Todo 分组失败:', error)
      toast.error('删除 Todo 分组失败')
      return false
    }
  }, [setGroups, setTodos])

  const completeTodo = async (todo: Todo): Promise<void> => {
    const updated = await updateTodo(todo.id, { status: todo.status === 'completed' ? 'open' : 'completed', expectedUpdatedAt: todo.updatedAt })
    if (updated?.status === 'completed' && selectedId === todo.id && view !== 'completed') setSelectedId(null)
  }

  const deleteTodo = async (): Promise<void> => {
    const todo = todoPendingDeletion
    if (!todo) return
    try {
      await window.electronAPI.deleteTodo(todo.id)
      setTodos((items) => items.filter((item) => item.id !== todo.id))
      if (selectedId === todo.id) setSelectedId(null)
      setTodoPendingDeletion(null)
    } catch (error) {
      console.error('[任务/日程] 删除 Todo 失败:', error)
      toast.error('删除 Todo 失败')
    }
  }

  const assignTodoWorkspace = React.useCallback(async (todo: Todo, workspaceId: string): Promise<void> => {
    if (assigningTodoId) return
    if (todo.workspaceId === workspaceId) {
      setProjectPickerOpen(false)
      return
    }
    setAssigningTodoId(todo.id)
    try {
      const updatedTodo = await window.electronAPI.updateTodo({
        id: todo.id,
        workspaceId,
        expectedUpdatedAt: todo.updatedAt,
      })
      if (!updatedTodo) throw new Error('Todo 不存在')
      setTodos((items) => items.map((item) => item.id === updatedTodo.id ? updatedTodo : item))
      if (scope !== 'all' && selectedTodoIdRef.current === todo.id) onScopeChange(workspaceId)
      setProjectPickerOpen(false)
    } catch (error) {
      console.error('[Todo] 选择项目失败:', error)
      const message = error instanceof Error ? error.message : '请稍后重试'
      toast.error(message.includes(PLANNING_CONFLICT_ERROR) ? 'Todo 已在其他窗口更新，请重新选择项目' : '选择项目失败', {
        description: message.includes(PLANNING_CONFLICT_ERROR) ? undefined : message,
      })
    } finally {
      setAssigningTodoId(null)
    }
  }, [assigningTodoId, onScopeChange, scope, setTodos])

  const startTodoInWorkspace = React.useCallback(async (input: StartTodoAgentInput): Promise<void> => {
    if (startingTodoId) return
    const { workspaceId, todoId } = input
    const workspace = agentWorkspaces.find((item) => item.id === workspaceId)
    if (!workspace) {
      toast.error('所选项目已不可用，请重新选择')
      return
    }

    setStartingTodoId(todoId)
    try {
      const { todo: updatedTodo, session } = await window.electronAPI.startTodoAgent(input)
      setTodos((items) => items.map((item) => item.id === updatedTodo.id ? updatedTodo : item))
      setAgentSessions((items) => upsertAgentSession(items, session))
      if (!standalone) {
        setCurrentWorkspaceId(workspaceId)
        void window.electronAPI.updateSettings({ agentWorkspaceId: workspaceId }).catch(console.error)
        openSession('agent', session.id, session.title)
        setPendingPrompt({
          sessionId: session.id,
          // Pi 是唯一执行内核：新会话按 Pi 提示词（mcp__planning__get_todo），旧 Claude 目标不会被启动。
          message: buildTodoAgentPrompt(updatedTodo.id, session.agentRuntime === 'claude' ? 'claude' : 'pi', updatedTodo),
        })
      }
      toast.success('已交给 Agent', { description: standalone ? `已在主窗口的「${workspace.name}」中开始处理` : `将在「${workspace.name}」中处理此 Todo` })
    } catch (error) {
      console.error('[Todo] 启动 Agent 失败:', error)
      const message = error instanceof Error ? error.message : '请稍后重试'
      toast.error(message.includes(PLANNING_CONFLICT_ERROR) ? 'Todo 已在其他窗口更新，请确认项目后再启动' : '启动 Agent 失败', {
        description: message.includes(PLANNING_CONFLICT_ERROR) ? undefined : message,
      })
    } finally {
      setStartingTodoId(null)
    }
  }, [agentWorkspaces, openSession, setAgentSessions, setCurrentWorkspaceId, setPendingPrompt, setTodos, standalone, startingTodoId])

  const patchSelected = async (patch: Pick<UpdateTodoInput, 'execution' | 'arrangement' | 'runNow'>): Promise<boolean> => {
    if (!selected || todoConflict) return false
    return !!(await updateTodo(selected.id, { ...patch, expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt }))
  }

  const openLinkedSession = async (id: string): Promise<void> => {
    if (!selected) return
    try {
      if (standalone) {
        const { openPlanningSession } = await import('./openPlanningSession')
        return await openPlanningSession(selected, id)
      }
      const session = agentSessions.find(item => item.id === id) ?? await window.electronAPI.getAgentSessionMeta(id)
      if (!session) throw new Error('关联会话不可用')
      setAgentSessions(items => upsertAgentSession(items, session))
      await openSession('agent', id, session.title)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '打开会话失败')
    }
  }

  const todoGroupUsageCounts = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const todo of todos) if (todo.status === 'open' && todo.groupId) counts.set(todo.groupId, (counts.get(todo.groupId) ?? 0) + 1)
    return counts
  }, [todos])
  const todoGroupHasAssociatedItems = React.useMemo(() => new Set(allTodos.flatMap((todo) => todo.groupId ? [todo.groupId] : [])), [allTodos])
  const visibleTodos = view === 'all' ? openTodos
    : view === 'today' ? today
      : view === 'upcoming' ? upcoming
        : view === 'completed' ? todos.filter((todo) => todo.status === 'completed')
          : openTodos.filter((todo) => todo.groupId === view.slice('group:'.length))
  const viewTitle = view === 'all' ? '全部任务' : view === 'today' ? '今天' : view === 'upcoming' ? '未来 7 天' : view === 'completed' ? '已完成' : groups.find((group) => `group:${group.id}` === view)?.name ?? '分组'
  React.useEffect(() => {
    if (selected && !visibleTodos.includes(selected)) setView(selected.status === 'completed' ? 'completed' : 'all')
  }, [selected, visibleTodos])

  const navItems: Array<{ id: TodoListView; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'all', label: '全部任务', icon: <ListTodo size={15} />, count: openTodos.length },
    { id: 'today', label: '今天', icon: <CalendarDays size={15} />, count: today.length },
    { id: 'upcoming', label: '未来 7 天', icon: <ChevronRight size={15} />, count: upcoming.length },
    { id: 'completed', label: '已完成', icon: <Check size={15} /> },
  ]

  return (
    <section className={cn('relative h-full min-h-0 overflow-hidden bg-surface-raised', embedded ? 'rounded-b-2xl' : 'rounded-2xl border border-surface-border/50 shadow-lg')}>
      <div className="grid h-full min-h-0 w-full grid-cols-[9rem_minmax(0,1fr)] md:grid-cols-[minmax(10.5rem,13.5rem)_minmax(0,1fr)] overflow-hidden">
        <aside className="flex min-h-0 flex-col overflow-y-auto border-r border-surface-border/45 bg-surface-sunken/35 p-1 md:p-3 scrollbar-thin">
          <div className="px-2 pb-3 pt-1 text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">Todo</div>
          <nav className="space-y-1" aria-label="Todo 清单">
            {navItems.map((item) => <button key={item.id} type="button" onClick={() => { setView(item.id); setSelectedId(null) }} className={cn('relative flex h-10 w-full items-center gap-2 rounded-xl px-2.5 text-sm transition-colors', view === item.id ? 'bg-surface-raised font-semibold text-foreground shadow-sm ring-1 ring-surface-border/35 before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-primary' : 'text-muted-foreground hover:bg-surface-selected/70 hover:text-foreground')}><span className="text-muted-foreground">{item.icon}</span><span className="flex-1 text-left">{item.label}</span>{item.count !== undefined && <span className={cn('rounded-full px-1.5 py-0.5 text-[11px] tabular-nums', view === item.id ? 'bg-primary/10 text-primary' : 'bg-muted/70 text-muted-foreground')}>{item.count}</span>}</button>)}
          </nav>
          <div className="mt-7"><div className="flex items-center justify-between px-2 pb-2"><span className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">Todo 分组</span><PlanningGroupManager scope="todo" groups={groups} itemLabel="Todo" getUsageCount={(groupId) => todoGroupUsageCounts.get(groupId) ?? 0} hasAssociatedItems={(groupId) => todoGroupHasAssociatedItems.has(groupId)} showDeletionCount={false} onCreate={createTodoGroup} onRename={renameTodoGroup} onDelete={deleteTodoGroup} onCreated={(group) => { setView(`group:${group.id}`); setSelectedId(null) }} trigger={<button type="button" className="min-h-10 px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">管理</button>} /></div><div className="space-y-1">{groups.map((group) => { const id = `group:${group.id}` as TodoListView; return <button key={group.id} type="button" onClick={() => { setView(id); setSelectedId(null) }} className={cn('flex h-10 w-full items-center gap-2 rounded-xl px-2.5 text-sm transition-colors', view === id ? 'bg-surface-raised font-semibold text-foreground shadow-sm ring-1 ring-surface-border/35' : 'text-muted-foreground hover:bg-surface-selected/70 hover:text-foreground')}><span className="size-2 rounded-full" style={{ backgroundColor: group.color ?? 'currentColor' }} /><span className="flex-1 truncate text-left">{group.name}</span><span className="rounded-full bg-muted/70 px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">{todoGroupUsageCounts.get(group.id) ?? 0}</span></button> })}</div></div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-surface-border/45 px-5 py-4"><div><h2 className="text-base font-semibold">{viewTitle}</h2><p className="mt-0.5 text-xs text-muted-foreground">专注处理当前最重要的事项</p></div>{view !== 'completed' && <span className="rounded-full bg-muted px-2 py-1 text-xs tabular-nums text-muted-foreground">{visibleTodos.length} 项</span>}</div>
          <div className="min-h-0 flex-1 overflow-y-auto">{visibleTodos.length ? visibleTodos.map((todo) => <TodoListItem key={todo.id} todo={todo} selected={selectedId === todo.id} todayEnd={todayEnd} onSelect={() => setSelectedId(todo.id)} onToggle={() => void completeTodo(todo)} onDelete={() => setTodoPendingDeletion(todo)} />) : <TodoEmptyState onCreate={openCreateDialog} />}</div>
        </div>

        {selected && <PlanningFloatingInspector label="Todo 详情" onClose={() => setSelectedId(null)}><div className="space-y-4 p-5">
          {todoConflict && <div className="flex items-center justify-between gap-3 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"><span>此 Todo 已在其他窗口更新，请重新加载后再编辑。</span><Button type="button" variant="link" size="sm" className="h-auto shrink-0 px-0 text-xs" onClick={reloadTodoDetail}>重新加载</Button></div>}
          <div className="pr-12"><label className="sr-only" htmlFor="todo-title">任务标题</label><Input id="todo-title" value={detailTitle} onChange={(event) => { detailTitleRef.current = event.target.value; setDetailTitle(event.target.value) }} onBlur={() => { if (!todoConflict && detailTitle.trim() && detailTitle.trim() !== selected.title) void updateTodo(selected.id, { title: detailTitle.trim(), expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt }, 'title') }} disabled={todoConflict} className="h-10 border-surface-border-strong bg-transparent px-2.5 text-lg font-semibold shadow-none" /></div><div><label className="mb-2 block text-xs font-medium text-muted-foreground">描述</label><Textarea value={detailNotes} onChange={(event) => { detailNotesRef.current = event.target.value; setDetailNotes(event.target.value) }} onBlur={() => { if (!todoConflict && detailNotes !== (selected.notes ?? '')) void updateTodo(selected.id, { notes: detailNotes, expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt }, 'notes') }} placeholder="添加描述…" disabled={todoConflict} className="max-h-[210px] min-h-[92px] resize-y overflow-y-auto [field-sizing:content] border-surface-border-strong bg-surface-sunken/45 shadow-none focus-visible:ring-2" /></div><DetailSection title="时间"><DetailField label="计划完成时间"><TodoDatePicker value={selected.dueAt} onChange={(dueAt) => void updateTodo(selected.id, { dueAt: dueAt ?? null, expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt })} className="h-8 w-full justify-start rounded-md border border-surface-border-strong bg-muted/45 text-xs text-foreground hover:bg-muted" /></DetailField></DetailSection><DetailSection title="组织"><DetailField label="优先级"><Select value={selected.priority} onValueChange={(value) => void updateTodo(selected.id, { priority: value as Todo['priority'], expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt })}><SelectTrigger className="h-8 border-surface-border-strong bg-muted/45 text-xs"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="high">高优先级</SelectItem><SelectItem value="medium">中优先级</SelectItem><SelectItem value="low">低优先级</SelectItem></SelectContent></Select></DetailField><DetailField label="Todo 分组"><Select value={selected.groupId ?? '__none__'} onValueChange={(value) => void updateTodo(selected.id, { groupId: value === '__none__' ? null : value, expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt })}><SelectTrigger className="h-8 border-surface-border-strong bg-muted/45 text-xs"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__none__">不分组</SelectItem>{groups.map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent></Select></DetailField><DetailField label="标签"><div className="flex flex-wrap gap-1">{tags.length ? tags.map((tag) => <button key={tag.id} type="button" onClick={() => void updateTodo(selected.id, { tagIds: selected.tags.some((item) => item.id === tag.id) ? selected.tags.filter((item) => item.id !== tag.id).map((item) => item.id) : [...selected.tags.map((item) => item.id), tag.id], expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt })} className={cn('rounded-md px-2 py-1 text-xs transition-colors', selected.tags.some((item) => item.id === tag.id) ? 'bg-primary text-primary-foreground' : 'bg-muted/60 text-muted-foreground hover:bg-muted')}>#{tag.name}</button>) : <span className="text-xs text-muted-foreground">暂无标签</span>}</div></DetailField></DetailSection><DetailSection title="项目与 Agent"><DetailField label="执行项目"><Popover open={projectPickerOpen} onOpenChange={setProjectPickerOpen}><PopoverTrigger asChild><button type="button" disabled={startingTodoId === selected.id || assigningTodoId === selected.id || agentWorkspaces.length === 0} className="flex h-9 w-full items-center gap-2 rounded-md border border-surface-border-strong bg-muted/45 px-2 text-left text-xs transition-colors hover:bg-muted disabled:cursor-wait disabled:opacity-60"><span className="min-w-0 flex-1 truncate">{selected.workspaceId ? agentWorkspaces.find((workspace) => workspace.id === selected.workspaceId)?.name ?? '关联项目已不可用' : agentWorkspaces.length ? '选择项目' : '暂无可用项目'}</span><ChevronRight size={14} className="shrink-0 text-muted-foreground" /></button></PopoverTrigger><PopoverContent align="start" className="w-72 overflow-hidden p-1"><p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">选择 Todo 的执行项目</p><div className="max-h-60 overflow-y-auto">{agentWorkspaces.map((workspace) => { const isCurrent = selected.workspaceId === workspace.id; const isAssigning = assigningTodoId === selected.id; return <button key={workspace.id} type="button" disabled={isAssigning} onClick={() => void assignTodoWorkspace(selected, workspace.id)} className={cn('flex min-h-10 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-muted disabled:cursor-wait disabled:opacity-60', isCurrent && 'bg-primary/10')}><span className="min-w-0 flex-1 truncate">{workspace.name}</span><span className={cn('shrink-0 text-xs', isCurrent ? 'text-primary' : 'text-muted-foreground')}>{isAssigning ? '选择中…' : isCurrent ? '当前项目' : '选择'}</span></button> })}</div></PopoverContent></Popover></DetailField>
            <TodoExecution workspace={agentWorkspaces.find(w => w.id === selected.workspaceId)} todo={selected} onStart={startTodoInWorkspace}
              onOpen={openLinkedSession} onSchedule={patchSelected}
              disabled={todoConflict || startingTodoId === selected.id || assigningTodoId === selected.id} />
            <DetailField label="关联会话">{selected.sessionLinks.length ? <div className="space-y-1">{selected.sessionLinks.map((link) => { const session = agentSessions.find((item) => item.id === link.sessionId); return <button key={link.sessionId} type="button" onClick={() => void openLinkedSession(link.sessionId)} className="flex w-full items-center justify-between gap-2 rounded-md bg-muted/45 px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted"><span className="min-w-0 flex-1 truncate">{session?.title ?? '打开关联会话'}</span><time className="shrink-0 tabular-nums text-[11px] text-muted-foreground">{new Date(link.lastTouchedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}</time></button> })}</div> : <span className="text-xs text-muted-foreground">尚未由 Agent Session 操作</span>}</DetailField></DetailSection><div className="flex items-center justify-between border-t border-border/60 pt-4"><Button size="sm" variant="ghost" onClick={() => void updateTodo(selected.id, { status: selected.status === 'completed' ? 'open' : 'completed', expectedUpdatedAt: todoBaseUpdatedAtRef.current ?? selected.updatedAt })}>{selected.status === 'completed' ? '恢复任务' : '标记完成'}</Button><Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setTodoPendingDeletion(selected)}><Trash2 size={14} />删除</Button></div></div></PlanningFloatingInspector>}
      </div>
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className={cn('max-w-xl gap-0 p-3', !advanced && 'top-[34%]')} hideClose>
          <DialogTitle className="sr-only">添加 Todo</DialogTitle>
          <ScrollRegion className="max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-lg border border-surface-border-strong bg-surface-raised focus-within:ring-1 focus-within:ring-focus/40">
            <form onSubmit={event => { event.preventDefault(); void createTodo() }}>
              <label className="sr-only" htmlFor="create-todo-title">任务内容</label>
              <Textarea id="create-todo-title" autoFocus value={quickTitle} onChange={(event) => setQuickTitle(event.target.value)} onKeyDown={(event) => { if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return; event.preventDefault(); void createTodo() }} placeholder="输入任务内容，Enter 创建，Shift+Enter 换行" className="min-h-[100px] resize-y rounded-none border-0 bg-transparent px-3 py-3 text-lg shadow-none focus-visible:ring-0" />
              <div className="flex flex-wrap items-center gap-2 border-t border-surface-border bg-surface-sunken/30 p-2">
                <TodoDatePicker value={quickDueAt} onChange={setQuickDueAt} className="h-9 max-w-36 rounded-md border border-surface-border-strong" />
                <Select value={quickPriority} onValueChange={(value) => setQuickPriority(value as Todo['priority'])}><SelectTrigger className={cn('h-9 w-auto gap-1.5 border-surface-border-strong bg-transparent px-2 text-sm shadow-none hover:bg-muted/70', quickPriority === 'high' && 'text-rose-600 dark:text-rose-400')}><Flag size={18} /><SelectValue /></SelectTrigger><SelectContent><SelectItem value="high">高优先级</SelectItem><SelectItem value="medium">中优先级</SelectItem><SelectItem value="low">低优先级</SelectItem></SelectContent></Select>
                <Select value={quickGroupId} onValueChange={setQuickGroupId}><SelectTrigger className="h-9 w-auto max-w-32 gap-1.5 border-surface-border-strong bg-transparent px-2 text-sm shadow-none hover:bg-muted/70"><ListTodo size={18} /><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__none__">不分组</SelectItem>{groups.map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent></Select>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <TodoCreateAdvancedToggle advanced={advanced} edited={advancedEdited} onToggleAdvanced={setAdvanced} />
                  <Button type="submit" size="sm" disabled={!quickTitle.trim() || isCreatingTodo || !!advancedIssue} className="h-9 px-4">{isCreatingTodo ? '添加中…' : '添加'}</Button>
                </div>
              </div>
              <TodoCreateAdvanced advanced={advanced} tags={tags} agentWorkspaces={agentWorkspaces} draft={draft}
                patch={changes => setDraft(current => ({ ...current, ...changes }))} dueAt={quickDueAt} issue={advancedIssue} disabled={isCreatingTodo} />
            </form>
          </ScrollRegion>
        </DialogContent>
      </Dialog>
      <AlertDialog open={todoPendingDeletion !== null} onOpenChange={(open) => { if (!open) setTodoPendingDeletion(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>确认删除 Todo</AlertDialogTitle><AlertDialogDescription>删除「{todoPendingDeletion?.title}」后无法恢复。</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void deleteTodo()} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">删除</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function TodoEmptyState({ onCreate }: { onCreate: () => void }): React.ReactElement {
  return <EmptyState className="min-h-56" icon={<ListTodo />} title="暂无 Todo" description="新建待办并设置完成时间。" action={<Button size="sm" onClick={onCreate}><Plus size={15} />新建 Todo</Button>} />
}

function DetailField({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return <div><label className="mb-2 block text-xs font-medium text-muted-foreground">{label}</label>{children}</div>
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }): React.ReactElement {
  return <section className="space-y-3 border-t pt-3"><h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>{children}</section>
}

function TodoListItem({
  todo,
  selected,
  todayEnd,
  onSelect,
  onToggle,
  onDelete,
}: {
  todo: Todo
  selected: boolean
  todayEnd: number
  onSelect: () => void
  onToggle: () => void
  onDelete: () => void
}): React.ReactElement {
  const pendingReminders = todo.reminders.filter((reminder) => reminder.status === 'pending').length
  const priorityLabel = todo.priority === 'high' ? '高优先级' : todo.priority === 'low' ? '低优先级' : '中优先级'
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect() } }}
      className={cn('group flex min-h-[62px] w-full items-center gap-3 border-b border-surface-border px-5 py-[9px] text-left transition-colors focus:outline-none', selected ? 'bg-primary/8 shadow-[inset_3px_0_0_hsl(var(--primary))]' : 'hover:bg-muted/40 focus-visible:bg-muted/40')}
    >
      <button type="button" aria-label={`${todo.status === 'completed' ? '恢复' : '完成'} ${todo.title}`} onClick={(event) => { event.stopPropagation(); onToggle() }} className={cn('mt-0.5 flex size-5 shrink-0 self-start items-center justify-center rounded-sm border transition-colors', todo.status === 'completed' ? 'border-primary bg-primary text-primary-foreground' : 'border-surface-border-strong text-transparent hover:border-primary hover:bg-primary hover:text-primary-foreground')}><Check size={12} /></button>
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-sm font-medium', todo.status === 'completed' && 'text-muted-foreground line-through')}>{todo.title}</span>
        <span className="mt-[5px] flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {todo.arrangement && todo.execution?.status !== 'pending' && <TodoMetaBadge tone={new Date(todo.arrangement.startAt).toDateString() === new Date(todayEnd).toDateString() ? 'today' : 'neutral'}>{dateTimeLabel(todo.arrangement.startAt, '开始')}</TodoMetaBadge>}
          {todo.dueAt !== undefined && <TodoMetaBadge tone={todo.dueAt < Date.now() && todo.status === 'open' ? 'overdue' : todo.dueAt <= todayEnd ? 'today' : 'neutral'}>{todo.dueAt < Date.now() && todo.status === 'open' && '已逾期 · '}{dateTimeLabel(todo.dueAt, '截止')}</TodoMetaBadge>}
          <TodoMetaBadge tone={todo.priority === 'high' ? 'high' : todo.priority === 'low' ? 'low' : 'medium'}>{priorityLabel}</TodoMetaBadge>
          {todo.group && <TodoMetaBadge>{todo.group.name}</TodoMetaBadge>}
          {todo.tags.map((tag) => <TodoMetaBadge key={tag.id}>#{tag.name}</TodoMetaBadge>)}
          {todo.execution && <TodoMetaBadge>{todo.execution.status === 'pending' ? dateTimeLabel(todo.execution.startAt, '自动开始') : executionLabel(todo.execution)}</TodoMetaBadge>}
          {pendingReminders > 0 && <TodoMetaBadge>提醒 {pendingReminders}</TodoMetaBadge>}
          {todo.sessionLinks.length > 0 && <TodoMetaBadge>会话 {todo.sessionLinks.length}</TodoMetaBadge>}
        </span>
      </span>
      <button type="button" aria-label={`删除 ${todo.title}`} onClick={(event) => { event.stopPropagation(); onDelete() }} onKeyDown={(event) => event.stopPropagation()} className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive focus-visible:outline-none"><Trash2 size={16} /></button>
    </div>
  )
}

function TodoMetaBadge({
  children,
  tone = 'neutral',
}: {
  children: React.ReactNode
  tone?: 'neutral' | 'today' | 'overdue' | 'high' | 'medium' | 'low'
}): React.ReactElement {
  const toneClass = tone === 'overdue' ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
    : tone === 'today' ? 'bg-warning/12 text-warning-foreground'
      : tone === 'high' ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
        : tone === 'medium' ? 'bg-warning/10 text-warning-foreground'
          : tone === 'low' ? 'bg-slate-500/10 text-slate-600 dark:text-slate-300'
            : 'bg-muted/70 text-muted-foreground'
  return <span className={cn('inline-flex min-h-[21px] max-w-full items-center break-words rounded-md px-1.5 text-xs leading-none transition-colors', toneClass)}>{children}</span>
}
