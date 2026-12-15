/**
 * 定时任务表单视图（Codex 风格，覆盖在中间内容区，非弹窗）
 *
 * 两栏布局：
 * - 左：大的自然语言任务描述输入框（主角）
 * - 右：配置栏（启用 / 状态信息 / 调度模式 / 模型 / 工作区 / 运行历史）
 *
 * 表单打开时 AppShell 会隐藏右侧文件面板，中间区域扩展到全宽。
 */

import * as React from 'react'
import { AutomationPendingTriggers } from './AutomationPendingTriggers'
import * as automationApi from '@/domains/automation/automation-api'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { Button } from '@profer/ui/primitives/button'
import { executionScopeAtom } from '@/atoms/execution-preferences'
import { ModelRecovery } from '@/components/agent-skills/ModelRecovery'
import { useExecutionPreferences } from '@/hooks/useExecutionPreferences'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { toast } from 'sonner'
import { AlertTriangle, ArrowLeft, Bell, Check, Clock, Loader2, Pencil, Play, Settings, X } from 'lucide-react'
import { detectIsWindows } from '@profer/ui'
import { cn } from '@/lib/utils'
import { Label } from '@profer/ui/primitives/label'
import { Switch } from '@profer/ui/primitives/switch'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@profer/ui/primitives/select'
import { Tooltip, TooltipTrigger, TooltipContent } from '@profer/ui/primitives/tooltip'
import { Popover, PopoverTrigger, PopoverContent } from '@profer/ui/primitives/popover'
import { ModelSelector } from '@/components/chat/ModelSelector'
import {
  automationFormAtom,
  automationsAtom,
  AUTOMATION_INTERVAL_OPTIONS,
  AUTOMATION_WEEKDAY_OPTIONS,
  automationToDraft,
  type AutomationDraft,
} from '@/atoms/automation-atoms'
import { agentWorkspacesAtom, agentSessionsAtom, agentChannelIdsAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { getVisibleAgentWorkspaces } from '@/lib/product-feature-flags'
import { activeSessionIdAtom } from '@/atoms/tab-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { useOpenSession } from '@/hooks/useOpenSession'
import { MarkdownRichEditor } from '@/components/diff/MarkdownRichEditor'
import type {
  AutomationFeishuNotificationTarget,
  AutomationRun,
  AutomationFeishuDestination,
} from '@profer/shared'
import type { AgentPreset, AgentRuntime } from '@profer/shared'
import { DEFAULT_AGENT_RUNTIME, DEFAULT_PRESET_ID } from '@profer/shared'
import { selectableAgentPresets } from '@/components/agent/preset-selector-utils'

import {
  applyExecutionDefaults, canAutoSave, requiresConfirmation, sessionLabels, canPersistDraft, isReadyToRun, listMissingFields, getDraftSignature,
  draftToCreateInput, draftToUpdateInput, getFeishuTarget,
  getFeishuBindingValue, formatFeishuBinding, createFeishuTarget,
} from '@/domains/automation/automation-form-utils'

const NO_FEISHU_BINDING = '__none__'
/** 预设选择器「跟随工作区默认」的哨兵值（Radix Select 不允许空字符串 value） */
const PRESET_FOLLOW_DEFAULT = '__default__'

function formatTime(ts?: number): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function formatRunStatus(status: AutomationRun['status']): string {
  if (status === 'success') return '完成'
  if (status === 'error') return '失败'
  return '跳过'
}

function AutomationPromptEmptyGuide(): React.ReactElement {
  return (
    <div className="rounded-xl bg-foreground/[0.035] p-4 shadow-inner">
      <div className="flex flex-col gap-3">
        <div>
          <div className="text-[13px] font-semibold text-foreground">推荐：让 Profer Agent 创建</div>
          <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
            在左侧会话里说清目标，并明确表示要求创建定时任务，Profer Agent 会生成任务描述，并补全周期、工作区和模型等配置，手动编辑更适合微调任务描述。
          </div>
        </div>
        <div className="h-px bg-border/50" />
        <div>
          <div className="text-[13px] font-medium text-foreground/85">手动编写时，只写任务本身</div>
          <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
            例：检查 Profer 仓库新增 issue，主动回复问答类问题，不清楚的部分整理到工作区目录下的 .context/issue-faq.md 文档；真正的 Bug 或请求罗列后发给我，不要记录任何重复的信息。
          </div>
        </div>
      </div>
    </div>
  )
}

type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'

function SaveStatusBadge({
  status,
  lastSavedAt,
}: {
  status: SaveStatus
  lastSavedAt: number | null
}): React.ReactElement | null {
  if (status === 'idle' && !lastSavedAt) return null

  let icon: React.ReactNode
  let text: string
  let tone = 'text-muted-foreground'

  if (status === 'dirty') {
    icon = <span className="size-1.5 rounded-full bg-muted-foreground/50" />
    text = '未保存'
  } else if (status === 'saving') {
    icon = <Loader2 className="size-3 animate-spin" />
    text = '保存中…'
  } else if (status === 'saved') {
    icon = <Check className="size-3 text-success" />
    text = '已保存 · 刚刚'
    tone = 'text-foreground/70'
  } else if (status === 'error') {
    icon = <AlertTriangle className="size-3" />
    text = '保存失败'
    tone = 'text-destructive'
  } else {
    icon = <Check className="size-3 text-muted-foreground/50" />
    text = '已保存'
  }

  return (
    <div
      className={cn(
        'titlebar-no-drag flex items-center gap-1.5 text-[11px] flex-shrink-0 tabular-nums select-none',
        tone,
      )}
      aria-live="polite"
      role="status"
    >
      {icon}
      <span>{text}</span>
    </div>
  )
}

export function AutomationFormView(): React.ReactElement | null {
  const isWindows = React.useMemo(() => detectIsWindows(), [])
  const [formState, setFormState] = useAtom(automationFormAtom)
  const setAutomations = useSetAtom(automationsAtom)
  const allWorkspaces = useAtomValue(agentWorkspacesAtom)
  const workspaces = React.useMemo(() => getVisibleAgentWorkspaces(allWorkspaces), [allWorkspaces])
  const automations = useAtomValue(automationsAtom)
  const agentChannelIds = useAtomValue(agentChannelIdsAtom)
  const [agentSessions, setAgentSessions] = useAtom(agentSessionsAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const currentAgentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const openSession = useOpenSession()

  const [form, setForm] = React.useState<AutomationDraft | null>(null)


  // 任务已绑定的工作区可能已被收纳：选项里必须保留它，
  // 否则 Select 会因缺少对应 value 而显示空白，用户看不清任务归属。
  const workspaceOptions = React.useMemo(() => {
    const bound = allWorkspaces.find((ws) => ws.id === form?.workspaceId)
    if (!bound || workspaces.some((ws) => ws.id === bound.id)) return workspaces
    return [...workspaces, bound]
  }, [allWorkspaces, workspaces, form?.workspaceId])
  const [editingName, setEditingName] = React.useState(false)
  const [runningNow, setRunningNow] = React.useState(false)
  const coreTarget = useAtomValue(coreTargetsAtom)
  const [feishuError, setFeishuError] = React.useState<string>()
  const [feishuBindings, setFeishuBindings] = React.useState<AutomationFeishuDestination[]>([])
  const [presets, setPresets] = React.useState<AgentPreset[]>([])
  // 停用的预设不能出现在选择菜单中（与会话预设选择器同一规则）
  const selectablePresets = React.useMemo(() => selectableAgentPresets(presets), [presets])
  const [defaultPresetId, setDefaultPresetId] = React.useState<string>(DEFAULT_PRESET_ID)
  const presetRequestIdRef = React.useRef(0)
  const [saveStatus, setSaveStatus] = React.useState<SaveStatus>('idle')
  const [lastSavedAt, setLastSavedAt] = React.useState<number | null>(null)
  const nameInputRef = React.useRef<HTMLInputElement>(null)
  const saveTimerRef = React.useRef<number | undefined>(undefined)
  const lastSavedSignatureRef = React.useRef('')
  const latestFormRef = React.useRef<AutomationDraft | null>(null)
  // 串行化保存，避免新建草稿在首次 create 返回前被重复创建。
  const persistInFlightRef = React.useRef<Promise<string | null> | null>(null)

  // 卸载/关闭过程中不再 setState（保存 IPC 是异步的，结束时表单可能已经被关掉了）
  const isMountedRef = React.useRef(true)
  React.useEffect(() => {
    isMountedRef.current = true
    return () => { isMountedRef.current = false }
  }, [])

  React.useEffect(() => {
    if (formState.open && formState.draft) {
      setForm({ ...formState.draft })

      lastSavedSignatureRef.current = formState.draft.id && canPersistDraft(formState.draft)
        ? getDraftSignature(formState.draft)
        : ''
      setSaveStatus('idle')
      setLastSavedAt(null)
    }
  }, [formState.open, formState.draft])

  React.useEffect(() => {
    if (!formState.open) return
    let current = true
    automationApi.listAgentSessions(true)
      .then(items => { if (current) setAgentSessions(items) })
      .catch((err: unknown) => console.error('[定时任务] 获取目标会话失败:', err))
    return () => { current = false }
  }, [formState.open, setAgentSessions, coreTarget.generation])

  const workspace = allWorkspaces.find(ws => ws.id === form?.workspaceId)
  const { preferences, available, channels, snapshot, error: preferenceError, retry, scope } = useExecutionPreferences(workspace?.executionPreferences, formState.open)
  const store = useStore()
  const formScope = React.useRef(scope)
  React.useEffect(() => {
    if (formScope.current !== scope) {
      persistInFlightRef.current = null
      if (formState.open) setFormState({ open: false, draft: null })
    }
    formScope.current = scope
  }, [scope, formState.open, setFormState])
  const defaultRoute = preferences?.automationModel
  const follows = !form?.bindToSession && form?.modelPolicy === 'workspace'
  const needsDefaults = !form?.id && !form?.bindToSession && !form?.modelPolicy && !form?.channelId && !form?.modelId
  const waiting = Boolean(form?.workspaceId && (needsDefaults || follows) && (!preferences || !workspace))
  const routeToCheck = follows ? defaultRoute : form?.channelId && form.modelId
    ? { channelId: form.channelId, modelId: form.modelId } : undefined
  const checking = !!routeToCheck && !channels && !preferenceError
  const unavailable = form && !waiting && (routeToCheck ? available(routeToCheck, form.agentRuntime) === false : follows)
  const blocked = waiting || checking || unavailable || formScope.current !== scope
  React.useEffect(() => {
    if (!formState.open || !form?.workspaceId || form.bindToSession || !preferences || !workspace) return
    setForm((prev) => {
      if (!prev || prev.workspaceId !== form.workspaceId || prev.bindToSession) return prev
      return applyExecutionDefaults(prev, preferences)
    })
  }, [formState.open, form?.workspaceId, form?.bindToSession, preferences, workspace])

  // 仅预填可见的当前工作区，未选择项目时保留草稿。
  React.useEffect(() => {
    if (!formState.open || !form || form.id || form.linkedTodoId || form.workspaceId) return
    const fallback = workspaces.find(ws => ws.id === currentAgentWorkspaceId)?.id
    if (fallback) {
      setForm((prev) => (prev && !prev.id && !prev.workspaceId ? { ...prev, workspaceId: fallback } : prev))
    }
  }, [formState.open, form?.id, form?.workspaceId, currentAgentWorkspaceId, workspaces])

  React.useEffect(() => {
    setFeishuBindings([])
    setFeishuError(undefined)
    if (!formState.open) return
    let active = true
    automationApi.automationMaintenance({ operation: 'feishu_destinations', coreGeneration: coreTarget.generation })
      .then(value => {
        if (!active) return
        if (!value || typeof value !== 'object' || !('result' in value) || !Array.isArray(value.result)) throw new Error('飞书目录响应无效')
        setFeishuBindings(value.result as AutomationFeishuDestination[])
      })
      .catch((err: unknown) => { if (active) setFeishuError(err instanceof Error ? err.message : '读取当前 Core 飞书目录失败') })
    return () => { active = false }
  }, [formState.open, coreTarget.currentId, coreTarget.generation])

  // 预设为工作区级配置：任务所选工作区变化时重拉该工作区的预设列表（内置 + 自定义）
  React.useEffect(() => {
    if (!formState.open) return
    const requestId = ++presetRequestIdRef.current
    const workspaceSlug = workspaces.find((ws) => ws.id === form?.workspaceId)?.slug
    automationApi.listAgentPresets(workspaceSlug)
      .then((list) => {
        if (requestId === presetRequestIdRef.current) setPresets(list)
      })
      .catch((err: unknown) => {
        if (requestId !== presetRequestIdRef.current) return
        console.error('[定时任务] 获取工作区预设失败:', err)
        setPresets([])
      })
    automationApi.getDefaultAgentPreset(workspaceSlug)
      .then((presetId) => {
        if (requestId === presetRequestIdRef.current) setDefaultPresetId(presetId)
      })
      .catch((err: unknown) => {
        if (requestId !== presetRequestIdRef.current) return
        console.error('[定时任务] 获取工作区默认预设失败:', err)
        setDefaultPresetId(DEFAULT_PRESET_ID)
      })
  }, [formState.open, form?.workspaceId, workspaces])

  React.useEffect(() => {
    latestFormRef.current = form
  }, [form])

  React.useEffect(() => {
    return () => {
      if (saveTimerRef.current !== undefined) {
        window.clearTimeout(saveTimerRef.current)
      }
    }
  }, [])

  const refreshAutomations = React.useCallback(async () => {
    const list = await automationApi.listAutomations()
    setAutomations(list)
    return list
  }, [setAutomations])

  const persistDraft = React.useCallback((draft: AutomationDraft, confirmed = false): Promise<string | null> => {
    if (blocked) return Promise.resolve(null)
    if (!confirmed && !canAutoSave(draft)) return Promise.resolve(null)
    if (!canPersistDraft(draft)) return Promise.resolve(draft.id ?? null)

    const previousPersist = persistInFlightRef.current
    const persistTask = (async (): Promise<string | null> => {
      const previousId = previousPersist ? await previousPersist.catch(() => null) : null
      if (store.get(executionScopeAtom) !== scope) return null
      const latestDraft = confirmed ? draft : latestFormRef.current
      if (latestDraft && !confirmed && !canAutoSave(latestDraft)) return null
      const baseDraft = latestDraft
        ? { ...latestDraft, id: latestDraft.id ?? previousId ?? draft.id }
        : { ...draft, id: draft.id ?? previousId ?? undefined }

      // 不完整任务（缺模型 / 工作区）强制不启用：避免无配置任务出现在「启用中」分组
      const draftToSave: AutomationDraft = isReadyToRun(baseDraft)
        ? baseDraft
        : { ...baseDraft, active: false }

      if (!canPersistDraft(draftToSave)) return draftToSave.id ?? null

      const signature = getDraftSignature(draftToSave)
      if (signature === lastSavedSignatureRef.current) return draftToSave.id ?? null

      try {
        if (isMountedRef.current) setSaveStatus('saving')
        if (draftToSave.id) {
          const updated = await automationApi.updateAutomation(draftToUpdateInput(draftToSave))
          if (store.get(executionScopeAtom) !== scope) return null
          if (!updated) throw new Error('定时任务不存在')
          lastSavedSignatureRef.current = signature
          setAutomations((prev) => prev.map((a) => (a.id === updated.id ? updated : a)))
          setForm((prev) => (prev ? { ...prev, id: updated.id, name: updated.name } : prev))
          if (isMountedRef.current) {
            setSaveStatus('saved')
            setLastSavedAt(Date.now())
          }
          return updated.id
        } else {
          const created = await automationApi.createAutomation(draftToCreateInput(draftToSave))
          if (store.get(executionScopeAtom) !== scope) return null
          const createdDraft = automationToDraft(created)
          lastSavedSignatureRef.current = getDraftSignature(createdDraft)
          setAutomations((prev) => [created, ...prev.filter((a) => a.id !== created.id)])
          setForm((prev) => (prev ? { ...prev, id: created.id, name: created.name } : prev))
          if (isMountedRef.current) {
            setSaveStatus('saved')
            setLastSavedAt(Date.now())
          }
          return created.id
        }
      } catch (err) {
        if (store.get(executionScopeAtom) !== scope) return null
        console.error('[定时任务] 自动保存失败:', err)
        if (isMountedRef.current) {
          setSaveStatus('error')
          toast.error('自动保存失败')
        }
        return null
      }
    })()

    persistInFlightRef.current = persistTask
    void persistTask.finally(() => {
      if (persistInFlightRef.current === persistTask) {
        persistInFlightRef.current = null
      }
    })
    return persistTask
  }, [setAutomations, blocked, scope, store])

  React.useEffect(() => {
    if (blocked || !formState.open || !form || !canAutoSave(form)) return

    const signature = getDraftSignature(form)
    if (signature === lastSavedSignatureRef.current) {
      // 用户撤回到上次保存的状态，清掉残留的 dirty
      setSaveStatus((prev) => (prev === 'dirty' ? 'idle' : prev))
      return
    }

    setSaveStatus('dirty')

    if (saveTimerRef.current !== undefined) {
      window.clearTimeout(saveTimerRef.current)
    }
    saveTimerRef.current = window.setTimeout(() => {
      void persistDraft(form)
    }, 500)

    return () => {
      if (saveTimerRef.current !== undefined) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = undefined
      }
    }
  }, [form, formState.open, persistDraft, blocked])

  // "已保存 · 刚刚" 高亮 3 秒后退化为静态"已保存"，避免一直占用视觉焦点
  React.useEffect(() => {
    if (saveStatus !== 'saved') return
    const timer = window.setTimeout(() => setSaveStatus('idle'), 3000)
    return () => window.clearTimeout(timer)
  }, [saveStatus])

  // 切换会话/Tab 时自动关闭表单
  const initialSessionRef = React.useRef<string | null | undefined>(undefined)
  React.useEffect(() => {
    if (!formState.open) {
      initialSessionRef.current = undefined
      return
    }
    if (initialSessionRef.current === undefined) {
      initialSessionRef.current = activeSessionId
      return
    }
    if (activeSessionId !== initialSessionRef.current) {
      const latest = latestFormRef.current
      if (latest) void persistDraft(latest)
      setFormState({ open: false, draft: null })
    }
  }, [activeSessionId, formState.open, persistDraft, setFormState])

  const [dayPopoverOpen, setDayPopoverOpen] = React.useState(false)

  if (!formState.open || !form) return null

  // 编辑模式下取实时的 automation（用于状态信息 + 运行历史，订阅 changed 后会刷新）
  const live = form.id ? automations.find((a) => a.id === form.id) : undefined

  const close = (): void => {
    const latest = latestFormRef.current
    if (latest) void persistDraft(latest)
    setFormState({ open: false, draft: null })
  }
  const update = (patch: Partial<AutomationDraft>): void => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  const updateFeishuNotification = (target: AutomationFeishuNotificationTarget | null): void => {
    update({ notificationTargets: target ? [target] : [] })
  }

  const handleRunNow = async (): Promise<void> => {
    const latest = latestFormRef.current
    if (blocked) return
    if (!latest || !isReadyToRun(latest)) {
      const missing = latest ? listMissingFields(latest) : ['任务名称', '任务描述', '模型', '工作区']
      toast.error(`请先补全：${missing.join('、')}`)
      return
    }

    if (requiresConfirmation(latest)) {
      if (persistInFlightRef.current) return
      setRunningNow(true)
      try {
        if (await persistDraft(latest, true)) {
          toast.success('已创建定时任务')
          setFormState({ open: false, draft: null })
        }
      } finally {
        setRunningNow(false)
      }
      return
    }
    setRunningNow(true)
    try {
      const automationId = await persistDraft(latest)
      if (!automationId) throw new Error('任务尚未创建')
      await automationApi.runAutomationNow(automationId)
      toast.success('已提交运行请求', { description: '请在运行记录中查看排队、阻塞或执行结果。' })
      await refreshAutomations()
      const sessions = await automationApi.listAgentSessions()
      setAgentSessions(sessions)
    } catch (err) {
      console.error('[定时任务] 立即运行失败:', err)
      toast.error('立即运行失败')
    } finally {
      if (isMountedRef.current) setRunningNow(false)
    }
  }

  /** 跳到目标会话，先关掉表单 overlay，再复用现有 openSession。 */
  const handleOpenTargetSession = async (sessionId: string): Promise<void> => {
    if (!sessionId) {
      toast.error('这条记录没有可打开的会话')
      return
    }

    let session = agentSessions.find((s) => s.id === sessionId)
    if (!session) {
      // 运行历史会话可能已归档：拉全量（含归档）查找
      const sessions = await automationApi.listAgentSessions(true)
      setAgentSessions(sessions)
      session = sessions.find((s) => s.id === sessionId)
    }

    if (!session) {
      toast.error('该会话已不存在')
      return
    }

    const latest = latestFormRef.current
    if (latest) void persistDraft(latest)
    setFormState({ open: false, draft: null })
    setActiveView('conversations')
    openSession('agent', session.id, session.title)
  }

  const startEditName = (): void => {
    setEditingName(true)
    requestAnimationFrame(() => nameInputRef.current?.focus())
  }
  const commitName = async (): Promise<void> => {
    const name = form.name.trim()
    if (!name) {
      toast.error('任务名称不能为空')
      nameInputRef.current?.focus()
      return
    }
    setEditingName(false)
    update({ name })
    void persistDraft({ ...form, name })
  }
  const handleNameKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void commitName()
    } else if (e.key === 'Escape') {
      setForm((prev) => (prev ? { ...prev, name: live?.name ?? formState.draft?.name ?? prev.name } : prev))
      setEditingName(false)
    }
  }

  const isEdit = !!form.id

  const compatibleBoundSessions = agentSessions.filter((session) =>
    session.workspaceId === form.workspaceId && session.channelId && session.modelId && !session.archived
    && !session.draft && !session.sourceDelegationId && !session.parentSessionId
    && (!session.permissionMode || session.permissionMode === 'bypassPermissions'),
  )
  const mode = form.bindToSession ? 'bind' : form.sessionMode
  const linkedCreation = requiresConfirmation(form)
  const childMode = form.childPending ? 'fixed' : form.childModelPolicy?.mode ?? 'workspace'
  const selectedModel = form.channelId && form.modelId
    ? { channelId: form.channelId, modelId: form.modelId }
    : null
  const feishuTarget = getFeishuTarget(form.notificationTargets)
  const selectedFeishuBinding = feishuTarget
    ? feishuBindings.find((binding) => binding.botId === feishuTarget.botId && binding.chatId === feishuTarget.chatId)
    : undefined
  const selectedFeishuBindingValue = selectedFeishuBinding
    ? getFeishuBindingValue(selectedFeishuBinding)
    : NO_FEISHU_BINDING

  return (
    <div className="titlebar-no-drag absolute inset-0 z-10 bg-content-area flex animate-in fade-in duration-200">
      {/* 左栏：自然语言任务描述（主角） */}
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center gap-2 px-6 py-4 flex-shrink-0">
          <button
            type="button"
            onClick={close}
            className="titlebar-no-drag mr-1 flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            aria-label="返回任务列表"
          >
            <ArrowLeft className="size-3.5" />
            <span>{linkedCreation ? '取消' : '自动任务'}</span>
          </button>
          <Clock className="size-4 text-primary flex-shrink-0" />
          {editingName ? (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <input
                ref={nameInputRef}
                value={form.name}
                onChange={(e) => update({ name: e.target.value })}
                onKeyDown={handleNameKeyDown}
                onBlur={() => { void commitName() }}
                placeholder="未命名任务"
                className="flex-1 bg-transparent text-sm font-semibold text-foreground border-b border-primary/50 outline-none px-0 py-0.5 min-w-0"
                maxLength={100}
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void commitName() }}
                className="p-1 text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
              >
                <Check className="size-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <span className="truncate text-sm font-semibold text-foreground">
                {form.name.trim() || (isEdit ? '未命名任务' : '新建定时任务')}
              </span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={startEditName}
                className="p-1 text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
                aria-label="重命名任务"
              >
                <Pencil className="size-3.5" />
              </button>
            </div>
          )}
          {linkedCreation ? <span className="text-xs text-muted-foreground">待确认 · 未创建</span>
            : <SaveStatusBadge status={saveStatus} lastSavedAt={lastSavedAt} />}
        </div>
        <div className="flex-1 min-h-0 px-6 pb-6 flex flex-col gap-3">
          <div className="flex items-center">
            <Label htmlFor="automation-prompt" className="text-xs font-medium text-muted-foreground">
              任务编写
            </Label>
          </div>
          <div className="min-h-0 flex-1">
            <div className="flex h-full min-h-0 flex-col gap-3">
              <AutomationPromptEmptyGuide />
              <div
                id="automation-prompt"
                className="min-h-0 flex-1 overflow-y-auto rounded-xl bg-foreground/[0.03] shadow-inner scrollbar-thin"
              >
                <MarkdownRichEditor
                  value={form.prompt}
                  editing
                  onChange={(value) => update({ prompt: value })}
                  onSave={() => undefined}
                  onCancel={() => undefined}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 右栏：配置 sidebar */}
      <div className="w-[340px] flex-shrink-0 border-l border-border/50 flex flex-col bg-content-area">
        <div className="flex items-center justify-between gap-2 px-4 py-4 flex-shrink-0">
          <span className="text-sm font-semibold text-foreground">配置</span>
          <div className="flex items-center gap-1">
            {!isWindows && (
            <button
              onClick={close}
              className="titlebar-no-drag p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-foreground/[0.06] transition-colors"
            >
              <X className="size-4" />
            </button>
          )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-4 flex flex-col gap-5">
          {/* 启用开关（最上）：模型 / 工作区缺失时禁用，避免 UI 状态与持久化结果不一致 */}
          <div className="flex items-center justify-between">
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="auto-active">启用</Label>
              <span className="text-xs text-muted-foreground">
                {isReadyToRun(form) ? '关闭后任务暂停调度' : `补全${listMissingFields(form).join('、')}后方可启用`}
              </span>
            </div>
            <Switch
              id="auto-active"
              checked={form.active && isReadyToRun(form)}
              disabled={blocked || !isReadyToRun(form)}
              onCheckedChange={(checked) => update({ active: checked })}
            />
          </div>

          {/* 状态信息（编辑模式显示） */}
          {isEdit && (
            <div className="rounded-lg bg-foreground/[0.03] p-3 flex flex-col gap-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-muted-foreground">上次运行</span>
                <span className="text-foreground/80 tabular-nums">{formatTime(live?.lastRunAt)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">下次运行</span>
                <span className="text-foreground/80 tabular-nums">
                  {live?.active ? formatTime(live?.nextRunAt) : '已暂停'}
                </span>
              </div>
              {live?.dispatchBlockReason && !live.pendingTriggers?.length && (
                <div className="mt-1 rounded-md bg-warning/10 px-2 py-1.5 text-warning-foreground">
                  目标会话暂不可用，任务已保留待处理：{live.dispatchBlockReason}
                </div>
              )}
            </div>
          )}

          {isEdit && live && (
            <AutomationPendingTriggers
              triggers={live.pendingTriggers}
              formatTime={formatTime}
              onOpenSession={(sessionId) => { void handleOpenTargetSession(sessionId) }}
            />
          )}

          {/* 调度模式 */}
          <div className="flex flex-col gap-2">
            <Label>运行频率</Label>
            <Select
              value={form.scheduleType}
              onValueChange={(v) => update({ scheduleType: v as AutomationDraft['scheduleType'] })}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="once">仅一次</SelectItem>
                <SelectItem value="interval">每隔一段时间</SelectItem>
                <SelectItem value="daily">每天定点</SelectItem>
                <SelectItem value="weekly">每周定点</SelectItem>
                <SelectItem value="monthly">每月定点</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {form.scheduleType === 'once' && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="auto-once">执行时间 · {Intl.DateTimeFormat().resolvedOptions().timeZone}</Label>
              <input id="auto-once" type="datetime-local" className="rounded-md border border-input bg-transparent px-3 py-2 text-sm"
                value={form.scheduledAt ? new Date(form.scheduledAt - new Date(form.scheduledAt).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}
                onChange={(event) => update({ scheduledAt: Date.parse(event.target.value) || undefined })} />
            </div>
          )}

          {/* interval 模式：自定义分钟 */}
          {form.scheduleType === 'interval' && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="auto-interval">运行间隔（分钟）</Label>
              <div className="flex items-center gap-2">
                <input
                  id="auto-interval"
                  type="number"
                  min={1}
                  value={form.intervalMinutes}
                  onChange={(e) => update({ intervalMinutes: Math.max(1, Number(e.target.value) || 1) })}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <span className="text-xs text-muted-foreground shrink-0">分钟一次</span>
              </div>
            </div>
          )}

          {/* daily 模式：多时刻标签 */}
          {form.scheduleType === 'daily' && (
            <div className="flex flex-col gap-2">
              <Label>时刻（支持多个）</Label>
              <div className="flex flex-wrap gap-2">
                {form.timeOfDay.map((t, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-xs text-primary"
                  >
                    {t}
                    <button
                      type="button"
                      onClick={() => update({ timeOfDay: form.timeOfDay.filter((_, j) => j !== i) })}
                      className="ml-0.5 rounded-full hover:bg-primary/20 p-0.5"
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      disabled={form.timeOfDay.length >= 10}
                      className="inline-flex items-center gap-1 rounded-md border border-dashed border-muted-foreground/40 px-2 py-1 text-xs text-muted-foreground hover:border-primary/50 hover:text-primary disabled:opacity-40"
                    >
                      + 添加时刻
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="w-48 p-2" align="start">
                    <div className="flex flex-col gap-1">
                      <div className="text-[11px] text-muted-foreground mb-1">快捷预设</div>
                      {['07:00', '08:00', '09:00', '12:00', '14:00', '18:00', '20:00', '22:00'].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={form.timeOfDay.includes(preset)}
                          onClick={() => update({ timeOfDay: [...form.timeOfDay, preset].sort() })}
                          className="rounded px-2 py-1 text-left text-xs hover:bg-foreground/[0.06] disabled:opacity-30"
                        >
                          {preset}
                        </button>
                      ))}
                      <div className="border-t mt-1 pt-1">
                        <div className="text-[11px] text-muted-foreground mb-1">自定义</div>
                        <input
                          type="time"
                          className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              const val = (e.target as HTMLInputElement).value
                              if (val && /^([01]\d|2[0-3]):[0-5]\d$/.test(val) && !form.timeOfDay.includes(val)) {
                                update({ timeOfDay: [...form.timeOfDay, val].sort() })
                              }
                            }
                          }}
                        />
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
            </div>
          )}

          {/* weekly 模式：星期多选 + 多时刻 */}
          {form.scheduleType === 'weekly' && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-2">
                <Label>星期</Label>
                <div className="flex gap-1">
                  {AUTOMATION_WEEKDAY_OPTIONS.map((opt) => {
                    const active = form.dayOfWeek.includes(opt.value)
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          if (active && form.dayOfWeek.length <= 1) return // 至少保留 1 个
                          update({ dayOfWeek: active ? form.dayOfWeek.filter((d) => d !== opt.value) : [...form.dayOfWeek, opt.value].sort((a, b) => a - b) })
                        }}
                        className={cn(
                          'flex-1 h-8 rounded-md text-xs font-medium transition-colors',
                          active
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08]',
                        )}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <Label>时刻（支持多个）</Label>
                <div className="flex flex-wrap gap-2">
                  {form.timeOfDay.map((t, i) => (
                    <span
                      key={i}
                      className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-xs text-primary"
                    >
                      {t}
                      <button
                        type="button"
                        onClick={() => update({ timeOfDay: form.timeOfDay.filter((_, j) => j !== i) })}
                        className="ml-0.5 rounded-full hover:bg-primary/20 p-0.5"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        disabled={form.timeOfDay.length >= 10}
                        className="inline-flex items-center gap-1 rounded-md border border-dashed border-muted-foreground/40 px-2 py-1 text-xs text-muted-foreground hover:border-primary/50 hover:text-primary disabled:opacity-40"
                      >
                        + 添加时刻
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-48 p-2" align="start">
                      <div className="flex flex-col gap-1">
                        <div className="text-[11px] text-muted-foreground mb-1">快捷预设</div>
                        {['07:00', '08:00', '09:00', '12:00', '14:00', '18:00', '20:00', '22:00'].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            disabled={form.timeOfDay.includes(preset)}
                            onClick={() => update({ timeOfDay: [...form.timeOfDay, preset].sort() })}
                            className="rounded px-2 py-1 text-left text-xs hover:bg-foreground/[0.06] disabled:opacity-30"
                          >
                            {preset}
                          </button>
                        ))}
                        <div className="border-t mt-1 pt-1">
                          <div className="text-[11px] text-muted-foreground mb-1">自定义</div>
                          <input
                            type="time"
                            className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                const val = (e.target as HTMLInputElement).value
                                if (val && /^([01]\d|2[0-3]):[0-5]\d$/.test(val) && !form.timeOfDay.includes(val)) {
                                  update({ timeOfDay: [...form.timeOfDay, val].sort() })
                                }
                              }
                            }}
                          />
                        </div>
                      </div>
                    </PopoverContent>
                  </Popover>
                </div>
              </div>
            </div>
          )}

          {/* monthly 模式：日期多选 + 多时刻 */}
          {form.scheduleType === 'monthly' && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-2">
                <Label>日期（支持多选）</Label>
                <Popover open={dayPopoverOpen} onOpenChange={setDayPopoverOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="flex h-9 items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm hover:bg-foreground/[0.02] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <span>{form.dayOfMonth.length === 0 ? '未选择' : form.dayOfMonth.length <= 3 ? form.dayOfMonth.map((d) => `${d} 号`).join('、') : `${form.dayOfMonth.length} 个日期`}</span>
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="w-56 p-2" align="start">
                    <div className="grid grid-cols-7 gap-0.5">
                      {['一', '二', '三', '四', '五', '六', '日'].map((d) => (
                        <div key={d} className="flex h-7 items-center justify-center text-[11px] font-medium text-muted-foreground">
                          {d}
                        </div>
                      ))}
                      {Array.from({ length: 31 }, (_, i) => {
                        const day = i + 1
                        const selected = form.dayOfMonth.includes(day)
                        return (
                          <button
                            key={day}
                            type="button"
                            onClick={() => {
                              if (selected && form.dayOfMonth.length <= 1) return
                              update({ dayOfMonth: selected ? form.dayOfMonth.filter((d) => d !== day) : [...form.dayOfMonth, day].sort((a, b) => a - b) })
                            }}
                            className={cn(
                              'flex h-7 items-center justify-center rounded-md text-[13px] transition-colors',
                              selected
                                ? 'bg-primary text-primary-foreground'
                                : 'text-foreground hover:bg-foreground/[0.06]',
                            )}
                          >
                            {day}
                          </button>
                        )
                      })}
                    </div>
                  </PopoverContent>
                </Popover>
                {form.dayOfMonth.some((d) => d >= 29) && (
                  <span className="pl-2.5 text-xs text-muted-foreground leading-relaxed">
                    如当月无对应日期，将在当月最后一天执行
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <Label>时刻（支持多个）</Label>
                <div className="flex flex-wrap gap-2">
                  {form.timeOfDay.map((t, i) => (
                    <span
                      key={i}
                      className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-xs text-primary"
                    >
                      {t}
                      <button
                        type="button"
                        onClick={() => update({ timeOfDay: form.timeOfDay.filter((_, j) => j !== i) })}
                        className="ml-0.5 rounded-full hover:bg-primary/20 p-0.5"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        disabled={form.timeOfDay.length >= 10}
                        className="inline-flex items-center gap-1 rounded-md border border-dashed border-muted-foreground/40 px-2 py-1 text-xs text-muted-foreground hover:border-primary/50 hover:text-primary disabled:opacity-40"
                      >
                        + 添加时刻
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-48 p-2" align="start">
                      <div className="flex flex-col gap-1">
                        <div className="text-[11px] text-muted-foreground mb-1">快捷预设</div>
                        {['07:00', '08:00', '09:00', '12:00', '14:00', '18:00', '20:00', '22:00'].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            disabled={form.timeOfDay.includes(preset)}
                            onClick={() => update({ timeOfDay: [...form.timeOfDay, preset].sort() })}
                            className="rounded px-2 py-1 text-left text-xs hover:bg-foreground/[0.06] disabled:opacity-30"
                          >
                            {preset}
                          </button>
                        ))}
                        <div className="border-t mt-1 pt-1">
                          <div className="text-[11px] text-muted-foreground mb-1">自定义</div>
                          <input
                            type="time"
                            className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                const val = (e.target as HTMLInputElement).value
                                if (val && /^([01]\d|2[0-3]):[0-5]\d$/.test(val) && !form.timeOfDay.includes(val)) {
                                  update({ timeOfDay: [...form.timeOfDay, val].sort() })
                                }
                              }
                            }}
                          />
                        </div>
                      </div>
                    </PopoverContent>
                  </Popover>
                </div>
              </div>
            </div>
          )}

          {/* 工作区（必选，默认填入当前会话所在工作区） */}
          <div className="flex flex-col gap-2">
            <Label>工作区</Label>
            {workspaces.length === 0 ? (
              <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-foreground">
                <Settings size={14} className="shrink-0" />
                <span>尚未创建任何工作区</span>
                <button
                  type="button"
                  className="ml-auto text-xs underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => {
                    setSettingsTab('agent')
                    setSettingsOpen(true)
                  }}
                >
                  前往 Agent 设置
                </button>
              </div>
            ) : (
              <Select
                disabled={form.bindToSession || !!form.linkedTodoId}
                value={form.workspaceId ?? ''}
                onValueChange={(v) => update({ workspaceId: v, presetId: undefined, ...(!form.id && form.modelPolicy !== 'fixed' ? { modelPolicy: undefined, channelId: '', modelId: undefined } : {}) })}
              >
                <SelectTrigger><SelectValue placeholder="选择工作区" /></SelectTrigger>
                <SelectContent>
                  {workspaceOptions.map((ws) => (
                    <SelectItem key={ws.id} value={ws.id}>
                      {ws.name}{ws.archived ? '（已收纳）' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label>执行会话</Label>
            <div className="grid grid-cols-4 rounded-lg bg-foreground/[0.05] p-1">
              {(['daily', 'reuse', 'fresh', 'bind'] as const).map((key) => (
                <button key={key} type="button" aria-pressed={mode === key}
                  className="rounded-md py-1.5 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                  onClick={() => {
                    if (mode === key) return
                    update({ bindToSession: key === 'bind', sessionMode: key === 'bind' ? form.sessionMode : key,
                      sessionModeSelected: true, boundSessionId: undefined, bindingPending: false })
                  }}>{sessionLabels[key]}</button>
              ))}
            </div>
            {form.bindToSession && (
              <Select value={form.boundSessionId ?? ''} onValueChange={(id) => {
                const target = compatibleBoundSessions.find((session) => session.id === id)
                if (target?.channelId && target.modelId) update({ boundSessionId: id, bindingPending: true,
                  modelPolicy: 'fixed', channelId: target.channelId, modelId: target.modelId,
                  agentRuntime: target.agentRuntime ?? DEFAULT_AGENT_RUNTIME, presetId: target.presetId })
              }}>
                <SelectTrigger><SelectValue placeholder="选择目标会话" /></SelectTrigger>
                <SelectContent>
                  {compatibleBoundSessions.map((session) => (
                    <SelectItem key={session.id} value={session.id}>{session.title || '未命名会话'}</SelectItem>
                  ))}
                  {form.boundSessionId && !compatibleBoundSessions.some((session) => session.id === form.boundSessionId) && (
                    <SelectItem value={form.boundSessionId} disabled>目标会话不可用</SelectItem>
                  )}
                </SelectContent>
              </Select>
            )}
            {form.bindToSession && form.boundSessionId && (
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={!form.bindingPending} disabled={form.boundSessionId === live?.boundSessionId && !form.bindingPending}
                  onChange={(event) => update({ bindingPending: !event.target.checked })} />允许定时向此会话追加消息
              </label>
            )}
            <p className="text-xs text-muted-foreground">{{ daily: '跨日或上下文占用达到 70% 时新建。', reuse: '跨天延续任务会话，配置不兼容时新建。', fresh: '不带入旧对话，保留运行记录。', bind: '沿用会话配置，忙碌时排队。切换模式可解除绑定。' }[mode]}</p>
          </div>

          {/* 运行时决定模型协议，切换时清空旧模型，避免把 Claude 模型带给 Pi（或反向）。 */}
          <div className="flex flex-col gap-2">
            <Label>运行时</Label>
            <Select
              disabled={form.bindToSession}
              value={form.agentRuntime}
              onValueChange={(value) => {
                const agentRuntime = value as AgentRuntime
                if (agentRuntime === form.agentRuntime) return
                update({ agentRuntime, modelPolicy: 'fixed', channelId: '', modelId: undefined })
              }}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="claude">Claude</SelectItem>
                <SelectItem value="pi">Pi</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* 选择模型（Claude 仅显示 Agent 兼容渠道；Pi 使用 OpenAI 协议模型）。 */}
          <div className="flex flex-col gap-2">
            <Label>主模型</Label>
            {preferenceError && <div role="alert" className="text-xs text-destructive">{preferenceError} <Button size="sm" variant="outline" onClick={() => void retry()}>重新加载</Button></div>}
            {waiting && !preferenceError && <p role="status" className="text-xs text-muted-foreground">正在加载执行偏好…</p>}
            {checking && <p role="status" className="text-xs text-muted-foreground">正在核对模型目录…</p>}
            {unavailable && (form.bindToSession
              ? <p role="alert" className="text-xs text-destructive">绑定会话的模型不可用。请更换执行会话，或先解除绑定再选择模型。</p>
              : <ModelRecovery scope="automation" channels={channels} runtime={form.agentRuntime} original={routeToCheck}
                  preferred={follows ? snapshot?.preferences.automationModel : defaultRoute}
                  onChoose={route => update({ ...route, modelPolicy: 'fixed' })} />)}
            <Select disabled={form.bindToSession} value={form.modelPolicy ?? 'fixed'}
              onValueChange={(value) => update(value === 'workspace'
                ? { modelPolicy: 'workspace', channelId: defaultRoute?.channelId ?? '', modelId: defaultRoute?.modelId }
                : { modelPolicy: 'fixed' })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="workspace" disabled={!defaultRoute}>跟随工作区默认{!defaultRoute && '（未配置）'}</SelectItem>
                <SelectItem value="fixed">{form.bindToSession ? '沿用会话' : '固定模型'}</SelectItem>
              </SelectContent>
            </Select>
            {coreTarget.currentId === 'local' && form.agentRuntime === 'claude' && agentChannelIds.length === 0 ? (
              <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-foreground">
                <Settings size={14} className="shrink-0" />
                <span>尚未启用任何 Agent 兼容渠道</span>
                <button
                  type="button"
                  className="ml-auto text-xs underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => {
                    setSettingsTab('channels')
                    setSettingsOpen(true)
                  }}
                >
                  前往渠道设置
                </button>
              </div>
            ) : (
              <ModelSelector
                filterChannelIds={coreTarget.currentId !== 'local' || form.agentRuntime === 'pi' ? undefined : agentChannelIds}
                disabled={form.bindToSession || form.modelPolicy === 'workspace'}
                externalSelectedModel={selectedModel}
                showChannelInTrigger
                preferredProtocol={form.agentRuntime === 'pi' ? 'openai' : 'anthropic'}
                strictProtocolFilter
                runtime={form.agentRuntime}
                onModelSelect={(opt) => update({ modelPolicy: 'fixed', channelId: opt.channelId, modelId: opt.modelId })}
              />
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label>子代理默认模型</Label>
            <Select value={childMode} onValueChange={(value) => update({ childPending: value === 'fixed',
              childModelPolicy: value === 'parent' ? { mode: 'parent' } : undefined })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="workspace">跟随工作区默认</SelectItem>
                <SelectItem value="parent">跟随主模型</SelectItem>
                <SelectItem value="fixed">固定模型</SelectItem>
              </SelectContent>
            </Select>
            {childMode === 'fixed' && <ModelSelector
              filterChannelIds={coreTarget.currentId !== 'local' || form.agentRuntime === 'pi' ? undefined : agentChannelIds}
              externalSelectedModel={form.childModelPolicy?.mode === 'fixed' ? form.childModelPolicy.route : null}
              showChannelInTrigger runtime={form.agentRuntime} strictProtocolFilter
              preferredProtocol={form.agentRuntime === 'pi' ? 'openai' : 'anthropic'}
              onModelSelect={({ channelId, modelId }) => update({ childPending: false, childModelPolicy: { mode: 'fixed', route: { channelId, modelId } } })}
            />}
          </div>

          {/* 预设：决定子会话的岗位能力（提示词段/工具裁剪/推理档位），权限与推理以本任务配置优先 */}
          <div className="flex flex-col gap-2">
            <Label>预设</Label>
            <Select
              disabled={form.bindToSession}
              value={form.presetId ?? PRESET_FOLLOW_DEFAULT}
              onValueChange={(v) => update({ presetId: v === PRESET_FOLLOW_DEFAULT ? undefined : v })}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={PRESET_FOLLOW_DEFAULT}>
                  跟随工作区默认（{selectablePresets.find((p) => p.id === defaultPresetId)?.name ?? '标准'}）
                </SelectItem>
                {selectablePresets.map((preset) => (
                  <SelectItem key={preset.id} value={preset.id}>
                    {preset.name}{preset.isBuiltin ? '（内置）' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground leading-relaxed">
              预设决定子会话的岗位能力（提示词段、工具裁剪、推理强度）。预设的权限设置不覆盖上面的运行权限，无人值守安全优先。
            </span>
          </div>

          {/* 飞书通知 */}
          {feishuError && <p role="alert" className="text-xs text-destructive">{feishuError}</p>}
          <div className="flex flex-col gap-2 rounded-lg bg-foreground/[0.03] p-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-start gap-2">
                <Bell className="size-4 shrink-0 mt-0.5 text-primary" />
                <div className="flex flex-col gap-0.5">
                  <Label htmlFor="auto-feishu-notify">飞书通知</Label>
                  <span className="text-xs text-muted-foreground leading-relaxed">
                    任务结束后把结果推送到当前 Core 的飞书通知目标
                  </span>
                </div>
              </div>
              <Switch
                id="auto-feishu-notify"
                checked={feishuTarget?.enabled === true}
                onCheckedChange={(checked) => {
                  if (!checked) {
                    updateFeishuNotification(null)
                    return
                  }
                  const target = selectedFeishuBinding ?? feishuBindings[0]
                  if (!target) {
                    toast.error('暂无飞书绑定，请先在飞书里向 Bot 发送一条消息')
                    return
                  }
                  updateFeishuNotification(feishuTarget
                    ? { ...feishuTarget, enabled: true }
                    : createFeishuTarget(target))
                }}
              />
            </div>

            {feishuTarget?.enabled === true && (
              <div className="flex flex-col gap-2 pt-1">
                <Select
                  value={selectedFeishuBindingValue}
                  onValueChange={(value) => {
                    const binding = feishuBindings.find((item) => getFeishuBindingValue(item) === value)
                    if (!binding) return
                    updateFeishuNotification({
                      ...createFeishuTarget(binding),
                      trigger: feishuTarget.trigger,
                    })
                  }}
                >
                  <SelectTrigger><SelectValue placeholder="选择飞书聊天" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_FEISHU_BINDING} disabled>
                      {feishuBindings.length === 0 ? '暂无飞书绑定' : '选择飞书聊天'}
                    </SelectItem>
                    {feishuBindings.map((binding) => (
                      <SelectItem key={getFeishuBindingValue(binding)} value={getFeishuBindingValue(binding)}>
                        {formatFeishuBinding(binding)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={feishuTarget.trigger}
                  onValueChange={(value) => {
                    updateFeishuNotification({
                      ...feishuTarget,
                      trigger: value as AutomationFeishuNotificationTarget['trigger'],
                    })
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="always">成功或失败都通知</SelectItem>
                    <SelectItem value="success">仅成功时通知</SelectItem>
                    <SelectItem value="error">仅失败时通知</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {/* 权限模式 */}
          <div className="flex flex-col gap-2">
            <Label>运行权限</Label>
            <Select
              value={form.permissionMode}
              onValueChange={(v) => update({ permissionMode: v as AutomationDraft['permissionMode'] })}
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="bypassPermissions">完全自动</SelectItem>
                <SelectItem value="auto">自动审批</SelectItem>
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground leading-relaxed">
              {form.permissionMode === 'bypassPermissions'
                ? '所有工具调用自动允许（推荐用于无人值守）。'
                : '由 SDK 内置审批器判断，危险操作仍会请求确认；无人值守时这些请求会一直挂起，需手动到会话中处理。'}
            </span>
          </div>

          {form.permissionMode === 'bypassPermissions' && (
            <div className="flex gap-2 rounded-lg bg-warning/10 p-3 text-xs text-warning-foreground">
              <AlertTriangle className="size-4 shrink-0 mt-0.5" />
              <span>此任务将以「完全权限」无人值守运行，可自主读写文件、执行命令。请确认任务内容安全可信。</span>
            </div>
          )}

          {/* 运行历史（编辑模式） */}
          {isEdit && live && (
            <div className="flex flex-col gap-1.5">
              <Label>运行历史</Label>
              {live.runHistory.length === 0 ? (
                <div className="text-xs text-muted-foreground py-1">暂无运行记录</div>
              ) : (
                <div className="flex flex-col gap-1">
                  {live.runHistory.slice(0, 10).map((run, i) => {
                    const hasSessionId = !!run.sessionId
                    return (
                      <Tooltip key={`${run.runAt}-${i}`}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => { void handleOpenTargetSession(run.sessionId) }}
                            disabled={!hasSessionId}
                            title={hasSessionId ? undefined : '这条记录没有可打开的会话'}
                            className="flex items-center gap-2 px-1.5 py-1 -mx-1.5 rounded-md text-[11px] text-foreground/60 text-left transition-colors enabled:hover:bg-foreground/[0.04] enabled:hover:text-foreground/80 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <span className="tabular-nums">{formatTime(run.runAt)}</span>
                            <span className="shrink-0 text-foreground/45">{formatRunStatus(run.status)}</span>
                            <span className="text-foreground/35 truncate">
                              {run.status === 'success' && run.durationMs ? `${(run.durationMs / 1000).toFixed(1)}s` : ''}
                              {run.status === 'error' ? (run.error ?? '失败') : ''}
                              {run.status === 'skipped' ? (run.skipReason ?? '跳过') : ''}
                            </span>
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="left">
                          {run.execution && <div>{run.execution.channelId} / {run.execution.modelId ?? '未记录型号'} · {run.execution.sessionReason}</div>}
                          {hasSessionId ? '点击以跳转到该次会话' : '这条记录没有可打开的会话'}
                        </TooltipContent>
                      </Tooltip>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
        {/* 底部运行一次按钮 */}
        <div className="flex-shrink-0 px-4 py-6 border-t border-border/50 bg-content-area">
          <div className="mb-3 text-xs leading-5 text-muted-foreground">
            <p className="truncate">{workspaceOptions.find(item => item.id === form.workspaceId)?.name ?? '请选择工作区'} · {form.agentRuntime} · {form.bindToSession ? compatibleBoundSessions.find(s => s.id === form.boundSessionId)?.title ?? '目标不可用' : sessionLabels[mode]}</p>
            <p className="truncate">{form.channelId || '待选渠道'} · {form.modelId || '待选模型'}{form.modelPolicy === 'workspace' && '（跟随工作区）'}</p>
            {linkedCreation && <p>无人值守执行 · {form.scheduleType === 'once' && form.scheduledAt ? new Date(form.scheduledAt).toLocaleString() : '按所选频率调度'}</p>}
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="w-full">
                <button
                  type="button"
                  onClick={() => { void handleRunNow() }}
                  disabled={blocked || runningNow || !isReadyToRun(form)}
                  className="titlebar-no-drag w-full h-9 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 transition-colors flex items-center justify-center gap-1.5 shadow-sm"
                >
                  {runningNow ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                  <span>{linkedCreation ? (runningNow ? '创建中' : '确认创建') : (runningNow ? '运行中' : '运行一次')}</span>
                </button>
              </span>
            </TooltipTrigger>
            {!isReadyToRun(form) && !runningNow && (
              <TooltipContent side="top">
                请先补全：{listMissingFields(form).join('、')}
              </TooltipContent>
            )}
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
