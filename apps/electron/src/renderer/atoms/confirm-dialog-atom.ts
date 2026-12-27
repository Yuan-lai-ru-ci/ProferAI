/**
 * confirm-dialog-atom — 全局异步确认对话框状态（Jotai 驱动）
 *
 * 用于替代原生阻塞的 window.confirm，统一走 @profer/ui/primitives/confirm-dialog。
 * 由 main.tsx 挂载的 <GlobalConfirmDialog /> 注册调度器，支持在组件与 Hook 内直接 await。
 */
import { atom } from 'jotai'

export interface ConfirmActionOptions {
  title: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'destructive' | 'default'
}

export interface PendingConfirmRequest extends ConfirmActionOptions {
  id: number
  resolve: (confirmed: boolean) => void
}

export const confirmDialogQueueAtom = atom<PendingConfirmRequest[]>([])

let nextRequestId = 1
let enqueueFn: ((request: PendingConfirmRequest) => void) | null = null

export function registerConfirmDialogEnqueuer(
  enqueuer: ((request: PendingConfirmRequest) => void) | null,
): void {
  enqueueFn = enqueuer
}

/** 弹出应用内确认对话框并等待用户决策；取消或卸载时返回 false。 */
export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  if (!enqueueFn) {
    console.warn('[confirmAction] GlobalConfirmDialog 尚未挂载，默认取消操作:', options.title)
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    enqueueFn?.({
      ...options,
      id: nextRequestId++,
      resolve,
    })
  })
}
