/**
 * UpdateDialog - 自动更新弹窗
 *
 * 更新流程：
 * 1. 发现新版本 → 显示版本信息和 release notes
 * 2. 下载中 → 显示进度条
 * 3. 下载完成 → 确认重启后显示准备状态，允许关闭
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@profer/ui/primitives/alert-dialog'
import { UpdatePreparation } from './UpdatePreparation'
import { installUpdateAtom, updateStatusAtom } from '@/atoms/updater'

export function UpdateDialog(): React.ReactElement | null {
  const updateStatus = useAtomValue(updateStatusAtom)
  const installUpdate = useSetAtom(installUpdateAtom)
  const [open, setOpen] = React.useState(false)
  const [notes, setNotes] = React.useState<string | null>(null)
  const [dialogVersion, setDialogVersion] = React.useState<string | null>(null)
  const shownVersionRef = React.useRef<string | null>(null)
  const postponedDownloadedVersionRef = React.useRef<string | null>(null)

  const previousStatus = React.useRef(updateStatus.status)
  React.useEffect(() => {
    if (!open && previousStatus.current === 'installing' && updateStatus.status === 'error') {
      toast.error(updateStatus.restartRequired ? '更新失败' : '更新失败，请在「设置 → 关于」中重新检查更新', { description: updateStatus.error })
    }
    previousStatus.current = updateStatus.status
  }, [open, updateStatus.status, updateStatus.error, updateStatus.restartRequired])

  // 从本地内置 CHANGELOG 获取指定版本的更新内容
  const fetchNotes = React.useCallback((version: string) => {
    window.electronAPI.updater
      ?.getChangelog()
      .then((entries) => {
        const match = entries.find((e) => e.version === version)
        setNotes(match?.notes || null)
      })
      .catch((err) => {
        console.error('[更新弹窗] 获取本地更新日志失败:', err)
        setNotes(null)
      })
  }, [])

  React.useEffect(() => {
    // 检查与下载已经解耦：主进程发现新版本后会立刻转入 downloading，两帧可能合并成
    // 一次渲染，只等 available 会让弹窗彻底不出现。downloading 带版本时同样视为首次发现。
    if (
      (updateStatus.status === 'available' || updateStatus.status === 'downloading') &&
      !updateStatus.manualUrl &&
      updateStatus.version &&
      shownVersionRef.current !== updateStatus.version
    ) {
      const version = updateStatus.version
      shownVersionRef.current = version
      postponedDownloadedVersionRef.current = null
      setDialogVersion(version)
      setNotes(null)

      fetchNotes(version)

      setOpen(true)
    }

    // 下载完成时如果弹窗已关闭，首次提醒用户；用户点过「稍后重启」后不再循环弹出。
    if (
      updateStatus.status === 'downloaded' &&
      !updateStatus.manualUrl &&
      updateStatus.version &&
      !open &&
      postponedDownloadedVersionRef.current !== updateStatus.version
    ) {
      if (dialogVersion !== updateStatus.version) {
        setDialogVersion(updateStatus.version)
        setNotes(null)
        fetchNotes(updateStatus.version)
      }
      setOpen(true)
    }
  }, [updateStatus.status, updateStatus.version, updateStatus.manualUrl, open, dialogVersion, fetchNotes])

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen && updateStatus.status === 'downloaded' && dialogVersion) {
      postponedDownloadedVersionRef.current = dialogVersion
    }
    setOpen(nextOpen)
  }

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  if (!dialogVersion || updateStatus.manualUrl) return null

  const isDownloading = updateStatus.status === 'downloading'
  const isDownloaded = updateStatus.status === 'downloaded'

  if (updateStatus.status === 'installing' || updateStatus.status === 'error') {
    const failed = updateStatus.status === 'error'
    return (
      <AlertDialog open={open} onOpenChange={handleOpenChange}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{failed ? '更新失败' : `Profer v${updateStatus.version}`}</AlertDialogTitle>
            <AlertDialogDescription>
              {failed ? (
                <span role="alert" className="break-words text-destructive">
                  {updateStatus.error}{!updateStatus.restartRequired && ' 请在「设置 → 关于」中重新检查更新。'}
                </span>
              ) : <UpdatePreparation />}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{failed ? '关闭' : '后台继续'}</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent className="max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isDownloaded ? '更新已就绪' : isDownloading ? '正在下载更新' : '发现新版本'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isDownloaded
              ? `v${dialogVersion} 已下载完成，重启应用即可完成更新。`
              : isDownloading
                ? `正在下载 v${dialogVersion}...`
                : `v${dialogVersion} 已发布，正在后台下载更新。`}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {/* 下载进度 */}
        {isDownloading && updateStatus.progress && (
          <div className="space-y-2">
            <div className="h-2 w-full rounded-full bg-secondary overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-300"
                style={{ width: `${updateStatus.progress.percent}%` }}
              />
            </div>
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{formatBytes(updateStatus.progress.transferred)} / {formatBytes(updateStatus.progress.total)}</span>
              <span>{formatBytes(updateStatus.progress.bytesPerSecond)}/s</span>
            </div>
          </div>
        )}

        {/* 更新内容（仅在非下载阶段显示） */}
        {!isDownloading && (notes || updateStatus.releaseNotes) && (
          <div className="max-h-64 overflow-y-auto rounded-md border border-surface-border/70 p-3 prose prose-theme max-w-none text-xs prose-p:my-1.5 prose-p:leading-[1.6] prose-li:leading-[1.6] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
            <Markdown remarkPlugins={[remarkGfm]}>
              {notes || updateStatus.releaseNotes || ''}
            </Markdown>
          </div>
        )}

        <AlertDialogFooter>
          {isDownloaded ? (
            <>
              <AlertDialogCancel>稍后重启</AlertDialogCancel>
              <AlertDialogAction onClick={(event) => {
                event.preventDefault()
                void installUpdate()
              }}>
                <RotateCw className="h-4 w-4 mr-1.5" />
                立即重启更新
              </AlertDialogAction>
            </>
          ) : (
            <AlertDialogCancel>
              {isDownloading ? '后台下载' : '知道了'}
            </AlertDialogCancel>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
