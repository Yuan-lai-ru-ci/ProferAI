/**
 * 用户档案 IPC 注册。
 *
 * 档案文件（`<configDir>/user-profile.json`）属于数据归属方：Core 接管时读写
 * Core 的配置目录，未接管时保持桌面本机实现。注册顺序与原先一致：
 * 由 registerIpcHandlers 在用户档案段原位置调用 registerUserProfileIpc()。
 */
import type { UserProfile } from '../../types'
import { USER_PROFILE_IPC_CHANNELS } from '../../types'
import { registerCoreDomainHandler } from './core-domain-routing'
import { getUserProfile, updateUserProfile } from './user-profile-service'

export function registerUserProfileIpc(): void {
  // 获取用户档案
  registerCoreDomainHandler(
    USER_PROFILE_IPC_CHANNELS.GET,
    async (): Promise<UserProfile> => {
      return getUserProfile()
    }
  )

  // 更新用户档案
  registerCoreDomainHandler(
    USER_PROFILE_IPC_CHANNELS.UPDATE,
    async (_, updates: Partial<UserProfile>): Promise<UserProfile> => {
      return updateUserProfile(updates)
    }
  )
}
