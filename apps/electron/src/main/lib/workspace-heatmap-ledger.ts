import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

export interface HeatmapDailyEntry {
  date: string
  tokens: number
}

interface HeatmapLedger {
  version: 2
  complete: boolean
  pending: boolean
  receipts: string[]
  daily: HeatmapDailyEntry[]
}

export function heatmapUsageToTokens(usage: Record<string, unknown> | undefined): number {
  if (!usage) return 0
  return (Number(usage.input_tokens) || 0)
    + (Number(usage.cache_read_input_tokens) || 0)
    + (Number(usage.cache_creation_input_tokens) || 0)
    + (Number(usage.output_tokens) || 0)
}

export function heatmapLocalDate(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function ledgerPath(configDir: string, workspaceId: string): string {
  return join(configDir, 'heatmap-cache', `${encodeURIComponent(workspaceId)}.ledger.json`)
}

function readOrCreateLedger(configDir: string, workspaceId: string): HeatmapLedger {
  const current = readJsonFileSafe<HeatmapLedger>(ledgerPath(configDir, workspaceId))
  if (current?.version === 2 && Array.isArray(current.daily) && Array.isArray(current.receipts)) return current
  return { version: 2, complete: false, pending: false, receipts: [], daily: [] }
}

/** Called before appending JSONL so an interrupted append is reconciled on the next query. */
export function markHeatmapLedgerIncomplete(configDir: string, workspaceId: string): void {
  if (!workspaceId) return
  const dir = join(configDir, 'heatmap-cache')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const ledger = readOrCreateLedger(configDir, workspaceId)
  ledger.pending = true
  writeJsonFileAtomic(ledgerPath(configDir, workspaceId), ledger)
}

/** Persisted batch identity makes retries idempotent. */
export function recordHeatmapBatch(configDir: string, workspaceId: string, batchId: string, messages: readonly unknown[]): void {
  if (!workspaceId) return
  const dir = join(configDir, 'heatmap-cache')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = ledgerPath(configDir, workspaceId)
  const ledger = readOrCreateLedger(configDir, workspaceId)
  if (ledger.receipts.includes(batchId)) {
    ledger.pending = false
    writeJsonFileAtomic(path, ledger)
    return
  }
  const daily = new Map(ledger.daily.map(({ date, tokens }) => [date, tokens]))
  for (const value of messages) {
    if (!value || typeof value !== 'object') continue
    const message = value as { type?: unknown; usage?: Record<string, unknown>; _createdAt?: unknown }
    if (message.type !== 'result' || !message.usage || typeof message._createdAt !== 'number') continue
    const tokens = heatmapUsageToTokens(message.usage)
    if (tokens <= 0) continue
    const date = heatmapLocalDate(message._createdAt)
    daily.set(date, (daily.get(date) ?? 0) + tokens)
  }
  ledger.pending = false
  ledger.daily = Array.from(daily, ([date, tokens]) => ({ date, tokens })).sort((a, b) => a.date.localeCompare(b.date))
  ledger.receipts.push(batchId)
  if (ledger.receipts.length > 256) ledger.receipts.splice(0, ledger.receipts.length - 256)
  writeJsonFileAtomic(path, ledger)
}

export function readHeatmapLedger(configDir: string, workspaceId: string): HeatmapDailyEntry[] | null {
  const ledger = readJsonFileSafe<HeatmapLedger>(ledgerPath(configDir, workspaceId))
  if (ledger?.version !== 2 || !ledger.complete || ledger.pending || !Array.isArray(ledger.daily) || !Array.isArray(ledger.receipts)) return null
  return ledger.daily
}

export function seedHeatmapLedger(configDir: string, workspaceId: string, daily: HeatmapDailyEntry[]): boolean {
  const dir = join(configDir, 'heatmap-cache')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = ledgerPath(configDir, workspaceId)
  if (existsSync(path)) return false
  writeJsonFileAtomic(path, { version: 2, complete: true, pending: false, receipts: [], daily } satisfies HeatmapLedger)
  return true
}

/** Rebuild history once; retain receipts from in-flight writes for replay safety. */
export function rebuildHeatmapLedger(configDir: string, workspaceId: string, sessions: Array<{ id: string }>, getPath: (id: string) => string): HeatmapDailyEntry[] {
  const daily = new Map<string, number>()
  const persistedBatches = new Map<string, { count: number; indexes: Set<number> }>()
  for (const session of sessions) {
    let lines: string[]
    try { lines = readFileSync(getPath(session.id), 'utf8').split('\n') } catch { continue }
    for (const line of lines) {
      if (!line) continue
      try {
        const message = JSON.parse(line) as {
          type?: string
          usage?: Record<string, unknown>
          _createdAt?: number
          _proferPersistence?: { batchId?: string; count?: number; index?: number }
        }
        const mark = message._proferPersistence
        if (mark?.batchId && Number.isInteger(mark.count) && Number.isInteger(mark.index)) {
          const batch = persistedBatches.get(mark.batchId) ?? { count: mark.count!, indexes: new Set<number>() }
          if (batch.count === mark.count && mark.index! >= 0 && mark.index! < batch.count) batch.indexes.add(mark.index!)
          persistedBatches.set(mark.batchId, batch)
        }
        if (message.type !== 'result' || !message.usage || typeof message._createdAt !== 'number') continue
        const tokens = heatmapUsageToTokens(message.usage)
        if (tokens > 0) {
          const date = heatmapLocalDate(message._createdAt)
          daily.set(date, (daily.get(date) ?? 0) + tokens)
        }
      } catch { /* Ignore incomplete or corrupt lines. */ }
    }
  }
  const result = Array.from(daily, ([date, tokens]) => ({ date, tokens })).sort((a, b) => a.date.localeCompare(b.date))
  const dir = join(configDir, 'heatmap-cache')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const existing = readOrCreateLedger(configDir, workspaceId)
  const receipts = new Set(existing.receipts)
  for (const [batchId, batch] of persistedBatches) {
    if (batch.indexes.size === batch.count) receipts.add(batchId)
  }
  writeJsonFileAtomic(ledgerPath(configDir, workspaceId), {
    version: 2,
    complete: true,
    pending: false,
    receipts: Array.from(receipts).slice(-256),
    daily: result,
  } satisfies HeatmapLedger)
  return result
}
