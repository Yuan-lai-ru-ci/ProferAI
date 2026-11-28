import type { PocketModeStatus } from '../../types/settings'

/** 移动连接服务的对外状态文案；面板与设备总览共用同一套判断。 */
export function pocketServiceLabel(status: PocketModeStatus, timedOut = false): string {
  if (!status.enabled) return '未开启'
  if (status.error || timedOut) return '服务未就绪'
  return status.running ? '可供移动端连接' : '正在启动'
}