/**
 * 自动更新状态原子
 *
 * 管理应用更新状态，订阅主进程推送的更新事件。
 * 优雅降级：如果 window.electronAPI.updater 不存在（开源构建），状态保持 idle。
 */

import { atom } from 'jotai'

/** 下载进度 */
export interface DownloadProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

/** 更新状态 */
export interface UpdateStatus {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'not-available' | 'disabled' | 'error'
  version?: string
  releaseNotes?: string
  /** 开发版只能手动下载正式安装包时使用。 */
  manualUrl?: string
  progress?: DownloadProgress
  error?: string
  restartRequired?: boolean
}

/** 更新状态 atom */
export const updateStatusAtom = atom<UpdateStatus>({ status: 'idle' })

/** 两个入口共享同步门禁，IPC 返回并不代表原生安装程序已完成接管。 */
export const installUpdateAtom = atom(null, async (get, set) => {
  const current = get(updateStatusAtom)
  if (current.status !== 'downloaded' || !current.version || current.manualUrl) return
  const version = current.version
  set(updateStatusAtom, { status: 'installing', version })
  try {
    const updater = window.electronAPI.updater
    if (!updater) throw new Error('当前构建不支持应用内安装')
    await updater.quitAndInstall()
  } catch (cause) {
    const latest = get(updateStatusAtom)
    if (latest.status === 'installing' && latest.version === version) {
      set(updateStatusAtom, { status: 'error', error: cause instanceof Error ? cause.message : String(cause) })
    }
  }
})

/** 是否有可用更新（包含已下载完成） */
export const hasUpdateAtom = atom((get) => {
  const { status } = get(updateStatusAtom)
  return status === 'available' || status === 'downloading' || status === 'downloaded'
})

/** updater 是否可用 */
export const updaterAvailableAtom = atom<boolean>(() => {
  return !!window.electronAPI?.updater
})

/**
 * 初始化更新状态订阅
 *
 * 订阅主进程推送的更新状态变化事件。
 * 返回清理函数。
 */
export function initializeUpdater(
  setStatus: (status: UpdateStatus) => void,
): () => void {
  const updater = window.electronAPI?.updater
  if (!updater) {
    // updater 不可用（开源构建），直接返回空清理函数
    return () => {}
  }

  // 获取初始状态
  updater.getStatus().then(setStatus).catch(() => {
    // IPC 调用失败（updater 主进程端未注册），保持 idle
  })

  // 订阅状态变化
  const cleanup = updater.onStatusChanged(setStatus)
  return cleanup
}

/** 手动检查更新 */
export async function checkForUpdates(): Promise<void> {
  await window.electronAPI?.updater?.checkForUpdates()
}
