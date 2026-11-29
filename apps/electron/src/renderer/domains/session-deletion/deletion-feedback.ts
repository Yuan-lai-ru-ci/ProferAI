import type { AgentSessionDeletionStatusPayload } from '@profer/shared'

/** 会话归属：本机内嵌 Core 与远端 Core 的删除反馈策略不同。 */
export type DeletionOrigin = 'local' | 'remote'

export interface DeletionToastAction {
  label: string
  onClick(): void
}

export interface DeletionToastOptions {
  id?: string
  description?: string
  duration?: number
  action?: DeletionToastAction
}

/** 只暴露反馈需要的能力，domain 不直接依赖 sonner / React，便于单测。 */
export interface DeletionToast {
  info(message: string, options?: DeletionToastOptions): unknown
  error(message: string, options?: DeletionToastOptions): unknown
  dismiss(id: string): void
}

export interface DeletionAcceptedInput {
  requestId: string
  sessionId: string
  origin: DeletionOrigin
  title?: string
}

export interface DeletionStatusOptions {
  /** 失败提示里的重试动作；跨 Core 代际保护由调用方注入。 */
  onRetry?: () => void
}

interface DeletionRecord {
  status: AgentSessionDeletionStatusPayload['status']
  revision: number
  origin?: DeletionOrigin
  sessionId: string
  title: string
  /** 是否真的向用户展示过提示；没展示过的终态不需要 dismiss。 */
  announced: boolean
}

const TOAST_PREFIX = 'session-deletion:'
const MAX_RECORDS = 200

/** 回执与状态帧来自两条通道，必须共用同一 id，否则完成事件关不掉提示。 */
export function sessionDeletionToastId(requestId: string): string {
  return `${TOAST_PREFIX}${requestId}`
}

/**
 * 会话删除的唯一反馈出口。
 *
 * 删除是「受理 + 后台事务 + 投影」三段：回执只代表墓碑落盘，状态帧才代表最终结果。
 * 这里把两条通道合并成一份可重放的记录，解决三个历史问题：
 * 1. 本机删除是毫秒级操作，不再提示「等待清理」制造不存在的等待；
 * 2. 完成/失败帧可能先于回执到达，晚到的回执不得再补一条过期提示；
 * 3. 提示 id 与状态帧共用命名，完成后一定关得掉，不留孤儿 toast。
 */
export class SessionDeletionFeedback {
  private readonly records = new Map<string, DeletionRecord>()

  constructor(private readonly toast: DeletionToast) {}

  /** 提交回执到达时调用；只有远端删除需要告知「已提交、仍在后台」。 */
  accepted(input: DeletionAcceptedInput): void {
    const record = this.ensure(input.requestId)
    record.sessionId = input.sessionId
    record.origin = input.origin
    if (input.title) record.title = input.title
    // 终态已经先到：这次删除已结束，晚到的回执不能复活任何提示。
    if (record.status !== 'pending' || record.announced) return
    // 本机核心的删除由本地进程即时完成，列表消失本身就是反馈。
    if (input.origin === 'local') return
    record.announced = true
    this.toast.info('已提交删除，正在后台清理', {
      id: sessionDeletionToastId(input.requestId),
      description: '完成后会从所有窗口同步移除',
      duration: 8_000,
    })
  }

  /** Core 状态帧到达时调用；revision 单调，重复或迟到帧直接丢弃。 */
  status(payload: AgentSessionDeletionStatusPayload, options: DeletionStatusOptions = {}): void {
    const record = this.ensure(payload.requestId)
    if (payload.revision <= record.revision) return
    record.revision = payload.revision
    record.status = payload.status
    record.sessionId = payload.sessionId
    record.title = payload.title
    const toastId = sessionDeletionToastId(payload.requestId)

    if (payload.status === 'failed') {
      record.announced = true
      this.toast.error(`“${payload.title}”未能删除`, {
        id: toastId,
        description: payload.error || '保留了未清理的数据，请处理原因后重试。',
        duration: Infinity,
        ...(options.onRetry ? { action: { label: '重试删除', onClick: options.onRetry } } : {}),
      })
      return
    }
    if (payload.status === 'completed') {
      if (record.announced) this.toast.dismiss(toastId)
      record.announced = false
      this.prune()
    }
  }

  private ensure(requestId: string): DeletionRecord {
    const existing = this.records.get(requestId)
    if (existing) return existing
    const record: DeletionRecord = { status: 'pending', revision: -1, sessionId: '', title: '', announced: false }
    this.records.set(requestId, record)
    return record
  }

  /** 记录只用于去重与乱序合并，保留少量即可，避免长会话窗口无限增长。 */
  private prune(): void {
    if (this.records.size <= MAX_RECORDS) return
    for (const [id, record] of this.records) {
      if (this.records.size <= MAX_RECORDS / 2) return
      if (record.status === 'completed') this.records.delete(id)
    }
  }
}
