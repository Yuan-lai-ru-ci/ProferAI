/**
 * ProjectGraphPanel — 无界画板任务图可视化（思维导图风格）
 *
 * 支持缩放（滚轮）、平移（拖拽）、节点选中交互。
 * 作为 TaskProgressLink 的 Dialog 内容使用。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  GitBranch,
  Loader2,
  CheckCircle2,
  Circle,
  XCircle,
  AlertCircle,
  Clock,
  FileText,
  ExternalLink,
  RefreshCw,
  CircleSlash,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { currentAgentSessionIdAtom, graphQuestionAtom, agentSessionsAtom, agentSessionStreamingStateAtomFamily } from '@/atoms/agent-atoms'
import { currentGraphAtom, persistedGraphAtomFamily } from '@/atoms/graph-atoms'
import { type PiHarnessSnapshotView } from '@profer/shared'
import { type TaskGraph, type TaskNode, type TaskStatus } from '@profer/project-core'
import {
  computeTaskGraphLayout,
  TASK_GRAPH_CANVAS_PADDING,
  TASK_GRAPH_NODE_HEIGHT,
  TASK_GRAPH_NODE_WIDTH,
} from '@/lib/task-graph-layout'
import { GraphQuestionInput } from './GraphQuestionInput'
import { useOpenSession } from '@/hooks/useOpenSession'
import { presentPiHarnessTask, type PiHarnessTaskPresentation } from '@/lib/pi-harness-view-model'

// 呼吸动画样式（注入一次）—— 4s 周期，柔和渐变；颜色跟随 info 语义 token。
const breatheStyle = `
@keyframes breathe {
  0%, 100% { box-shadow: 0 0 4px hsl(var(--info) / 0.05), 0 0 8px hsl(var(--info) / 0.03); }
  50% { box-shadow: 0 0 10px hsl(var(--info) / 0.14), 0 0 20px hsl(var(--info) / 0.05); }
}
.animate-breathe { animation: breathe 4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { .animate-breathe { animation: none; } }
`
let styleInjected = false
function injectBreatheStyle() {
  if (styleInjected || typeof document === 'undefined') return
  const el = document.createElement('style')
  el.textContent = breatheStyle
  document.head.appendChild(el)
  styleInjected = true
}

// ===== 常量 =====

const NODE_W = TASK_GRAPH_NODE_WIDTH
const NODE_H = TASK_GRAPH_NODE_HEIGHT
const CANVAS_PAD = TASK_GRAPH_CANVAS_PADDING

const MIN_SCALE = 0.25
const MAX_SCALE = 2.5

// 连线端点圆点半径
const DOT_R = 5

const statusConfig: Record<TaskStatus, { icon: React.ReactElement; color: string; border: string; lineColor: string }> = {
  pending:     { icon: <Circle className="size-4" />,                color: 'text-muted-foreground', border: 'border-border',            lineColor: 'hsl(var(--muted-foreground) / 0.4)' },
  in_progress: { icon: <Loader2 className="size-4 animate-spin" />, color: 'text-info',              border: 'border-info/40',           lineColor: 'hsl(var(--info))' },
  completed:   { icon: <CheckCircle2 className="size-4" />,          color: 'text-success',          border: 'border-success/40',        lineColor: 'hsl(var(--success))' },
  failed:      { icon: <XCircle className="size-4" />,               color: 'text-destructive',      border: 'border-destructive/40',    lineColor: 'hsl(var(--destructive))' },
  cancelled:   { icon: <AlertCircle className="size-4" />,           color: 'text-warning',          border: 'border-warning/40',        lineColor: 'hsl(var(--warning))' },
}

// ===== 数据 hook =====

function useGraphData(refreshVersion: number): { graph: TaskGraph | null; loading: boolean } {
  const atomGraph = useAtomValue(currentGraphAtom)
  const sessionId = useAtomValue(currentAgentSessionIdAtom)
  const setPersistedGraph = useSetAtom(persistedGraphAtomFamily(sessionId ?? ''))
  const [ipcGraph, setIpcGraph] = React.useState<TaskGraph | null>(null)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    if (!sessionId) { setIpcGraph(null); setLoading(false); return }
    let cancelled = false
    // 切换会话立即清空上一会话的残留图，避免 atomGraph 为空时 fallback 到旧 ipcGraph
    setIpcGraph(null)
    setLoading(true)
    const api = window.electronAPI as { getGraph?: (id: string) => Promise<TaskGraph> }
    if (!api.getGraph) { setLoading(false); return }
    api.getGraph(sessionId).then(g => {
      if (cancelled) return
      setIpcGraph(g)
      // 同步写回 persistedGraphAtomFamily，让 currentGraphAtom 的 baseline
      // 也有历史数据。流式期间 baseline 不再为空图，实时 TaskItem overlay 才能正常工作。
      if (g && Object.keys(g.nodes).length > 0) setPersistedGraph(g)
      setLoading(false)
    }).catch(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [sessionId, refreshVersion, setPersistedGraph])

  // 仅在 IPC 已返回且 atom 也为空时才用 ipcGraph，避免 atom 和 ipc 的竞态
  const graph = atomGraph ?? ipcGraph
  return { graph, loading: loading && !graph }
}

/** Harness snapshot is optional; missing IPC or ledger safely preserves the existing graph UI. */
function usePiHarnessData(sessionId: string | undefined, refreshVersion: number): PiHarnessSnapshotView | null {
  const streamState = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId ?? ''))
  const [snapshot, setSnapshot] = React.useState<PiHarnessSnapshotView | null>(null)
  const previousRunning = React.useRef(streamState?.running ?? false)
  const [settledVersion, setSettledVersion] = React.useState(0)

  React.useEffect(() => {
    const wasRunning = previousRunning.current
    const running = streamState?.running ?? false
    previousRunning.current = running
    if (wasRunning && !running) setSettledVersion((version) => version + 1)
  }, [streamState?.running])

  React.useEffect(() => {
    if (!sessionId) { setSnapshot(null); return }
    let cancelled = false
    const api = window.electronAPI as { getPiHarnessSnapshot?: (id: string) => Promise<PiHarnessSnapshotView> }
    if (!api.getPiHarnessSnapshot) { setSnapshot(null); return }
    api.getPiHarnessSnapshot(sessionId)
      .then((next) => { if (!cancelled) setSnapshot(next) })
      .catch(() => { if (!cancelled) setSnapshot(null) })
    return () => { cancelled = true }
  }, [sessionId, refreshVersion, settledVersion])

  return snapshot
}

// ===== 布局数据 =====

interface NodePosition { id: string; x: number; y: number }

const EMPTY_POSITIONS: NodePosition[] = []

// 分叉边配色：琥珀色，与依赖边的状态色区分
const FORK_LINE_COLOR = 'hsl(var(--warning))'
// ===== 节点卡片（不透明、实色背景） =====

function NodeCard({ node, harness, x, y, selected, onClick }: { node: TaskNode; harness: PiHarnessTaskPresentation; x: number; y: number; selected: boolean; onClick: () => void }) {
  const cfg = statusConfig[node.status]
  const showDesc = node.description && node.description.length > 0
  const isCancelled = node.status === 'cancelled'
  // 枯死支线：回溯抽取标注了放弃原因的节点，比普通取消更淡、虚线描边、骷髅标记
  const isAbandoned = !!node.abandonReason
  return (
    <foreignObject x={x} y={y} width={NODE_W} height={NODE_H} className="overflow-visible">
      <button
        type="button"
        onClick={onClick}
        title={isAbandoned ? `已放弃：${node.abandonReason}` : undefined}
        className={cn(
          'flex items-start gap-2.5 w-full h-full px-3.5 py-3 rounded-xl border-2 text-left',
          'transition-all duration-200 shadow-sm',
          'bg-card', // 统一实色卡片背景
          cfg.border,
          selected
            ? 'border-foreground/50 shadow-lg scale-[1.04] ring-2 ring-foreground/10'
            : 'hover:border-foreground/30 hover:shadow-md',
          node.status === 'in_progress' && !selected && 'animate-breathe',
          isCancelled && 'opacity-50',
          isAbandoned && !selected && 'opacity-40 border-dashed !border-warning/50',
        )}
      >
        <span className={cn('flex-shrink-0 mt-0.5', isAbandoned ? 'text-warning/70' : cfg.color)}>
          {isAbandoned ? <CircleSlash className="size-4" /> : cfg.icon}
        </span>
        <div className="flex-1 min-w-0">
          <div className={cn(
            'text-sm font-semibold leading-tight',
            (isCancelled || isAbandoned) && 'line-through',
            node.status === 'completed' && 'line-through',
          )}>
            {node.subject}
          </div>
          {isAbandoned ? (
            <div className="mt-1 text-[11px] text-warning/80 leading-tight line-clamp-2">
              放弃：{node.abandonReason}
            </div>
          ) : showDesc && (
            <div className="mt-1 text-[11px] text-muted-foreground/70 leading-tight line-clamp-2">
              {node.description}
            </div>
          )}
          {!isAbandoned && node.artifact.length > 0 && (
            <div className="flex items-center gap-1 mt-1.5 text-[11px] text-muted-foreground/60">
              <FileText className="size-3" />
              {node.artifact.length} 个文件
            </div>
          )}
          {harness.badge && (
            <span className={cn(
              'inline-flex mt-1.5 px-1.5 py-0.5 rounded text-[9px] font-medium',
              harness.badge.tone === 'emerald' && 'bg-success/10 text-success',
              harness.badge.tone === 'amber' && 'bg-warning/10 text-warning',
              harness.badge.tone === 'red' && 'bg-destructive/10 text-destructive',
              harness.badge.tone === 'blue' && 'bg-info/10 text-info',
              harness.badge.tone === 'muted' && 'bg-muted text-muted-foreground',
            )}>{harness.badge.label}</span>
          )}
        </div>
      </button>
    </foreignObject>
  )
}

// ===== 详情侧边面板 =====

function DetailPanel({ node, harness, onClose, onContinueCandidate }: {
  node: TaskNode
  harness: PiHarnessTaskPresentation
  onClose: () => void
  onContinueCandidate: (taskId: string) => Promise<void>
}) {
  const cfg = statusConfig[node.status]
  const [continuing, setContinuing] = React.useState(false)
  const [continuationError, setContinuationError] = React.useState<string | null>(null)
  const openSession = useOpenSession()
  const agentSessions = useAtomValue(agentSessionsAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)

  // 解析可导航的执行会话 ID（按优先级）：
  // 1. sdkSessionId — graph-state 中直接存了可导航的子会话 ID
  // 2. delegationId — 通过 sourceDelegationId 反向查找子会话
  // 3. currentSessionId — 兜底：任务在当前会话中直接执行（非委派）
  const targetSessionId = React.useMemo(() => {
    if (node.sdkSessionId) return node.sdkSessionId
    if (node.delegationId) {
      // 向后兼容：旧的 delegationId 可能直接是可导航的 session ID
      if (agentSessions.some(s => s.id === node.delegationId)) return node.delegationId
      // 再尝试通过 sourceDelegationId 解析（delegation UUID → child session ID）
      const childSession = agentSessions.find(s => s.sourceDelegationId === node.delegationId)
      if (childSession) return childSession.id
    }
    // 兜底：任务在当前会话中创建/执行，跳转到当前会话
    return currentSessionId
  }, [node.sdkSessionId, node.delegationId, agentSessions, currentSessionId])

  const handleJumpToSession = () => {
    if (!targetSessionId) return
    openSession('agent', targetSessionId, node.subject)
  }

  const handleContinueCandidate = async () => {
    if (!harness.canManuallyContinue || continuing) return
    setContinuing(true)
    setContinuationError(null)
    try {
      await onContinueCandidate(node.id)
      toast.success('已开始继续该任务')
    } catch (error) {
      setContinuationError(error instanceof Error ? error.message : '启动候选任务失败')
    } finally {
      setContinuing(false)
    }
  }

  return (
    <div className={cn(
      'flex-shrink-0 w-[280px] mr-3 my-3 rounded-xl',
      'bg-card/95 backdrop-blur border border-border/40 shadow-xl',
      'flex flex-col overflow-y-auto',
      'animate-in slide-in-from-right-3 duration-200',
    )}>
      {/* 头部 */}
      <div className="flex items-start gap-3 px-4 py-4 border-b border-border/20">
        <span className={cn('mt-0.5', cfg.color)}>{cfg.icon}</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold leading-tight">{node.subject}</div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            {node.status === 'pending' && '待处理'}
            {node.status === 'in_progress' && '进行中'}
            {node.status === 'completed' && '已完成'}
            {node.status === 'failed' && '失败'}
            {node.status === 'cancelled' && '已取消'}
            {node.forkFrom && <span className="ml-2">· 分叉自 {node.forkFrom}</span>}
          </div>
          {targetSessionId && (
            <button
              type="button"
              onClick={handleJumpToSession}
              className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-medium text-info hover:text-info/80 transition-colors"
            >
              <ExternalLink className="size-3" />
              跳转到执行会话
            </button>
          )}
        </div>
      </div>

      {/* 内容 */}
      <div className="flex-1 px-4 py-3 space-y-4">
        {/* 放弃原因（回溯抽取标注的枯死支线） */}
        {node.abandonReason && (
          <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2.5">
            <div className="flex items-center gap-1.5 mb-1">
              <CircleSlash className="size-3.5 text-warning/80" />
              <span className="text-[10px] font-medium text-warning/90 uppercase tracking-wider">放弃原因</span>
              {typeof node.abandonConfidence === 'number' && (
                <span className="ml-auto text-[10px] font-mono text-warning/60">
                  置信 {Math.round(node.abandonConfidence * 100)}%
                </span>
              )}
            </div>
            <p className="text-xs text-warning/90 leading-relaxed">{node.abandonReason}</p>
            {node.abandonEvidence && node.abandonEvidence.length > 0 && (
              <div className="mt-1.5 text-[10px] text-muted-foreground/60">
                证据轮次：{node.abandonEvidence.map((t) => `Turn ${t}`).join('、')}
              </div>
            )}
          </div>
        )}

        {/* Pi Harness：只读执行/验证摘要，不暴露账本或控制操作 */}
        {(harness.executionLabel || harness.assuranceLabel || harness.pauseReason || harness.lastFactSummary || harness.shadowCandidateLabel) && (
          <div className="rounded-lg border border-border/40 bg-muted/20 px-3 py-2.5 space-y-1.5">
            <div className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wider">执行与验证</div>
            {harness.executionLabel && <p className="text-xs text-muted-foreground">当前执行：{harness.executionLabel}</p>}
            {harness.assuranceLabel && <p className="text-xs text-muted-foreground">验证：{harness.assuranceLabel}</p>}
            {harness.pauseReason && <p className="text-xs text-muted-foreground">暂停原因：{harness.pauseReason}</p>}
            {harness.lastFactSummary && <p className="text-xs text-muted-foreground">最近证据：{harness.lastFactSummary}</p>}
            {harness.shadowCandidateLabel && <p className="text-xs text-muted-foreground">{harness.shadowCandidateLabel}</p>}
            {harness.canManuallyContinue && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={handleContinueCandidate}
                  disabled={continuing}
                  className="inline-flex items-center gap-1.5 rounded-md bg-info px-2.5 py-1.5 text-xs font-medium text-info-foreground transition-colors hover:bg-info/90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {continuing && <Loader2 className="size-3 animate-spin" />}
                  {continuing ? '正在启动…' : '继续此任务'}
                </button>
                <p className="mt-1.5 text-[10px] text-muted-foreground/70">仅由你的点击启动新的 Pi Turn；不会自动继续。</p>
              </div>
            )}
            {continuationError && <p className="text-xs text-destructive">{continuationError}</p>}
          </div>
        )}

        {/* 描述 */}
        {node.description && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wider mb-1">描述</div>
            <p className="text-xs text-muted-foreground leading-relaxed">{node.description}</p>
          </div>
        )}

        {/* 依赖关系 */}
        {(node.dependsOn.length > 0 || node.dependedBy.length > 0) && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wider mb-1.5">依赖关系</div>
            <div className="space-y-1 text-xs">
              {node.dependsOn.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-muted-foreground/50">依赖：</span>
                  <span className="text-muted-foreground">{node.dependsOn.length} 个前置任务</span>
                </div>
              )}
              {node.dependedBy.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-muted-foreground/50">被依赖：</span>
                  <span className="text-muted-foreground">{node.dependedBy.length} 个后续任务</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 执行用量 */}
        {node.usage && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wider mb-1.5">执行用量</div>
            <div className="grid grid-cols-3 gap-2">
              {node.usage.totalTokens != null && (
                <div className="text-center py-2 rounded-md bg-muted/30 border border-border/20">
                  <div className="text-xs font-mono font-medium">{node.usage.totalTokens.toLocaleString()}</div>
                  <div className="text-[9px] text-muted-foreground/50">tokens</div>
                </div>
              )}
              {node.usage.toolUses != null && (
                <div className="text-center py-2 rounded-md bg-muted/30 border border-border/20">
                  <div className="text-xs font-mono font-medium">{node.usage.toolUses}</div>
                  <div className="text-[9px] text-muted-foreground/50">工具调用</div>
                </div>
              )}
              {node.usage.durationMs != null && (
                <div className="text-center py-2 rounded-md bg-muted/30 border border-border/20">
                  <div className="text-xs font-mono font-medium">{(node.usage.durationMs / 1000).toFixed(1)}s</div>
                  <div className="text-[9px] text-muted-foreground/50">耗时</div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 产出文件 */}
        {node.artifact.length > 0 && (
          <div>
            <div className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wider mb-1.5">产出文件</div>
            <div className="space-y-0.5">
              {node.artifact.map((f, i) => (
                <div key={i} className="text-[11px] font-mono text-muted-foreground/70 truncate bg-muted/30 px-2 py-1 rounded">{f}</div>
              ))}
            </div>
          </div>
        )}

        {/* 时间 */}
        <div className="text-[10px] text-muted-foreground/40 pt-2 border-t border-border/10 flex items-center gap-1">
          <Clock className="size-2.5" />
          创建于 {new Date(node.createdAt).toLocaleString()}
        </div>
      </div>
    </div>
  )
}

// ===== 空状态 =====

function EmptyState() {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground/30">
      <GitBranch className="size-14" />
      <p className="text-sm text-center">Agent 创建多步骤任务后，<br />任务关系图会在这里展示</p>
    </div>
  )
}

// ===== 刷新入口 =====

/**
 * 手动刷新按钮：从会话 JSONL 重新读取并重放持久化任务图（纯读取，不调 LLM）。
 * Agent 在对话中标了枯枝（@abandon）、删了节点或改了状态后，点此即可让面板同步到最新任务图。
 */
function GraphRefreshButton({ sessionId }: { sessionId: string }): React.ReactElement {
  const setPersistedGraph = useSetAtom(persistedGraphAtomFamily(sessionId))
  const [refreshing, setRefreshing] = React.useState(false)

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      const api = window.electronAPI as { getGraph?: (id: string) => Promise<TaskGraph> }
      if (!api.getGraph) { toast.error('当前版本不支持刷新'); return }
      const fresh = await api.getGraph(sessionId)
      setPersistedGraph(fresh)
    } catch {
      toast.error('刷新失败，请稍后重试')
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <button
      type="button"
      onClick={handleRefresh}
      disabled={refreshing}
      title="从会话记录重新读取任务图"
      className={cn(
        'flex-shrink-0 inline-flex items-center justify-center size-7 rounded-full',
        'text-muted-foreground hover:text-foreground hover:bg-muted transition-colors',
        refreshing && 'opacity-60 cursor-wait',
      )}
    >
      <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
    </button>
  )
}

// ===== 主面板 =====

export function ProjectGraphPanel({ refreshVersion = 0 }: { refreshVersion?: number }): React.ReactElement {
  React.useEffect(() => { injectBreatheStyle() }, [])
  const { graph, loading } = useGraphData(refreshVersion)
  const sessionId = useAtomValue(currentAgentSessionIdAtom)
  const [candidateRefreshVersion, setCandidateRefreshVersion] = React.useState(0)
  const piHarness = usePiHarnessData(sessionId ?? undefined, refreshVersion + candidateRefreshVersion)
  const setGraphQuestion = useSetAtom(graphQuestionAtom)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const [scale, setScale] = React.useState(1)
  const [tx, setTx] = React.useState(0)
  const [ty, setTy] = React.useState(0)
  const [dragging, setDragging] = React.useState(false)
  const dragRef = React.useRef<{ sx: number; sy: number; tx0: number; ty0: number } | null>(null)
  const [selectedNode, setSelectedNode] = React.useState<TaskNode | null>(null)

  const continueCandidate = React.useCallback(async (taskId: string) => {
    if (!sessionId) throw new Error('未选择 Agent 会话')
    const api = window.electronAPI as {
      continuePiHarnessCandidate?: (input: { sessionId: string; taskId: string }) => Promise<void>
    }
    if (!api.continuePiHarnessCandidate) throw new Error('当前版本不支持继续 Harness 候选任务')
    await api.continuePiHarnessCandidate({ sessionId, taskId })
    setCandidateRefreshVersion((version) => version + 1)
  }, [sessionId])

  // 用 ref 存 scale/tx/ty 的快照，避免 wheel handler 的依赖问题
  const scaleRef = React.useRef(scale)
  const txRef = React.useRef(tx)
  const tyRef = React.useRef(ty)
  scaleRef.current = scale
  txRef.current = tx
  tyRef.current = ty

  // 当 selectedNode 被清除时同步清除 graphQuestion
  React.useEffect(() => {
    if (!selectedNode) {
      setGraphQuestion(null)
    }
  }, [selectedNode, setGraphQuestion])

  const layout = React.useMemo(() => (graph ? computeTaskGraphLayout(graph) : null), [graph])
  const positions = layout?.positions ?? EMPTY_POSITIONS
  const edges = React.useMemo(() => {
    if (!layout || !graph) return []
    return layout.edges.map((edge) => ({
      ...edge,
      lineColor: edge.isFork
        ? FORK_LINE_COLOR
        : statusConfig[graph.nodes[edge.from]?.status ?? 'pending'].lineColor,
    }))
  }, [graph, layout])

  const svgW = layout ? layout.width + CANVAS_PAD : 800
  const svgH = layout ? layout.height + CANVAS_PAD : 600

  // 缩放（滚轮）— window 级绑定 + 区域过滤，稳定可靠
  React.useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      // 仅当鼠标在画布区域内才缩放
      if (e.clientX < rect.left || e.clientX > rect.right ||
          e.clientY < rect.top || e.clientY > rect.bottom) return
      e.preventDefault()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const prev = scaleRef.current
      // 触控板是一串小增量事件，加法步进 ±0.1 会瞬间顶到 MIN/MAX；改为乘法连续缩放。
      // 鼠标滚轮一格（约 ±100px）在 scale 1 附近 ≈ 原来的一步 ±0.1。
      const delta = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 33 : e.deltaY
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, prev * Math.exp(-delta * 0.001)))
      const ratio = next / prev
      setScale(next)
      setTx(txRef.current = mx + ratio * (txRef.current - mx))
      setTy(tyRef.current = my + ratio * (tyRef.current - my))
    }
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => window.removeEventListener('wheel', onWheel, { capture: true })
  }, [])

  // 初始镜头：自动适配全图 + 居中（若图能一屏放下则全貌可见，避免"长链一字排开看不到头"）
  const initialCameraSet = React.useRef(false)
  React.useEffect(() => {
    if (initialCameraSet.current || !layout || positions.length === 0 || !containerRef.current) return
    const rect = containerRef.current.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return

    // 布局中心点（相对画板）
    const layoutCx = layout.width / 2
    const layoutCy = layout.height / 2

    // fit 比例：让整张图适配容器（水平取最小，避免被框边裁掉），并限制最小可读缩放
    const fitScale = Math.max(
      MIN_SCALE,
      Math.min(rect.width / layout.width, rect.height / layout.height),
    )
    // 拖拽/平移到布局中心
    const cx = rect.width / 2 - layoutCx * fitScale
    const cy = rect.height / 2 - layoutCy * fitScale
    setScale(fitScale)
    setTx(cx)
    setTy(cy)
    initialCameraSet.current = true
  }, [layout, positions])

  // 平移（拖拽）— 点击空白区域同时关闭选中
  const handleMouseDown = React.useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button')) return
    // 点击空白画布 → 取消选中
    setSelectedNode(null)
    setDragging(true)
    dragRef.current = { sx: e.clientX, sy: e.clientY, tx0: tx, ty0: ty }
  }, [tx, ty])

  React.useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return
      setTx(dragRef.current.tx0 + (e.clientX - dragRef.current.sx))
      setTy(dragRef.current.ty0 + (e.clientY - dragRef.current.sy))
    }
    const onUp = () => setDragging(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [dragging])

  if (loading) {
    return <div className="flex items-center justify-center h-full"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
  }
  if (!graph || !layout || layout.positions.length === 0) return <EmptyState />

  const nodes = Object.values(graph.nodes)
  const completed = nodes.filter(n => n.status === 'completed').length
  const progress = Math.round((completed / nodes.length) * 100)

  return (
    <div className="flex flex-col h-full">
      {/* 主体区域：画布 + 可选侧面板（flex row，面板打开时画布内缩） */}
      <div className="flex-1 flex min-h-0">
        {/* 左侧：进度条 + 画布 + 追问条（面板打开时一起内缩） */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* 进度条 */}
          <div className="flex-shrink-0 pl-5 pr-[80px] py-3 border-b border-border/30 flex items-center gap-4">
            <span className="text-xs text-muted-foreground flex-shrink-0">任务进度 {completed}/{nodes.length} · {progress}%</span>
            <div className="flex-1 h-1.5 bg-muted rounded-full overflow-hidden">
              <div className="h-full bg-success rounded-full transition-all duration-700 ease-out" style={{ width: `${progress}%` }} />
            </div>
            {sessionId && <GraphRefreshButton sessionId={sessionId} />}
          </div>

          {/* 无界画布 */}
          <div
            ref={containerRef}
            // 画布自己用滚轮缩放，不参与全局平滑滚动
            data-smooth-wheel="off"
            className="flex-1 overflow-hidden relative"
            style={{
              cursor: dragging ? 'grabbing' : 'grab',
              backgroundImage:
                'radial-gradient(circle, hsl(var(--muted-foreground)/0.08) 0.5px, transparent 0.5px),' +
                'radial-gradient(circle, hsl(var(--muted-foreground)/0.12) 1px, transparent 1px)',
              backgroundSize: '5px 5px, 25px 25px',
              backgroundPosition: '0 0, 0 0',
            }}
            onMouseDown={handleMouseDown}
          >
            <div
              className="absolute inset-0"
              style={{
                transform: `scale(${scale}) translate(${tx * (1 / scale)}px, ${ty * (1 / scale)}px)`,
                transformOrigin: '0 0',
              }}
            >
              {/* 单层 SVG：连线 → 节点卡 → 连接点（由底到顶） */}
              <svg width={svgW} height={svgH} className="absolute inset-0" style={{ overflow: 'visible' }}>
                {layout.unlinkedLane && (
                  <text
                    x={layout.unlinkedLane.x}
                    y={layout.unlinkedLane.y + 14}
                    className="fill-muted-foreground/55 text-[12px] font-medium"
                  >
                    未关联任务 · {layout.unlinkedLane.count}
                  </text>
                )}
                {/* 第1层：连线 */}
                {edges.map(e => (
                  <path
                    key={`edge-${e.isFork ? 'fork' : 'dep'}-${e.from}-${e.to}`}
                    d={e.d}
                    fill="none"
                    stroke={e.lineColor}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    strokeDasharray={e.isFork ? '6 5' : undefined}
                    opacity={e.isFork ? 0.7 : 0.5}
                    style={{ pointerEvents: 'none' }}
                  />
                ))}
                {/* 第2层：节点卡片 */}
                {positions.map(pos => {
                  const node = graph.nodes[pos.id]
                  if (!node) return null
                  return (
                    <NodeCard
                      key={node.id}
                      node={node}
                      harness={presentPiHarnessTask(node.id, piHarness)}
                      x={pos.x}
                      y={pos.y}
                      selected={selectedNode?.id === node.id}
                      onClick={() => {
                        const isSelecting = selectedNode?.id !== node.id
                        setSelectedNode(prev => prev?.id === node.id ? null : node)
                        if (isSelecting && sessionId) {
                          setGraphQuestion({
                            sessionId,
                            taskId: node.id,
                            taskSubject: node.subject,
                          })
                        } else {
                          setGraphQuestion(null)
                        }
                      }}
                    />
                  )
                })}
                {/* 第3层：连接点（在节点上方，盖住节点边缘） */}
                {edges.map(e => (
                  <g key={`dots-${e.isFork ? 'fork' : 'dep'}-${e.from}-${e.to}`} style={{ pointerEvents: 'none' }}>
                    <circle cx={e.x1} cy={e.y1} r={DOT_R} fill={e.lineColor} />
                    <circle cx={e.x2} cy={e.y2} r={DOT_R} fill={e.lineColor} />
                  </g>
                ))}
              </svg>
            </div>
          </div>

          {/* 追问输入条（在左侧列内，随面板内缩） */}
          <GraphQuestionInput />
        </div>

        {/* 右侧：详情面板（在正常流中，挤压左侧） */}
        {selectedNode && <DetailPanel node={selectedNode} harness={presentPiHarnessTask(selectedNode.id, piHarness)} onClose={() => setSelectedNode(null)} onContinueCandidate={continueCandidate} />}
      </div>
    </div>
  )
}
