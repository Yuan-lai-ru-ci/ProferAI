/**
 * Core 目录持久缓存（会话 / 工作区）。
 *
 * 目的：冷启动时先用上次的目录把界面填满，Core 连上后再无感替换。
 * 边界：
 * - 只缓存目录元数据，不缓存消息正文、凭据或令牌；
 * - 只按当前目标生效；内核身份（coreId）已知且不一致时整条缓存作废；
 * - 写入去抖并原子落盘，目录没变化时不重复写。
 */
import type { AgentPreset, AgentSessionMeta, AgentWorkspace } from '@profer/shared'
import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const CACHE_FILE = 'core-catalog-cache.json'
const CACHE_VERSION = 1
const WRITE_DELAY_MS = 800

export interface CoreCatalogCacheEntry {
  targetId: string
  coreId?: string
  savedAt: number
  appVersion?: string
  sessions?: AgentSessionMeta[]
  workspaces?: AgentWorkspace[]
  sessionsSignature?: string
  workspacesSignature?: string
  /** 工作区预设列表；按工作区 slug 缓存，刷新走 stale-while-revalidate。 */
  presets?: Record<string, { presets: AgentPreset[]; savedAt: number }>
}

interface CoreCatalogCacheFile {
  version: number
  entries: Record<string, CoreCatalogCacheEntry>
}

let cache: CoreCatalogCacheFile | null = null
let pendingWrite: ReturnType<typeof setTimeout> | undefined

function cachePath(): string { return join(app.getPath('userData'), CACHE_FILE) }

function load(): CoreCatalogCacheFile {
  if (cache) return cache
  try {
    const parsed = JSON.parse(readFileSync(cachePath(), 'utf8')) as CoreCatalogCacheFile
    if (parsed && parsed.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      cache = parsed
      return cache
    }
  } catch { /* 首次启动或文件损坏：当作没有缓存 */ }
  cache = { version: CACHE_VERSION, entries: {} }
  return cache
}

/** 便宜的变更指纹：数量 + 最后一个条目的更新时间/ID 足以覆盖增删与最近改动。 */
function signatureOf(rows: readonly unknown[]): string {
  const last = rows.at(-1) as { updatedAt?: number; id?: string } | undefined
  return `${rows.length}:${last?.updatedAt ?? 0}:${last?.id ?? ''}`
}

function scheduleWrite(): void {
  if (pendingWrite) return
  pendingWrite = setTimeout(() => {
    pendingWrite = undefined
    const serialized = JSON.stringify(cache)
    const file = cachePath()
    void writeFile(`${file}.tmp`, serialized, { mode: 0o600 })
      .then(() => rename(`${file}.tmp`, file))
      .catch(error => console.warn('[Core] 目录缓存写入失败:', error))
  }, WRITE_DELAY_MS)
  pendingWrite.unref?.()
}

function entryFor(target: { id: string; coreId?: string }): CoreCatalogCacheEntry {
  const store = load()
  return store.entries[target.id] ?? { targetId: target.id, savedAt: 0 }
}

export function saveCatalogSessions(target: { id: string; coreId?: string }, sessions: AgentSessionMeta[]): void {
  const store = load()
  const entry = entryFor(target)
  const signature = signatureOf(sessions)
  const coreId = target.coreId ?? entry.coreId
  if (entry.sessionsSignature === signature && entry.coreId === coreId) return
  store.entries[target.id] = { ...entry, coreId, savedAt: Date.now(), appVersion: app.getVersion(), sessions, sessionsSignature: signature }
  scheduleWrite()
}

export function saveCatalogWorkspaces(target: { id: string; coreId?: string }, workspaces: AgentWorkspace[]): void {
  const store = load()
  const entry = entryFor(target)
  const signature = signatureOf(workspaces)
  const coreId = target.coreId ?? entry.coreId
  if (entry.workspacesSignature === signature && entry.coreId === coreId) return
  store.entries[target.id] = { ...entry, coreId, savedAt: Date.now(), appVersion: app.getVersion(), workspaces, workspacesSignature: signature }
  scheduleWrite()
}

/** 身份不一致（例如同一 target 重新配对了另一台 Core）时返回 null，绝不跨内核复用。 */
export function readCatalogCache(target: { id: string; coreId?: string }): CoreCatalogCacheEntry | null {
  const entry = load().entries[target.id]
  if (!entry) return null
  if (entry.coreId && target.coreId && entry.coreId !== target.coreId) return null
  return entry
}

const NO_WORKSPACE_KEY = '__no_workspace__'
function presetKey(workspaceSlug?: string): string { return workspaceSlug ?? NO_WORKSPACE_KEY }

export function readCatalogPresets(target: { id: string; coreId?: string }, workspaceSlug?: string): { presets: AgentPreset[]; savedAt: number } | null {
  return readCatalogCache(target)?.presets?.[presetKey(workspaceSlug)] ?? null
}

export function saveCatalogPresets(target: { id: string; coreId?: string }, workspaceSlug: string | undefined, presets: AgentPreset[]): void {
  const store = load()
  const entry = entryFor(target)
  const next = { ...(entry.presets ?? {}) }
  next[presetKey(workspaceSlug)] = { presets, savedAt: Date.now() }
  store.entries[target.id] = { ...entry, coreId: target.coreId ?? entry.coreId, savedAt: Date.now(), appVersion: app.getVersion(), presets: next }
  scheduleWrite()
}

/** 预设写操作成功后整目标失效：下一次读取重新从 Core 拉，绝不把旧列表当新结果。 */
export function invalidateCatalogPresets(target: { id: string }): void {
  const store = load()
  const entry = store.entries[target.id]
  if (!entry?.presets) return
  const { presets: _presets, ...rest } = entry
  store.entries[target.id] = rest
  scheduleWrite()
}