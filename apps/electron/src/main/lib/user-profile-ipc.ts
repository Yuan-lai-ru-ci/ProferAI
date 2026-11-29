/**
 * 用户档案 IPC 注册。
 *
 * 档案文件（`<configDir>/user-profile.json`）属于数据归属方：Core 接管时读写
 * Core 的配置目录，未接管时保持桌面本机实现。注册顺序与原先一致：
 * 由 registerIpcHandlers 在用户档案段原位置调用 registerUserProfileIpc()。
 *
 * 配对连接在 Core 设置过「档案访问密码」后，必须先在设置页解锁：
 * - UNLOCK 用密码换取档案，并把密码只缓存在主进程内存（按目标+代次隔离）；
 * - 之后 GET / UPDATE 由领域路由自动附带缓存密码；
 * - 密码设置/清除与状态查询仅 owner 连接可用。
 */
import type { UserProfile } from '../../types'
import { USER_PROFILE_IPC_CHANNELS } from '../../types'
import { ipcMain } from 'electron'
import { captureCoreDomainRoute, registerCoreDomainHandler } from './core-domain-routing'
import { CoreClientError } from './core-client'
import { rememberProfilePassword, rethrowProfileAccessError } from './core-profile-access'
import { getUserProfile, updateUserProfile } from './user-profile-service'

function ownerOnlyProfileError(error: unknown): never {
  if (error instanceof CoreClientError && error.status === 403) {
    throw new Error('仅 Core owner 连接可管理用户档案访问密码；当前连接未获授权')
  }
  if (error instanceof CoreClientError && error.status === 404) {
    throw new Error('当前 Core 版本不支持用户档案访问密码；请先升级 Core')
  }
  throw error
}

export function registerUserProfileIpc(): void {
  // 获取用户档案（配对连接自动附带已解锁的访问密码）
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

  // 档案访问密码状态（owner 可管理；配对连接只报告是否支持）
  ipcMain.handle(USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE, async (_event, ...raw: unknown[]) => {
    const route = captureCoreDomainRoute(raw)
    if (!route) return { supported: false as const, configured: false, reason: 'legacy' as const }
    try {
      const state = await route.client.getProfileAccessState()
      route.assertCurrent()
      return {
        supported: state.owner === true,
        configured: state.configured,
        ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
        ...(state.owner ? {} : { reason: 'restricted' as const }),
      }
    } catch (error) {
      if (error instanceof CoreClientError && (error.status === 403 || error.status === 404)) {
        // 新 Core 对配对方开放 GET 状态；403（旧配对策略拒绝）与 404（旧 owner 无此路由）
        // 都说明对端版本还没有档案密码能力，按 unsupported 降级，不能猜「已设置」。
        return { supported: false as const, configured: false, reason: 'unsupported' as const }
      }
      throw error
    }
  })

  // 设置/清除档案访问密码（仅 owner）
  ipcMain.handle(USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD, async (_event, password: unknown, ...raw: unknown[]) => {
    if (password !== null && (typeof password !== 'string' || !password)) throw new Error('档案访问密码无效')
    const route = captureCoreDomainRoute(raw)
    if (!route) throw new Error('当前模式未接入 Core，不支持档案访问密码')
    try {
      const state = await route.client.setProfileAccessPassword(password as string | null)
      route.assertCurrent()
      return state
    } catch (error) {
      ownerOnlyProfileError(error)
    }
  })

  // 用访问密码解锁配对连接的用户档案；成功后主进程记住密码供后续读写复用。
  ipcMain.handle(USER_PROFILE_IPC_CHANNELS.UNLOCK, async (_event, password: unknown, ...raw: unknown[]) => {
    if (typeof password !== 'string' || !password.trim()) throw new Error('请输入用户档案访问密码')
    const route = captureCoreDomainRoute(raw)
    if (!route) throw new Error('当前模式不需要档案访问密码')
    // 能力列表在 owner 设置密码前可能还是旧的；是否放行由 Core 按密码权威判定。
    try {
      const profile = await route.client.domainOperation<UserProfile>('getUserProfile', [], route.assertCurrent, password)
      route.assertCurrent()
      rememberProfilePassword(route.targetId, route.generation, password)
      return profile
    } catch (error) {
      rethrowProfileAccessError(error)
    }
  })
}