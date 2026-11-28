import { atom } from 'jotai'
import type { PocketModeStatus } from '../../types/settings'

/** 移动连接服务的最新状态；设置面板与设备总览共用，避免卡片状态落后于面板操作。 */
export const pocketModeStatusAtom = atom<PocketModeStatus | null>(null)

export interface PocketPairedDevice {
  id: string
  name: string
  createdAt: number
}

/** 当前已配对的 Pocket 设备快照；由配对面板读取后同步给设备总览。 */
export const pocketPairedDevicesAtom = atom<PocketPairedDevice[] | null>(null)