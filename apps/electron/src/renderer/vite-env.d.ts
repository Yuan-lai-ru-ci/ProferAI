/// <reference types="vite/client" />

/**
 * 发行版常量：由 `vite.config.ts` 的 define 注入。
 * oss = 开源版（缺省），commercial = 商业版（`vite build --mode commercial`）。
 */
declare const __PROFER_BUILD_TARGET__: 'oss' | 'commercial'

// CSS 模块类型声明
declare module '*.css' {
  const content: Record<string, string>
  export default content
}

// 音频资源类型声明
declare module '*.wav' {
  const src: string
  export default src
}

declare module '*.mp3' {
  const src: string
  export default src
}

type UpdateStatus = import('./atoms/updater').UpdateStatus

/** 更新 API */
interface UpdaterAPI {
  checkForUpdates: () => Promise<void>
  getStatus: () => Promise<UpdateStatus>
  onStatusChanged: (callback: (status: UpdateStatus) => void) => () => void
  quitAndInstall: () => Promise<void>
  getChangelog: () => Promise<import('@profer/shared').ChangelogEntry[]>
}

// 附件临时 base64 缓存（用于发送前暂存数据）
interface Window {
  __pendingAttachmentData?: Map<string, string>
  __pendingAgentFileData?: Map<string, string>
}
