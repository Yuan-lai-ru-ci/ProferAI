const CENTER_TAB_GROUP_PAUSE_NOTICE = '[Profer][功能暂停] 中栏标签向下拖拽创建中栏左右分栏已临时停用；原实现保留，见 apps/electron/src/renderer/components/tabs/TabBar.tsx 的 handleGroupTabDrag。'

export interface ViteNoticeLogger {
  warn(message: string): void
  info(message: string): void
}

/** renderer 的 Vite 开发和构建生命周期各提示一次；typecheck / monorepo 编排不触发。 */
export function emitCenterTabGroupPauseNotice(command: 'serve' | 'build', logger: ViteNoticeLogger): void {
  const log = command === 'serve' ? logger.info : logger.warn
  log(CENTER_TAB_GROUP_PAUSE_NOTICE)
}
