/**
 * 会话索引损坏时的修复入口。
 *
 * 索引损坏不再把整个应用打成“无内核连接”：列表降级为空，这里提供两条恢复路径——
 * 从同目录备份恢复（保留项目归属/归档等元数据），或从 agent-sessions/*.jsonl 重建
 * （消息完整，索引元数据丢失）。
 */
import * as React from 'react'
import { AlertTriangle, DatabaseBackup, RefreshCw } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@profer/ui/primitives/dialog'
import type { SessionIndexRepairInput, SessionIndexStatus } from '@profer/shared'

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

function formatTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

export interface SessionIndexRepairPanelProps {
  status: SessionIndexStatus
  selected?: string
  busy: 'restore' | 'rebuild' | null
  error: string | null
  onSelect: (path: string) => void
  onRestore: () => void
  onRebuild: () => void
  onClose: () => void
}

/** 纯展示面板：Dialog 与测试共用，不持有 IPC/弹层状态。 */
export function SessionIndexRepairPanel({
  status,
  selected,
  busy,
  error,
  onSelect,
  onRestore,
  onRebuild,
  onClose,
}: SessionIndexRepairPanelProps): React.ReactElement {
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 text-amber-500" />
          会话索引损坏
        </DialogTitle>
        <DialogDescription>
          索引文件无法读取，应用已阻止写入以保护历史数据。会话消息仍保存在本机，
          可以从备份恢复，或从消息文件重建索引。
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 text-sm">
        <div className="rounded-md bg-muted/50 p-2 font-mono text-xs break-all">{status.path}</div>
        {status.error && <div className="text-xs text-muted-foreground">{status.error}</div>}

        <div>
          <div className="mb-2 font-medium">可用备份</div>
          {status.backups.length === 0 ? (
            <div className="text-xs text-muted-foreground">没有找到备份，请使用“从消息文件重建”。</div>
          ) : (
            <div className="max-h-56 space-y-1 overflow-auto">
              {status.backups.map((backup) => {
                const usable = backup.sessions !== null
                return (
                  <label
                    key={backup.path}
                    className={`flex items-start gap-2 rounded-md border p-2 ${
                      usable ? 'cursor-pointer hover:bg-muted/50' : 'opacity-60'
                    }`}
                  >
                    <input
                      type="radio"
                      className="mt-1"
                      name="session-index-backup"
                      checked={selected === backup.path}
                      disabled={!usable}
                      onChange={() => onSelect(backup.path)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-xs">{fileName(backup.path)}</span>
                      <span className="block text-xs text-muted-foreground">
                        {formatTime(backup.mtimeMs)} · {formatBytes(backup.size)} ·{' '}
                        {usable ? `${backup.sessions} 个会话` : '无法解析'}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>

        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-muted-foreground">
          “从消息文件重建”会保留所有 jsonl 消息，但项目归属、归档、置顶等索引元数据会丢失。
        </div>

        {error && <div className="text-xs text-destructive">{error}</div>}
      </div>

      <DialogFooter className="gap-2">
        <Button variant="outline" onClick={onClose} disabled={busy !== null}>
          稍后处理
        </Button>
        <Button variant="secondary" onClick={onRebuild} disabled={busy !== null}>
          {busy === 'rebuild'
            ? <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
            : <DatabaseBackup className="mr-2 h-4 w-4" />}
          从消息文件重建
        </Button>
        <Button onClick={onRestore} disabled={busy !== null || !selected}>
          {busy === 'restore' && <RefreshCw className="mr-2 h-4 w-4 animate-spin" />}
          从备份恢复
        </Button>
      </DialogFooter>
    </>
  )
}

export function SessionIndexRepairDialog({
  open,
  onOpenChange,
  status,
  onRepaired,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: SessionIndexStatus
  onRepaired: () => void
}): React.ReactElement {
  const firstUsable = status.backups.find((backup) => backup.sessions !== null)?.path
  const [selected, setSelected] = React.useState<string | undefined>(firstUsable)
  const [busy, setBusy] = React.useState<'restore' | 'rebuild' | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!selected && firstUsable) setSelected(firstUsable)
  }, [firstUsable, selected])

  const run = async (strategy: 'restore-backup' | 'rebuild-from-jsonl'): Promise<void> => {
    setBusy(strategy === 'restore-backup' ? 'restore' : 'rebuild')
    setError(null)
    try {
      const input: SessionIndexRepairInput = strategy === 'restore-backup'
        ? { strategy, backupPath: selected }
        : { strategy }
      await window.electronAPI.repairSessionIndex(input)
      onRepaired()
    } catch (repairError) {
      setError(repairError instanceof Error ? repairError.message : String(repairError))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <SessionIndexRepairPanel
          status={status}
          selected={selected}
          busy={busy}
          error={error}
          onSelect={setSelected}
          onRestore={() => void run('restore-backup')}
          onRebuild={() => void run('rebuild-from-jsonl')}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

/** 启动时检查索引状态；损坏则打开修复对话框，并保留一个随时可点的修复入口。 */
export function SessionIndexGuard(): React.ReactElement | null {
  const [status, setStatus] = React.useState<SessionIndexStatus | null>(null)
  const [open, setOpen] = React.useState(false)

  React.useEffect(() => {
    let active = true
    void window.electronAPI.getSessionIndexStatus()
      .then((next) => {
        if (!active) return
        if (next.status === 'corrupted') {
          setStatus(next)
          setOpen(true)
        }
      })
      .catch((error) => console.error('[会话索引] 读取状态失败:', error))
    return () => { active = false }
  }, [])

  if (!status) return null
  return (
    <>
      <SessionIndexRepairDialog
        open={open}
        onOpenChange={setOpen}
        status={status}
        onRepaired={() => window.location.reload()}
      />
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full border border-amber-500/40 bg-background px-4 py-2 text-sm shadow-lg hover:bg-muted"
        >
          <AlertTriangle className="h-4 w-4 text-amber-500" />
          会话索引损坏，点击修复
        </button>
      )}
    </>
  )
}
