import * as React from 'react'
import { useAtom } from 'jotai'
import { ConfirmDialog } from '@profer/ui/primitives/confirm-dialog'
import { confirmDialogQueueAtom, registerConfirmDialogEnqueuer } from '@/atoms/confirm-dialog-atom'

/** 全局确认弹窗宿主：按 FIFO 消费 confirmAction 请求，统一视觉与键盘行为。 */
export function GlobalConfirmDialog(): React.ReactElement | null {
  const [queue, setQueue] = useAtom(confirmDialogQueueAtom)
  const settledIdRef = React.useRef<number | null>(null)

  React.useEffect(() => {
    registerConfirmDialogEnqueuer((request) => {
      setQueue((prev) => [...prev, request])
    })
    return () => {
      registerConfirmDialogEnqueuer(null)
      setQueue((prev) => {
        for (const item of prev) item.resolve(false)
        return []
      })
    }
  }, [setQueue])

  const current = queue[0] ?? null

  const settleCurrent = React.useCallback((confirmed: boolean): void => {
    if (!current || settledIdRef.current === current.id) return
    settledIdRef.current = current.id
    current.resolve(confirmed)
    setQueue((prev) => prev.filter((item) => item.id !== current.id))
  }, [current, setQueue])

  if (!current) return null

  return (
    <ConfirmDialog
      open
      title={current.title}
      description={current.description}
      confirmLabel={current.confirmLabel}
      cancelLabel={current.cancelLabel}
      variant={current.variant}
      onConfirm={() => settleCurrent(true)}
      onOpenChange={(open) => {
        if (!open) settleCurrent(false)
      }}
    />
  )
}
