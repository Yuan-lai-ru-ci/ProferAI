import { parentPort } from 'node:worker_threads'
import { readFile, appendFile, mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import { markHeatmapLedgerIncomplete, recordHeatmapBatch } from './workspace-heatmap-ledger'
import { setBlobRootDirDirect, setBlobRootDirForWorker } from './blob-store'
import { externalizeSerializedSessionLine, sanitizeSerializedSessionLine } from './session-payload-externalize'

interface AppendBatch {
  type: 'append'
  id: number
  batchId: string
  configDir: string
  sessionsDir: string
  sessionId: string
  messages: SDKMessage[]
  /** 主进程按会话布局算好的消息文件路径；缺省时回退全局 sessionsDir 拼装。 */
  messagesPath?: string
  /** 主进程按会话布局算好的 blob 根目录（project 会话在 <root>/.profer/blobs）。 */
  blobRoot?: string
  workspaceId?: string
}

interface VerifiedFileState {
  ino: number
  dev: number
  size: number
  batchIds: Set<string>
}

const MAX_VERIFIED_FILES = 64
const MAX_BATCH_IDS_PER_FILE = 256
const verifiedFiles = new Map<string, VerifiedFileState>()

function rememberVerifiedFile(path: string, state: VerifiedFileState): void {
  if (verifiedFiles.has(path)) verifiedFiles.delete(path)
  verifiedFiles.set(path, state)
  if (verifiedFiles.size > MAX_VERIFIED_FILES) {
    const oldest = verifiedFiles.keys().next().value
    if (oldest !== undefined) verifiedFiles.delete(oldest)
  }
}

function recordBatchId(state: VerifiedFileState, batchId: string): void {
  if (state.batchIds.has(batchId)) state.batchIds.delete(batchId)
  state.batchIds.add(batchId)
  if (state.batchIds.size > MAX_BATCH_IDS_PER_FILE) {
    const oldest = state.batchIds.values().next().value
    if (oldest !== undefined) state.batchIds.delete(oldest)
  }
}

if (!parentPort) throw new Error('会话持久化 Worker 缺少 parentPort')

/**
 * 单行落盘：优先完整外部化；无法在预算内收敛时退回截断兜底。
 *
 * strict 模式一旦抛出会让整批进入无限重试并卡住 FIFO 队列，
 * 后续所有会话消息都写不进去；这里与同步写入路径保持同一语义：
 * 先尽力保住原文，确实抽不动才截断，绝不阻塞队列。
 */
function serializeMarkedLine(
  message: unknown,
  sessionId: string,
  mark: { batchId: string; index: number; count: number },
): string {
  const marked = message && typeof message === 'object'
    ? { ...(message as Record<string, unknown>), _proferPersistence: mark }
    : message
  const serialized = JSON.stringify(marked)
  if (serialized.length <= 256 * 1024) return serialized
  // 超大消息才走外部化/截断，并补挂持久化标记（避免常规行做 stringify → parse → stringify）。
  let compacted: string
  try {
    compacted = externalizeSerializedSessionLine(JSON.stringify(message), sessionId, { strict: true })
  } catch {
    compacted = sanitizeSerializedSessionLine(JSON.stringify(message), sessionId)
  }
  const stored = JSON.parse(compacted) as Record<string, unknown>
  stored._proferPersistence = mark
  return JSON.stringify(stored)
}

/** 磁盘标记恢复只补缺失行；稳态同文件新批次跳过全量重读，绝不重写或截断已有历史。 */
export async function persistBatch(batch: AppendBatch): Promise<void> {
  setBlobRootDirForWorker(batch.configDir)
  if (batch.blobRoot) setBlobRootDirDirect(batch.blobRoot)
  const path = batch.messagesPath ?? join(batch.sessionsDir, `${batch.sessionId}.jsonl`)
  await mkdir(dirname(path), { recursive: true })
  const affectsHeatmap = Boolean(batch.workspaceId) && batch.messages.some(
    message => message && typeof message === 'object' && (message as { type?: unknown }).type === 'result',
  )
  if (affectsHeatmap && batch.workspaceId) markHeatmapLedgerIncomplete(batch.configDir, batch.workspaceId)

  let fileStat: Awaited<ReturnType<typeof stat>> | null = null
  try { fileStat = await stat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }

  const cached = verifiedFiles.get(path)
  const canFastAppend = fileStat === null
    ? !cached
    : Boolean(
      cached
      && cached.ino === fileStat.ino
      && cached.dev === fileStat.dev
      && cached.size === fileStat.size
      && !cached.batchIds.has(batch.batchId),
    )

  const marks = new Map<number, true>()
  let verifiedState: VerifiedFileState | null = canFastAppend ? (cached ?? null) : null
  if (!canFastAppend && fileStat !== null) {
    let existing = ''
    try { existing = await readFile(path, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    // 无换行即不能证明末行提交完整，即使恰好能 parse 也不擅自修补。
    if (existing && !existing.endsWith('\n')) {
      verifiedFiles.delete(path)
      throw new Error('JSONL 尾行未完整提交，待恢复；未追加或覆盖历史')
    }
    const batchIds = new Set<string>()
    for (const line of existing.split('\n')) {
      if (!line) continue
      let stored: { _proferPersistence?: { batchId: string; count: number; index: number } }
      try { stored = JSON.parse(line) }
      catch {
        verifiedFiles.delete(path)
        throw new Error('JSONL 存在损坏行，待恢复；未追加或覆盖历史')
      }
      const mark = stored?._proferPersistence
      if (mark?.batchId) {
        if (batchIds.has(mark.batchId)) batchIds.delete(mark.batchId)
        batchIds.add(mark.batchId)
        if (batchIds.size > MAX_BATCH_IDS_PER_FILE) {
          const oldest = batchIds.values().next().value
          if (oldest !== undefined) batchIds.delete(oldest)
        }
      }
      if (mark?.batchId !== batch.batchId) continue
      if (mark.count !== batch.messages.length || !Number.isInteger(mark.index) || mark.index < 0 || mark.index >= batch.messages.length) {
        verifiedFiles.delete(path)
        throw new Error('保存批次标记冲突，待恢复')
      }
      if (marks.has(mark.index)) {
        verifiedFiles.delete(path)
        throw new Error('保存批次存在重复索引标记，待恢复')
      }
      marks.set(mark.index, true)
    }
    verifiedState = {
      ino: fileStat.ino,
      dev: fileStat.dev,
      size: fileStat.size,
      batchIds,
    }
  }

  // 合并本批待追加行并一次写入；失败则失效内存状态，下次重试强制从磁盘完整复核。
  const chunks: string[] = []
  for (const [index, message] of batch.messages.entries()) {
    if (marks.has(index)) continue
    const line = serializeMarkedLine(message, batch.sessionId, {
      batchId: batch.batchId,
      index,
      count: batch.messages.length,
    })
    chunks.push(`${line}\n`)
  }
  if (chunks.length > 0) {
    const payload = chunks.join('')
    try {
      await appendFile(path, payload, 'utf8')
      const afterStat = await stat(path)
      const nextState = verifiedState ?? { ino: afterStat.ino, dev: afterStat.dev, size: afterStat.size, batchIds: new Set<string>() }
      nextState.ino = afterStat.ino
      nextState.dev = afterStat.dev
      nextState.size = afterStat.size
      recordBatchId(nextState, batch.batchId)
      rememberVerifiedFile(path, nextState)
    } catch (error) {
      verifiedFiles.delete(path)
      throw error
    }
  } else if (verifiedState) {
    recordBatchId(verifiedState, batch.batchId)
    rememberVerifiedFile(path, verifiedState)
  }
  if (affectsHeatmap && batch.workspaceId) recordHeatmapBatch(batch.configDir, batch.workspaceId, batch.batchId, batch.messages)
}

// message 事件的 async handler 本身不会串行；显式串联以隔离全局 blob 根和同批次重放。
let pending = Promise.resolve()
parentPort.on('message', (batch: AppendBatch) => {
  if (batch.type !== 'append') return
  pending = pending.then(async () => {
    try {
      await persistBatch(batch)
      parentPort!.postMessage({ type: 'saved', id: batch.id })
    } catch (error) {
      parentPort!.postMessage({ type: 'failed', id: batch.id, error: error instanceof Error ? error.message : String(error) })
    }
  })
})
