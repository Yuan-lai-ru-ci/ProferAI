/**
 * 侧栏执行环境切换器（D1）：按「执行环境」列举，不再按 Core 目标/线路列举。
 *
 * - 列表、当前选择、连接状态、正在打开与错误来自共享状态 useExecutionEnvironments（主进程权威快照）。
 * - 本机环境是本地进程，状态只在当前时显示为已连接；远端未探测（states 缺失）显示“未连接”，不显示在线。
 * - 管理入口跳到设置「执行环境」（environments），不再跳「远程连接」（bots）。
 * - 切换失败不乐观改选中；失败原因来自动作或主进程状态，绝不把本应在远端执行的任务显示为本机。
 */
import * as React from 'react'
import { useAtomValue, useStore } from 'jotai'
import type { createStore } from 'jotai/vanilla'
import { House, Laptop, RotateCw, Server, Terminal } from 'lucide-react'
import type { EnvironmentListSnapshot, ProferEnvironment } from '@profer/shared'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { executionEnvironmentPendingAtom, LOCAL_ENVIRONMENT_PENDING, useExecutionEnvironments } from '@/atoms/execution-environment-atoms'
import { Popover, PopoverContent, PopoverTrigger } from '@profer/ui/primitives/popover'
import { cn } from '@/lib/utils'
import { ENVIRONMENT_KIND_LABELS } from '@/lib/execution-environment-form'
import { CoreSystemIcon } from './CoreSystemIcon'

/** 连接状态与展示文案：状态与「当前」分离，未探测不显示在线。 */
import { environmentDisplayStatus, needsRetry, resolveEnvironmentAction } from '@/lib/execution-environment-display'
export { environmentDisplayStatus, resolveEnvironmentAction }

const TONE_DOT: Record<'online' | 'pending' | 'idle' | 'error', string> = {
  online: 'bg-green-500',
  pending: 'bg-foreground/40',
  idle: 'bg-foreground/25',
  error: 'bg-destructive',
}

function EnvironmentIcon({ environment, className }: { environment: ProferEnvironment; className?: string }): React.ReactElement {
  if (environment.kind === 'local') return <CoreSystemIcon local className={className} />
  if (environment.kind === 'ssh') return <Terminal className={className} aria-hidden="true" />
  return <Server className={className} aria-hidden="true" />
}

/** 面板内键盘导航：上下/左右循环，Home/End 到首尾。 */
export function nextEnvironmentFocusIndex(key: string, index: number, count: number): number | undefined {
  if (count <= 0) return undefined
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === 'ArrowDown' || key === 'ArrowRight') return index < 0 ? 0 : (index + 1) % count
  if (key === 'ArrowUp' || key === 'ArrowLeft') return index <= 0 ? count - 1 : index - 1
  return undefined
}

/** 管理入口跳到设置「执行环境」，不再跳到远程连接（bots）。 */
export function openEnvironmentManagement(store: ReturnType<typeof createStore>): void {
  store.set(settingsTabAtom, 'environments')
  store.set(settingsOpenAtom, true)
}

export interface EnvironmentPanelProps {
  snapshot: EnvironmentListSnapshot
  busy: boolean
  error?: string
  onSelect: (environment: ProferEnvironment) => void
  onRetry: (environment: ProferEnvironment) => void
  onOpenLocal: () => void
  onManage?: () => void
}

export function EnvironmentPanel({ snapshot, busy, error, onSelect, onRetry, onOpenLocal, onManage }: EnvironmentPanelProps): React.ReactElement {
  const { environments, currentId, states, openingId } = snapshot
  const current = environments.find(environment => environment.id === currentId)
  const currentState = current ? states[current.id] : undefined
  const restoring = busy || openingId !== undefined
  const pendingText = restoring
    ? (openingId ? `正在打开「${environments.find(environment => environment.id === openingId)?.name ?? '执行环境'}」…` : '正在切换执行环境…')
    : undefined
  const currentStatus = current ? environmentDisplayStatus(current, currentState, { current: true, opening: restoring || current.id === openingId }) : undefined
  const currentError = error ?? (currentState?.status === 'error' ? currentState.error : undefined)
  const canRetryCurrent = Boolean(current && needsRetry(current, currentState))
  const canOpenLocal = !current || current.kind !== 'local'

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-environment-item]:not([aria-disabled="true"])'))
    const next = nextEnvironmentFocusIndex(event.key, buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length)
    if (next === undefined) return
    event.preventDefault()
    buttons[next]?.focus()
  }

  return (
    <div className="space-y-1.5">
      <div className="px-2 py-2" role="group" aria-label="当前执行环境">
        {current ? (
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <EnvironmentIcon environment={current} className="size-[18px]" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium" title={current.name}>{current.name}</div>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{ENVIRONMENT_KIND_LABELS[current.kind]}</span>
                <span aria-hidden="true">·</span>
                <span role="status">{currentStatus?.label}</span>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Laptop className="size-[18px]" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">未选择执行环境</div>
              <div role="status" className="text-xs text-muted-foreground">{pendingText ?? '选择环境后再开始任务，或回到本机'}</div>
            </div>
          </div>
        )}
        {current && pendingText && <p role="status" className="mt-1.5 text-xs text-muted-foreground">{pendingText}</p>}
      </div>

      {currentError && <p role="alert" className="mx-2 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive-text">{currentError}</p>}

      {(canRetryCurrent || canOpenLocal) && (
        <div className="flex gap-1.5 px-2 pb-1">
          {canRetryCurrent && current && (
            <button
              type="button"
              aria-label={`重试 ${current.name}`}
              aria-disabled={restoring}
              onClick={() => { if (!restoring) onRetry(current) }}
              className={cn('flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50', restoring ? 'opacity-50' : 'hover:opacity-90')}
            >
              <RotateCw className={cn('size-3.5', restoring && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />重试
            </button>
          )}
          {canOpenLocal && (
            <button
              type="button"
              aria-label="回到本机"
              onClick={onOpenLocal}
              className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-surface-border/70 px-2 text-xs font-medium text-foreground transition-colors hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <House className="size-3.5" aria-hidden="true" />回到本机
            </button>
          )}
        </div>
      )}

      <div role="group" aria-label="切换执行环境" aria-busy={restoring} onKeyDown={handleKeyDown} className="max-h-64 space-y-0.5 overflow-y-auto px-1">
        {environments.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">还没有执行环境。</p>
        )}
        {environments.map(environment => {
          const isCurrent = environment.id === currentId
          const state = states[environment.id]
          const opening = openingId === environment.id
          const status = environmentDisplayStatus(environment, state, { current: isCurrent, opening })
          const action = resolveEnvironmentAction(environment, state, { current: isCurrent, restoring: opening || busy })
          const label = action === 'retry' ? `重试连接 ${environment.name}` : environment.name
          const available = action !== 'noop'
          return (
            <button
              key={environment.id}
              type="button"
              data-environment-item={environment.id}
              aria-label={label}
              aria-pressed={isCurrent}
              aria-disabled={!available}
              onClick={() => { if (action === 'retry') onRetry(environment); else if (action === 'open') onSelect(environment) }}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50', isCurrent ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.035]', !available && 'opacity-60')}
            >
              <EnvironmentIcon environment={environment} className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-xs font-medium">{environment.name}</span>
              <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', TONE_DOT[status.tone])} />
              <span className="shrink-0 text-[11px] text-muted-foreground">{status.label}</span>
            </button>
          )
        })}
      </div>

      {currentState?.status === 'error' && currentState.error && current && (
        <p className="sr-only">{current.name}：{currentState.error}</p>
      )}

      <div className="border-t border-surface-border/60 pt-1">
        <button
          type="button"
          aria-label="管理执行环境"
          onClick={onManage}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.035] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <Server className="size-3.5" aria-hidden="true" />
          管理执行环境
        </button>
      </div>
    </div>
  )
}

export function CoreTargetSwitcher(): React.ReactElement {
  const { snapshot, error, open, retry, openLocal } = useExecutionEnvironments()
  const store = useStore()
  const [openState, setOpenState] = React.useState(false)
  const [localError, setLocalError] = React.useState<string>()
  const pending = useAtomValue(executionEnvironmentPendingAtom)

  const current = snapshot?.environments.find(environment => environment.id === snapshot.currentId)
  const currentState = current && snapshot ? snapshot.states[current.id] : undefined
  const restoring = pending !== null || Boolean(snapshot?.openingId)
  const status = current && snapshot
    ? environmentDisplayStatus(current, currentState, { current: true, opening: restoring })
    : { label: '未选择', tone: 'idle' as const }
  const triggerLabel = current ? `当前执行环境：${current.name}` : '执行环境'

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    setLocalError(undefined)
    try {
      await action()
      return true
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : '执行环境操作未完成，请重试。')
      return false
    }
  }

  const manage = (): void => {
    openEnvironmentManagement(store)
    setOpenState(false)
  }

  return (
    <Popover open={openState} onOpenChange={setOpenState}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={triggerLabel}
          title={current ? `执行环境：${current.name}` : '执行环境'}
          className="relative flex size-[36px] flex-none items-center justify-center rounded-[9px] text-foreground/[0.58] transition-colors hover:bg-foreground/[0.045] hover:text-foreground/[0.82] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 titlebar-no-drag"
        >
          {current
            ? <EnvironmentIcon environment={current} className="size-[18px]" />
            : <Laptop className="size-[18px]" aria-hidden="true" />}
          <span aria-hidden="true" data-environment-status={status.tone} className={cn('absolute right-[6px] top-[6px] size-[6px] rounded-full', TONE_DOT[status.tone])} />
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label="切换执行环境" side="right" align="end" className="w-72 max-w-[var(--radix-popover-content-available-width)] p-1.5" sideOffset={8}>
        {snapshot ? (
          <EnvironmentPanel
            snapshot={snapshot}
            busy={restoring}
            error={localError ?? error ?? undefined}
            onManage={manage}
            onOpenLocal={() => void run(openLocal)}
            onRetry={environment => void run(() => retry(environment.id))}
            onSelect={environment => {
              void run(() => open(environment.id)).then(ok => { if (ok) setOpenState(false) })
            }}
          />
        ) : (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground" role="status">
            {error ?? '正在读取执行环境…'}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
