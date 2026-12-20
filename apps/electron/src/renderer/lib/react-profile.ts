/**
 * React Profiler 采集（默认关闭，opt-in，仅用于 CDP 实测 P1-1 流式渲染）。
 *
 * 启用方式：CDP 在 Page.addScriptToEvaluateOnNewDocument 中、应用脚本执行前设置
 * `(window as any).__proferReactProfileEnabled = true`。
 *
 * 未启用时本模块的副作用只有一次布尔读取，不向 window 暴露任何全局量，
 * AgentMessages 也不会包裹 <React.Profiler>。
 *
 * 启用后暴露（名称/语义为 CDP 驱动契约，改动需同步驱动）：
 * - window.__proferReactProfile:
 *     { enabled: true, commits, reset(), summary() }
 * - window.__proferProfileStore: 当前主窗口 jotai store（由 main.tsx 在启用时赋值）
 * - window.__proferSimulateStream(sessionId, opts?): 向 agentStreamingStatesAtom 注入模拟流式增量
 */
import { getDefaultStore } from 'jotai'
import { agentStreamingStatesAtom } from '@/atoms/agent-atoms'
import type { AgentStreamState } from '@/atoms/agent-atoms'

/** Profiler 单条提交记录：全部为数字/字符串，不保存 DOM 或大对象。 */
export interface ReactProfileCommit {
  /** 被包裹组件的 Profiler id（本测量仅用 'agent-conversation'） */
  id: string
  /** 本采集窗口内单调递增的提交序号（reset 后重新从 1 开始） */
  seq: number
  phase: 'mount' | 'update' | 'nested-update'
  actualDuration: number
  baseDuration: number
  startTime: number
  commitTime: number
}

export interface ReactProfileSummaryById {
  count: number
  totalActualMs: number
  avgActualMs: number
  p50ActualMs: number
  p95ActualMs: number
  maxActualMs: number
  totalBaseMs: number
  mountCount: number
  updateCount: number
}

export interface ReactProfileSummary {
  commitCount: number
  windowStartMs: number
  windowEndMs: number
  byId: Record<string, ReactProfileSummaryById>
}

export interface ProferReactProfileGlobal {
  enabled: true
  /** 最近提交记录（上限 20000 条，超出丢最旧；只读，勿直接修改） */
  commits: ReactProfileCommit[]
  reset(): void
  summary(): ReactProfileSummary
}

export interface StreamSimulationOptions {
  /** 增量次数，默认 200 */
  deltas?: number
  /** 每次追加的字符数，默认 20 */
  chunkChars?: number
  /** 两次追加的间隔毫秒，默认 16 */
  intervalMs?: number
  /** 循环使用的源文本；省略时使用内置中英混合文本 */
  text?: string
}

export interface SimulateStreamResult {
  sessionId: string
  deltas: number
  elapsedMs: number
}

export const REACT_PROFILE_ID = 'agent-conversation'
const MAX_COMMITS = 20000
const DEFAULT_TEXT = 'Profer 流式渲染模拟：React Profiler 用于测量固定大会话在逐 token 追加时的提交开销。The quick brown fox jumps over the lazy dog. 0123456789 — 中文与 English 混排，验证 Markdown 段落、行内 `code` 与列表滚动。'
const DEFAULT_DELTAS = 200
const DEFAULT_CHUNK_CHARS = 20
const DEFAULT_INTERVAL_MS = 16

/** 模块初始化时只读一次开关：CDP 已在应用脚本之前设置。 */
export const REACT_PROFILE_ENABLED: boolean =
  typeof window !== 'undefined' && (window as unknown as { __proferReactProfileEnabled?: unknown }).__proferReactProfileEnabled === true

/** performance 时钟；无 performance 环境回退 Date.now。 */
function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  return Date.now()
}

/** 最近邻插值分位数（调用方传入已排序数组，不修改）。 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index] ?? 0
}

/** 聚合提交记录：按 Profiler id 分组算总量与分位数，不修改入参。 */
export function summarizeReactProfileCommits(commits: ReactProfileCommit[]): { commitCount: number; byId: Record<string, ReactProfileSummaryById> } {
  const samples = new Map<string, number[]>()
  const totalActual = new Map<string, number>()
  const totalBase = new Map<string, number>()
  const mountCount = new Map<string, number>()
  const updateCount = new Map<string, number>()

  for (const commit of commits) {
    let list = samples.get(commit.id)
    if (!list) {
      list = []
      samples.set(commit.id, list)
    }
    list.push(commit.actualDuration)
    totalActual.set(commit.id, (totalActual.get(commit.id) ?? 0) + commit.actualDuration)
    totalBase.set(commit.id, (totalBase.get(commit.id) ?? 0) + commit.baseDuration)
    if (commit.phase === 'mount') mountCount.set(commit.id, (mountCount.get(commit.id) ?? 0) + 1)
    else updateCount.set(commit.id, (updateCount.get(commit.id) ?? 0) + 1)
  }

  const byId: Record<string, ReactProfileSummaryById> = {}
  for (const [id, list] of samples) {
    const sorted = [...list].sort((a, b) => a - b)
    const count = list.length
    const total = totalActual.get(id) ?? 0
    byId[id] = {
      count,
      totalActualMs: total,
      avgActualMs: count > 0 ? total / count : 0,
      p50ActualMs: percentile(sorted, 50),
      p95ActualMs: percentile(sorted, 95),
      maxActualMs: sorted[sorted.length - 1] ?? 0,
      totalBaseMs: totalBase.get(id) ?? 0,
      mountCount: mountCount.get(id) ?? 0,
      updateCount: updateCount.get(id) ?? 0,
    }
  }

  return { commitCount: commits.length, byId }
}

/** 采集器内部状态：惰性创建，未启用时永远不分配。 */
interface CollectorState {
  commits: ReactProfileCommit[]
  windowStartMs: number
  nextCommitId: number
}

let collector: CollectorState | null = null

function ensureCollector(): CollectorState {
  if (!collector) collector = { commits: [], windowStartMs: nowMs(), nextCommitId: 1 }
  return collector
}

function resetCollector(): void {
  collector = { commits: [], windowStartMs: nowMs(), nextCommitId: 1 }
}

function recordCommit(
  id: string,
  phase: ReactProfileCommit['phase'],
  actualDuration: number,
  baseDuration: number,
  startTime: number,
  commitTime: number,
): void {
  const state = ensureCollector()
  state.commits.push({ id, seq: state.nextCommitId++, phase, actualDuration, baseDuration, startTime, commitTime })
  if (state.commits.length > MAX_COMMITS) state.commits.splice(0, state.commits.length - MAX_COMMITS)
}

/**
 * AgentMessages 的 onRender 直接调用本函数：未启用时在调用点就短路，
 * 启用时只 push 一条数字记录，不查 window。
 */
export function recordReactProfileCommit(
  id: string,
  phase: ReactProfileCommit['phase'],
  actualDuration: number,
  baseDuration: number,
  startTime: number,
  commitTime: number,
): void {
  if (!REACT_PROFILE_ENABLED) return
  recordCommit(id, phase, actualDuration, baseDuration, startTime, commitTime)
}

/** 按 chunkChars 切片并循环取用源文本，生成 deltas 段增量。 */
function buildChunkStream(text: string, chunkChars: number, deltas: number): string[] {
  const chunks: string[] = []
  const source = text.length > 0 ? text : DEFAULT_TEXT
  let cursor = 0
  for (let i = 0; i < deltas; i++) {
    let remaining = chunkChars
    let piece = ''
    while (remaining > 0) {
      const take = Math.min(remaining, source.length - cursor)
      piece += source.slice(cursor, cursor + take)
      cursor += take
      remaining -= take
      if (cursor >= source.length) cursor = 0
    }
    chunks.push(piece)
  }
  return chunks
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 模拟流式渲染入口（仅启用时安装到 window.__proferSimulateStream）。
 *
 * 1. 把 sessionId 在 agentStreamingStatesAtom 里置为 running 流式状态（content 为空）；
 * 2. 按 intervalMs 逐次把 chunkChars 字符追加到 content，每次都用
 *    store.set(agentStreamingStatesAtom, ...) 触发与真实 text_delta 合批同等的渲染路径；
 * 3. 完成后**不自动清空**会话状态：调用方在实测结束后自行清理
 *    （如把该 session 条目从 agentStreamingStatesAtom 删除），这样可在停止后继续观察最后一帧提交。
 */
function installSimulateStream(store: ReturnType<typeof getDefaultStore>): void {
  window.__proferSimulateStream = async (sessionId: string, opts: StreamSimulationOptions = {}): Promise<SimulateStreamResult> => {
    const deltas = Math.max(0, Math.floor(opts.deltas ?? DEFAULT_DELTAS))
    const chunkChars = Math.max(1, Math.floor(opts.chunkChars ?? DEFAULT_CHUNK_CHARS))
    const intervalMs = Math.max(0, opts.intervalMs ?? DEFAULT_INTERVAL_MS)
    const text = typeof opts.text === 'string' && opts.text.length > 0 ? opts.text : DEFAULT_TEXT
    const startedAt = nowMs()

    const previous = store.get(agentStreamingStatesAtom).get(sessionId)
    const initialState: AgentStreamState = {
      ...(previous ?? { running: true, content: '', toolActivities: [] }),
      running: true,
      content: '',
      toolActivities: previous?.toolActivities ?? [],
      startedAt: Date.now(),
    }
    store.set(agentStreamingStatesAtom, (prev) => {
      const map = new Map(prev)
      map.set(sessionId, initialState)
      return map
    })

    const chunks = buildChunkStream(text, chunkChars, deltas)
    let content = ''
    for (const chunk of chunks) {
      content += chunk
      const nextContent = content
      store.set(agentStreamingStatesAtom, (prev) => {
        const current = prev.get(sessionId)
        const base: AgentStreamState = current ?? initialState
        const map = new Map(prev)
        map.set(sessionId, { ...base, running: true, content: nextContent })
        return map
      })
      if (intervalMs > 0) await delay(intervalMs)
      else await Promise.resolve()
    }

    return { sessionId, deltas, elapsedMs: nowMs() - startedAt }
  }
}

declare global {
  interface Window {
    __proferReactProfileEnabled?: boolean
    __proferProfileStore?: ReturnType<typeof getDefaultStore>
    __proferReactProfile?: ProferReactProfileGlobal
    __proferSimulateStream?: (sessionId: string, opts?: StreamSimulationOptions) => Promise<SimulateStreamResult>
  }
}

/** 安装 window.__proferReactProfile 与 window.__proferSimulateStream；未启用时什么都不做。 */
export function installReactProfile(): void {
  if (!REACT_PROFILE_ENABLED || typeof window === 'undefined') return
  resetCollector()
  window.__proferReactProfile = {
    enabled: true,
    // 直接暴露内部数组（只读契约）：summary 自己拷排序副本，不改写它。
    get commits() {
      return ensureCollector().commits
    },
    reset() {
      resetCollector()
    },
    summary() {
      const state = ensureCollector()
      const { commitCount, byId } = summarizeReactProfileCommits(state.commits)
      return { commitCount, windowStartMs: state.windowStartMs, windowEndMs: nowMs(), byId }
    },
  }
  installSimulateStream(getDefaultStore())
}

/** 暴露当前主窗口 jotai store（仅启用时由 main.tsx 调用）。 */
export function exposeProfileStore(store: ReturnType<typeof getDefaultStore>): void {
  if (!REACT_PROFILE_ENABLED || typeof window === 'undefined') return
  window.__proferProfileStore = store
}
