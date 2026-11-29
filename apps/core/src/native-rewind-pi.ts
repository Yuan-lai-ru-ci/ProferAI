import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface PiRewindTurn {
  turnId: string
  startedAt: number
  completedAt?: number
  terminalEntryId?: string
  terminal: boolean
  failed: boolean
}

export interface PiRewindTracker {
  beginTurn(turnId: string, startedAt?: number): void
  completeTurn(turnId: string, terminalEntryId?: string, completedAt?: number): void
  failTurn(turnId: string, completedAt?: number): void
  listTurns(): PiRewindTurn[]
  snapshot(): PiRewindTrackerSnapshot
}

export interface PiRewindTrackerSnapshot {
  schemaVersion: 1
  sessionId: string
  turns: PiRewindTurn[]
}

/**
 * Track only provider-confirmed write/edit evidence. Bash observations are deliberately
 * not accepted here: a changed path is not proof that this session owns the change.
 */
export function createPiRewindTracker(sessionId: string): PiRewindTracker {
  const turns = new Map<string, PiRewindTurn>()
  const turnOrder: string[] = []
  return {
    beginTurn(turnId, startedAt = Date.now()) {
      const existing = turns.get(turnId)
      if (existing) return
      turns.set(turnId, {
        turnId,
        startedAt,
        terminal: false,
        failed: false,
      })
      turnOrder.push(turnId)
    },

    completeTurn(turnId, terminalEntryId, completedAt = Date.now()) {
      const turn = turns.get(turnId)
      if (!turn) return
      turn.terminal = terminalEntryId !== undefined
      turn.failed = false
      turn.completedAt = completedAt
      if (terminalEntryId) turn.terminalEntryId = terminalEntryId
    },

    failTurn(turnId, completedAt = Date.now()) {
      const turn = turns.get(turnId)
      if (!turn) return
      turn.failed = true
      turn.terminal = false
      turn.completedAt = completedAt
    },


    listTurns() {
      return turnOrder.map(turnId => turns.get(turnId)!)
    },
    snapshot() {
      return {
        schemaVersion: 1,
        sessionId,
        turns: turnOrder.map(turnId => turns.get(turnId)!),
      }
    },
  }
}

export function restorePiRewindTracker(snapshot: PiRewindTrackerSnapshot): PiRewindTracker {
  if (snapshot.schemaVersion !== 1) throw new Error('不支持的 Pi rewind tracker schema')
  const tracker = createPiRewindTracker(snapshot.sessionId)
  for (const turn of snapshot.turns) {
    tracker.beginTurn(turn.turnId, turn.startedAt)
    if (turn.completedAt !== undefined) {
      if (turn.terminal && turn.terminalEntryId) tracker.completeTurn(turn.turnId, turn.terminalEntryId, turn.completedAt)
      else tracker.failTurn(turn.turnId, turn.completedAt)
    }
  }
  return tracker
}

export async function persistPiRewindTracker(path: string, tracker: PiRewindTracker): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, `${JSON.stringify(tracker.snapshot())}\n`, { mode: 0o600 })
  await rename(temp, path)
}

/** 陈旧临时文件的保留时长：大于它说明是进程被杀/写入失败遗留，可以安全清理。 */
const STALE_TRACKER_TEMP_MS = 60 * 60 * 1000

/**
 * 清理 `pi-tracker.json.<uuid>.tmp` 残留。
 *
 * persist 是 temp + rename；进程在 rename 前被杀就会留下完整内容的临时文件。
 * 它们不参与读取（load 只读主文件），但会在每次采集失败/中断后累积。
 * 这里只删超过保留期、且严格匹配本文件前缀的临时文件；清理失败不影响加载。
 */
async function cleanupStaleTrackerTemps(path: string, now = Date.now()): Promise<void> {
  const dir = dirname(path)
  const prefix = `${basename(path)}.`
  let names: string[]
  try { names = await readdir(dir) } catch { return }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
    const target = join(dir, name)
    try {
      const info = await stat(target)
      if (!info.isFile() || now - info.mtimeMs < STALE_TRACKER_TEMP_MS) continue
      await unlink(target)
    } catch {
      /* 并发删除或不可读：下次再清 */
    }
  }
}

export async function loadPiRewindTracker(path: string, sessionId: string): Promise<PiRewindTracker> {
  await cleanupStaleTrackerTemps(path)
  try {
    const raw = await readFile(path, 'utf8')
    const snapshot = JSON.parse(raw) as PiRewindTrackerSnapshot
    if (snapshot.sessionId !== sessionId) throw new Error('Pi tracker sessionId 不匹配')
    return restorePiRewindTracker(snapshot)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return createPiRewindTracker(sessionId)
    throw error
  }
}
