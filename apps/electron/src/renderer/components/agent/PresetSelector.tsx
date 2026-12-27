/**
 * PresetSelector — Agent 预设选择器
 *
 * 集成在 AgentView 输入工具栏中，展示当前会话绑定的预设（岗位），
 * 点击展开全部预设（内置 standard/code/minimal + 未来自定义），切换即持久化。
 *
 * 心智模型：模型=大脑、Skill=手册、预设=岗位（对齐 DeepSeek Harness）。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { BriefcaseBusiness, Check, Loader2, Settings2, ListChecks } from 'lucide-react'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { WorkPolicyPanel, type TurnResourceControls } from './WorkPolicyPanel'
import { AgentComposerToolMenuItem, AgentComposerToolPopover, AgentComposerToolTrigger } from '@/components/ai-elements/composer/ComposerTool'
import { Switch } from '@profer/ui/primitives/switch'
import { coreScopedPresetCacheKey, agentPresetsLoadedAtom, workspacePresetsAtom } from '@/atoms/agent-preset-atoms'
import { workspaceCapabilitiesVersionAtom } from '@/atoms/agent-atoms'
import { applyAuthoritativeSessionPermission } from '@/lib/agent-session-permission'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { AgentEffort, AgentPreset, PresetReference, ProferPermissionMode } from '@profer/shared'
import { cn } from '@/lib/utils'
import { referenceForSelectablePreset, resolveSelectableSessionPreset, selectableAgentPresets, selectablePresetKey, selectablePresetMatchesReference } from './preset-selector-utils'
import { useSessionSettingMutation } from '@/lib/use-session-setting-mutation'
import { listComposerPresets, rebindComposerPreset } from '@/domains/composer/composer-api'

/** 预设特性 badge 的中文短标签 */
const EFFORT_LABEL: Record<AgentEffort, string> = { low: '低', medium: '中', high: '高', max: '最大' }
const PERMISSION_LABEL: Record<ProferPermissionMode, string> = { auto: '自动审批', bypassPermissions: '完全自动', plan: '计划' }

/** 「极简」开关（紧凑模式）持久化 key：记住用户上次的显示偏好，跨会话/重启生效 */
const COMPACT_MODE_STORAGE_KEY = 'profer-preset-selector-compact'

function readStoredCompactMode(): boolean {
  try {
    return localStorage.getItem(COMPACT_MODE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function persistCompactMode(on: boolean): void {
  try {
    localStorage.setItem(COMPACT_MODE_STORAGE_KEY, on ? '1' : '0')
  } catch { /* localStorage 不可用时静默降级为不持久化 */ }
}

interface PresetSelectorProps extends TurnResourceControls {
  sessionId: string
  /** 会话 meta 上持久化的预设 ID（旧数据兼容）。 */
  persistedPresetId?: string
  /** 会话 meta 上带作用域的预设引用（当前唯一真源）。 */
  persistedPresetReference?: PresetReference
  /** 当前会话 projection revision，用于并发修改保护。 */
  persistedRevision?: number
  /** 会话所属工作区 slug（预设为工作区级配置） */
  workspaceSlug?: string
  /** 可选受控打开状态，供发送前提示复用同一个预设菜单。 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 跳转到 Agent 技能页的工作区预设配置。 */
  onManagePresets?: () => void
}

export function PresetSelector({ sessionId, persistedPresetId, persistedPresetReference, persistedRevision, workspaceSlug, open, onOpenChange, onManagePresets, turnResources, onTurnResourcesChange }: PresetSelectorProps): React.ReactElement {
  const [presets, setPresets] = useAtom(workspacePresetsAtom(workspaceSlug))
  const loadedPresetCaches = useAtomValue(agentPresetsLoadedAtom)
  const coreTarget = useAtomValue(coreTargetsAtom)
  const store = useStore()
  const setLoadedPresetCaches = useSetAtom(agentPresetsLoadedAtom)
  const [internalOpen, setInternalOpen] = React.useState(false)
  const [switchingReference, setSwitchingReference] = React.useState<PresetReference | null>(null)
  const isOpen = open ?? internalOpen
  const [policyOpen, setPolicyOpen] = React.useState(false)
  const { mutate } = useSessionSettingMutation()
  // 记住上次选择的「极简」紧凑显示偏好（localStorage 惰性初始化）
  const [compactMode, setCompactMode] = React.useState<boolean>(readStoredCompactMode)
  const toggleCompactMode = React.useCallback((on: boolean) => {
    setCompactMode(on)
    persistCompactMode(on)
  }, [])
  // 与 Skills 相同的刷新信号：技能页增删改/导入预设后，这里立即重拉最新列表
  const capabilitiesVersion = useAtomValue(workspaceCapabilitiesVersionAtom)

  const context = React.useMemo(() => ({ sessionId, workspaceSlug, targetId: coreTarget.currentId, generation: coreTarget.generation }),
    [sessionId, workspaceSlug, coreTarget.currentId, coreTarget.generation])
  const contextRef = React.useRef<typeof context | null>(context)
  contextRef.current = context
  const isCurrentContext = React.useCallback(() => {
    const target = store.get(coreTargetsAtom)
    return contextRef.current === context && target.currentId === context.targetId && target.generation === context.generation
  }, [context, store])
  React.useEffect(() => {
    contextRef.current = context
    return () => { if (contextRef.current === context) contextRef.current = null }
  }, [context])
  const [loadError, setLoadError] = React.useState(false)
  const loadSequenceRef = React.useRef(0)
  const loadPresets = React.useCallback(async () => {
    const sequence = ++loadSequenceRef.current
    const cacheKey = coreScopedPresetCacheKey(workspaceSlug, coreTarget)
    setLoadError(false)
    setLoadedPresetCaches(previous => { const next = new Set(previous); next.delete(cacheKey); return next })
    try {
      const list = await listComposerPresets(workspaceSlug)
      if (!isCurrentContext() || sequence !== loadSequenceRef.current) return
      setPresets(list)
      setLoadedPresetCaches(previous => new Set(previous).add(cacheKey))
    } catch (error) {
      if (!isCurrentContext() || sequence !== loadSequenceRef.current) return
      setLoadError(true)
      setLoadedPresetCaches(previous => { const next = new Set(previous); next.delete(cacheKey); return next })
      console.error('[PresetSelector] 加载工作区预设失败:', error)
    }
  }, [workspaceSlug, coreTarget.currentId, coreTarget.generation, isCurrentContext, setPresets, setLoadedPresetCaches])
  React.useEffect(() => { void loadPresets() }, [capabilitiesVersion, loadPresets])

  // 用原始目录识别裸 ID 歧义，再由统一解析排除停用/invalid-base。
  const availablePresets = React.useMemo(() => selectableAgentPresets(presets), [presets])
  const presetsLoaded = loadedPresetCaches.has(coreScopedPresetCacheKey(workspaceSlug, coreTarget))
  const current = presetsLoaded && !loadError
    ? resolveSelectableSessionPreset(presets, persistedPresetId, persistedPresetReference, workspaceSlug)
    : undefined

  const closeMenu = React.useCallback(() => {
    setInternalOpen(false)
    onOpenChange?.(false)
  }, [onOpenChange])

  const selectPreset = React.useCallback(async (preset: AgentPreset) => {
    if (switchingReference || !presetsLoaded || loadError || !isCurrentContext()) return
    const reference = referenceForSelectablePreset(preset, workspaceSlug)
    if (preset === current) {
      closeMenu()
      return
    }
    setSwitchingReference(reference)
    try {
      await mutate({
        execute: () => rebindComposerPreset(sessionId, reference, persistedRevision),
        applyAuthoritative: (updated) => {
          if (!isCurrentContext() || updated.id !== sessionId) return
          if (!applyAuthoritativeSessionPermission(store, updated)) return
          closeMenu()
          requestAnimationFrame(() => { if (isCurrentContext()) document.querySelector<HTMLElement>('.ProseMirror')?.focus() })
          toast.success(`已切换到「${preset.name}」`, { description: '将在下一轮消息中生效' })
        },
        rollback: () => {},
        onError: (error) => {
          if (!isCurrentContext()) return
          console.error('[PresetSelector] 切换预设失败:', error)
          toast.error('切换预设失败', { description: error instanceof Error ? error.message : '请刷新预设列表后重试' })
        },
      })
    } finally {
      if (isCurrentContext()) setSwitchingReference(null)
    }
  }, [closeMenu, current, isCurrentContext, loadError, mutate, persistedRevision, presetsLoaded, sessionId, store, switchingReference, workspaceSlug])
  React.useEffect(() => { setSwitchingReference(null) }, [context])
  const statusLabel = loadError ? '加载失败' : !presetsLoaded ? '加载中' : current?.name ?? '未知'

  return <>
    <AgentComposerToolPopover
      open={isOpen}
      onOpenChange={(nextOpen: boolean) => {
          setInternalOpen(nextOpen)
          onOpenChange?.(nextOpen)
          // 打开时刷新，保证技能页导入/编辑后的最新预设可见
          if (nextOpen) void loadPresets()
      }}
      tooltip={`预设 · ${statusLabel}`}
      align="start"
      className="w-72 max-w-[calc(100vw-1rem)]"
      trigger={
          <AgentComposerToolTrigger
            label={`预设：${statusLabel}`}
            state={loadError ? 'warning' : 'default'}
          >
            <BriefcaseBusiness className="size-5" />
          </AgentComposerToolTrigger>
        }
      >
        <div className="flex max-h-[min(80vh,calc(var(--radix-popover-content-available-height)-1rem))] flex-col gap-0.5 whitespace-nowrap">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-xs font-medium text-foreground/60">Agent 预设（岗位）</span>
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground/55 select-none">
                <span>极简</span>
                <Switch checked={compactMode} onCheckedChange={toggleCompactMode} className="scale-90" />
              </label>
            </div>
            {loadError && <div role="alert" className="px-2 py-3 text-center text-xs text-destructive-text">预设加载失败，请重新打开菜单重试</div>}
            {!loadError && !presetsLoaded && <div className="px-2 py-3 text-center text-xs text-foreground/55">正在加载预设</div>}
            {!loadError && presetsLoaded && availablePresets.length === 0 && (
              <div className="px-2 py-3 text-center text-xs text-foreground/55">当前工作区暂无可用预设</div>
            )}
            <ScrollRegion className="min-h-0 max-h-[min(24rem,50vh)] space-y-0.5 overflow-y-auto whitespace-normal">
              {availablePresets.map((preset) => (
                <AgentComposerToolMenuItem
                  key={selectablePresetKey(preset, workspaceSlug)}
                  onClick={() => void selectPreset(preset)}
                  disabled={!presetsLoaded || loadError || switchingReference !== null}
                  selected={preset === current}
                  className="flex-col items-start gap-0.5 px-2 py-1.5"
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium">
                    <span className={cn('flex w-4 shrink-0 justify-center text-center', preset === current ? 'text-primary' : 'text-transparent')}>
                      {switchingReference && selectablePresetMatchesReference(preset, switchingReference, workspaceSlug)
                        ? <Loader2 className="size-3 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />
                        : <Check className="size-3.5" aria-hidden="true" />}
                    </span>
                    <span className="truncate" title={preset.name}>{preset.name}</span>
                    {preset.isBuiltin && <span className="rounded bg-muted px-1 py-px text-[10px] font-normal text-foreground/50">内置</span>}
                    {preset.effort && <span className="rounded bg-muted px-1 py-px text-[10px] font-normal text-foreground/50">强度·{EFFORT_LABEL[preset.effort] ?? preset.effort}</span>}
                    {preset.permissionMode && <span className="rounded bg-muted px-1 py-px text-[10px] font-normal text-foreground/50">权限·{PERMISSION_LABEL[preset.permissionMode] ?? preset.permissionMode}</span>}
                  </span>
                  {!compactMode && (
                    <span className="w-full truncate pl-[22px] text-[11px] leading-4 text-muted-foreground" title={preset.description}>{preset.description}</span>
                  )}
                </AgentComposerToolMenuItem>
              ))}
            </ScrollRegion>
            <div className="my-1 border-t border-border/60" />
            <AgentComposerToolMenuItem onClick={() => { closeMenu(); setPolicyOpen(true) }} disabled={switchingReference !== null}>
              <ListChecks className="size-3.5" />
              查看工作策略
            </AgentComposerToolMenuItem>
            <AgentComposerToolMenuItem
              onClick={() => { onManagePresets?.(); setInternalOpen(false); onOpenChange?.(false) }}
              className="text-foreground/70"
            >
              <Settings2 className="size-3.5" />
              管理工作区预设
            </AgentComposerToolMenuItem>
        </div>
    </AgentComposerToolPopover>
    {policyOpen && <WorkPolicyPanel
      key={JSON.stringify([sessionId, coreTarget.currentId, coreTarget.generation, persistedRevision, capabilitiesVersion])}
      sessionId={sessionId}
      onClose={() => setPolicyOpen(false)}
      onManage={onManagePresets}
      turnResources={turnResources}
      onTurnResourcesChange={onTurnResourcesChange}
    />}
  </>
}
