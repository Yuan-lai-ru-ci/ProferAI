/**
 * 执行环境共享状态（Renderer）：侧栏切换器与设置页共用同一份快照与动作。
 *
 * 约定（见交接目录 env-rollout/D-contract.md）：
 * - 主进程是唯一权威；onEnvironmentsChanged 只发失效通知，每窗各自 listEnvironments 重拉自己的快照。
 * - 快照按 revision 单调接受，滞后响应与滞后动作不覆盖更新状态。
 * - 打开类动作失败必须 reject，并无条件重拉真实快照（失败原因可展示，不含线路/凭据）。
 * - 删除全部环境后仍可显式回到本机：openLocal 走 openLocalEnvironment（缺失时回退到快照中的本机环境）。
 */
import * as React from 'react'
import { atom, useAtomValue, useStore } from 'jotai'
import type { createStore } from 'jotai/vanilla'
import type {
  EnvironmentConnectionState,
  EnvironmentConnectionStatus,
  EnvironmentListSnapshot,
  ProferEnvironment,
} from '@profer/shared'
import { toIpcErrorText } from '@/lib/ipc-error-text'

type Store = ReturnType<typeof createStore>

/** 尚未拿到权威快照前为 null；界面不得把默认值当作“已断开”。 */
export const executionEnvironmentSnapshotAtom = atom<EnvironmentListSnapshot | null>(null)
export const executionEnvironmentLoadingAtom = atom<boolean>(false)
/** 动作失败原因（可展示文案）；后续更高 revision 的快照到达或动作成功时清除。 */
export const executionEnvironmentActionErrorAtom = atom<{ message: string; revision: number } | null>(null)
/** 最近一次列表刷新失败原因。 */
export const executionEnvironmentRefreshErrorAtom = atom<string | null>(null)
/** 本窗口正在进行的打开动作（环境 id；'__local__' 表示回到本机）；与主进程 openingId 并行展示。 */
export const executionEnvironmentPendingAtom = atom<string | null>(null)

export const executionEnvironmentErrorAtom = atom<string | null>(get =>
  get(executionEnvironmentActionErrorAtom)?.message ?? get(executionEnvironmentRefreshErrorAtom))

export const LOCAL_ENVIRONMENT_PENDING = '__local__'

const STATUSES: readonly EnvironmentConnectionStatus[] = ['disconnected', 'connecting', 'connected', 'error']

interface EnvironmentElectronApi {
  listEnvironments?: () => Promise<unknown>
  openEnvironment?: (id: string) => Promise<unknown>
  openLocalEnvironment?: () => Promise<unknown>
  onEnvironmentsChanged?: (callback: () => void) => () => void
}

function environmentApi(): EnvironmentElectronApi {
  const scope = globalThis as { window?: { electronAPI?: EnvironmentElectronApi } }
  return scope.window?.electronAPI ?? {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isEnvironment(value: unknown): value is ProferEnvironment {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && typeof value.name === 'string'
    && (value.kind === 'local' || value.kind === 'paired' || value.kind === 'ssh')
}

/** 只投影可展示字段：不携带线路、Token、邀请内容等传输细节。 */
function projectEnvironment(environment: ProferEnvironment): ProferEnvironment {
  const source = environment as unknown as Record<string, unknown>
  const text = (key: string): string | undefined => typeof source[key] === 'string' ? source[key] as string : undefined
  return {
    id: environment.id,
    name: environment.name,
    kind: environment.kind,
    ...(text('targetId') === undefined ? {} : { targetId: text('targetId') }),
    ...(text('sshHost') === undefined ? {} : { sshHost: text('sshHost') }),
    folders: Array.isArray(environment.folders) ? environment.folders.filter((folder): folder is string => typeof folder === 'string') : [],
    ...(typeof environment.worktreeDefault === 'boolean' ? { worktreeDefault: environment.worktreeDefault } : {}),
    envVars: isRecord(environment.envVars) ? Object.fromEntries(Object.entries(environment.envVars).filter((pair): pair is [string, string] => typeof pair[1] === 'string')) : {},
    lifecycle: environment.lifecycle === 'detached' ? 'detached' : 'app',
    createdAt: typeof environment.createdAt === 'number' ? environment.createdAt : 0,
    updatedAt: typeof environment.updatedAt === 'number' ? environment.updatedAt : 0,
  }
}

function normalizeConnectionState(value: unknown): EnvironmentConnectionState {
  if (!isRecord(value)) return { status: 'disconnected' }
  const status = STATUSES.includes(value.status as EnvironmentConnectionStatus)
    ? value.status as EnvironmentConnectionStatus
    : 'disconnected'
  const error = typeof value.error === 'string' && value.error.trim() ? value.error : undefined
  return error === undefined ? { status } : { status, error }
}

/** 兼容旧形态（无 revision/states/openingId）与脏数据：只保留可展示字段，不携带线路或凭据。 */
export function normalizeEnvironmentSnapshot(raw: unknown): EnvironmentListSnapshot {
  const source = isRecord(raw) ? raw : {}
  const environments = Array.isArray(source.environments)
    ? source.environments.filter(isEnvironment).map(projectEnvironment)
    : []
  const states: Record<string, EnvironmentConnectionState> = {}
  if (isRecord(source.states)) {
    for (const [id, state] of Object.entries(source.states)) states[id] = normalizeConnectionState(state)
  }
  const revision = typeof source.revision === 'number' && Number.isFinite(source.revision) && source.revision >= 0
    ? source.revision : 0
  const currentId = typeof source.currentId === 'string' ? source.currentId : undefined
  const openingId = typeof source.openingId === 'string' ? source.openingId : undefined
  return {
    environments,
    ...(currentId === undefined ? {} : { currentId }),
    revision,
    states,
    ...(openingId === undefined ? {} : { openingId }),
  }
}

/** 丢弃迟到快照：revision 更小的旧响应不能覆盖较新快照。 */
export function acceptEnvironmentSnapshot(current: EnvironmentListSnapshot | null, incoming: EnvironmentListSnapshot): EnvironmentListSnapshot {
  if (!current) return incoming
  return incoming.revision < current.revision ? current : incoming
}

interface StoreMeta {
  /** 刷新序号：只有最新一次刷新的响应可以写状态。 */
  refreshSeq: number
  /** 同窗口同时只允许一个打开类动作在途。 */
  inFlight: { key: string; promise: Promise<void> } | null
  subscribers: number
  unsubscribe: (() => void) | undefined
}

const metaByStore = new WeakMap<Store, StoreMeta>()

function metaOf(store: Store): StoreMeta {
  let meta = metaByStore.get(store)
  if (!meta) {
    meta = { refreshSeq: 0, inFlight: null, subscribers: 0, unsubscribe: undefined }
    metaByStore.set(store, meta)
  }
  return meta
}

function applySnapshot(store: Store, incoming: EnvironmentListSnapshot): void {
  const accepted = acceptEnvironmentSnapshot(store.get(executionEnvironmentSnapshotAtom), incoming)
  store.set(executionEnvironmentSnapshotAtom, accepted)
  const actionError = store.get(executionEnvironmentActionErrorAtom)
  if (actionError && accepted.revision > actionError.revision) store.set(executionEnvironmentActionErrorAtom, null)
}

/**
 * 重拉本窗口的执行环境快照。
 * 失败写入 refreshError 并 reject；已有快照保留供回退。
 */
export async function refreshEnvironments(store: Store): Promise<void> {
  const meta = metaOf(store)
  const seq = ++meta.refreshSeq
  store.set(executionEnvironmentLoadingAtom, true)
  try {
    const api = environmentApi()
    if (typeof api.listEnvironments !== 'function') throw new Error('执行环境服务不可用')
    const raw = await api.listEnvironments()
    if (seq !== meta.refreshSeq) return
    applySnapshot(store, normalizeEnvironmentSnapshot(raw))
    store.set(executionEnvironmentRefreshErrorAtom, null)
  } catch (error) {
    if (seq !== meta.refreshSeq) return
    store.set(executionEnvironmentRefreshErrorAtom, toIpcErrorText(error, '执行环境加载失败'))
    throw error
  } finally {
    if (seq === meta.refreshSeq) store.set(executionEnvironmentLoadingAtom, false)
  }
}

async function callOpenLocal(store: Store): Promise<void> {
  const api = environmentApi()
  if (typeof api.openLocalEnvironment === 'function') {
    await api.openLocalEnvironment()
    return
  }
  if (store.get(executionEnvironmentSnapshotAtom) === null) await refreshEnvironments(store).catch(() => undefined)
  const local = store.get(executionEnvironmentSnapshotAtom)?.environments.find(environment => environment.kind === 'local')
  if (!local) throw new Error('未找到本机执行环境，请在「管理执行环境」中检查')
  if (typeof api.openEnvironment !== 'function') throw new Error('执行环境服务不可用')
  await api.openEnvironment(local.id)
}

function runOpenAction(store: Store, key: string, pendingKey: string, invoke: () => Promise<void>, fallback: string): Promise<void> {
  const meta = metaOf(store)
  if (meta.inFlight) {
    if (meta.inFlight.key === key) return meta.inFlight.promise
    return Promise.reject(new Error('正在切换执行环境，请稍候'))
  }
  const task = (async () => {
    store.set(executionEnvironmentActionErrorAtom, null)
    store.set(executionEnvironmentPendingAtom, pendingKey)
    try {
      await invoke()
      // 动作成功：清掉旧失败原因，再拉主进程权威快照。
      store.set(executionEnvironmentActionErrorAtom, null)
      await refreshEnvironments(store).catch(() => undefined)
    } catch (error) {
      const revision = store.get(executionEnvironmentSnapshotAtom)?.revision ?? 0
      store.set(executionEnvironmentActionErrorAtom, { message: toIpcErrorText(error, fallback), revision })
      // 失败也必须刷新：界面要回到主进程真实状态（例如仍在原环境或已断开）。
      await refreshEnvironments(store).catch(() => undefined)
      throw error
    }
  })().finally(() => {
    meta.inFlight = null
    store.set(executionEnvironmentPendingAtom, null)
  })
  meta.inFlight = { key, promise: task }
  return task
}

/** 打开指定环境；失败 reject 并刷新快照。 */
export function openExecutionEnvironment(store: Store, id: string): Promise<void> {
  return runOpenAction(store, `open:${id}`, id, async () => {
    const api = environmentApi()
    if (typeof api.openEnvironment !== 'function') throw new Error('执行环境服务不可用')
    await api.openEnvironment(id)
  }, '无法打开执行环境')
}

/** 重试当前远端环境：等价于重新打开同一环境，失败 reject 并刷新快照。 */
export function retryExecutionEnvironment(store: Store, id: string): Promise<void> {
  return runOpenAction(store, `retry:${id}`, id, async () => {
    const api = environmentApi()
    if (typeof api.openEnvironment !== 'function') throw new Error('执行环境服务不可用')
    await api.openEnvironment(id)
  }, '重试连接失败')
}

/** 回到本机：删光环境后也可显式恢复，失败 reject 并刷新快照。 */
export function openLocalExecutionEnvironment(store: Store): Promise<void> {
  return runOpenAction(store, 'local', LOCAL_ENVIRONMENT_PENDING, () => callOpenLocal(store), '无法回到本机')
}

/**
 * 按 jotai store 引用计数共享一个 onEnvironmentsChanged 监听（每窗独立模块实例）。
 * 失效通知只触发重拉，不携带其他窗口的当前选择。
 */
export function subscribeEnvironments(store: Store): () => void {
  const meta = metaOf(store)
  meta.subscribers += 1
  if (meta.subscribers === 1) {
    const api = environmentApi()
    meta.unsubscribe = typeof api.onEnvironmentsChanged === 'function'
      ? api.onEnvironmentsChanged(() => { void refreshEnvironments(store).catch(() => undefined) })
      : undefined
  }
  let released = false
  return () => {
    if (released) return
    released = true
    meta.subscribers -= 1
    if (meta.subscribers > 0) return
    meta.unsubscribe?.()
    meta.unsubscribe = undefined
  }
}

export interface ExecutionEnvironmentsHandle {
  snapshot: EnvironmentListSnapshot | null
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  open: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
  openLocal: () => Promise<void>
}

/** 侧栏与设置页共用的执行环境 hook：挂载即订阅失效并拉取本窗快照。 */
export function useExecutionEnvironments(): ExecutionEnvironmentsHandle {
  const store = useStore()
  const snapshot = useAtomValue(executionEnvironmentSnapshotAtom)
  const loading = useAtomValue(executionEnvironmentLoadingAtom)
  const error = useAtomValue(executionEnvironmentErrorAtom)
  const refresh = React.useCallback(() => refreshEnvironments(store), [store])
  const open = React.useCallback((id: string) => openExecutionEnvironment(store, id), [store])
  const retry = React.useCallback((id: string) => retryExecutionEnvironment(store, id), [store])
  const openLocal = React.useCallback(() => openLocalExecutionEnvironment(store), [store])
  React.useEffect(() => {
    const release = subscribeEnvironments(store)
    void refreshEnvironments(store).catch(() => undefined)
    return release
  }, [store])
  return { snapshot, loading, error, refresh, open, retry, openLocal }
}
