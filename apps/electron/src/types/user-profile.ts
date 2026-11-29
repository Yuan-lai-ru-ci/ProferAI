/**
 * 用户档案类型
 *
 * 用户名、头像、IPC 通道等定义。
 */

/** 默认用户头像 emoji */
export const DEFAULT_USER_AVATAR = '🧑‍💻'

/** 默认用户名 */
export const DEFAULT_USER_NAME = '用户'

/** 用户档案 */
export interface UserProfile {
  /** 用户名 */
  userName: string
  /** 头像（emoji 字符串 或 data:image/* base64 URL） */
  avatar: string
}

/** 用户档案 IPC 通道 */
export const USER_PROFILE_IPC_CHANNELS = {
  GET: 'user-profile:get',
  UPDATE: 'user-profile:update',
  /** 档案访问密码状态（owner 可管理；配对连接只报告是否支持） */
  GET_ACCESS_STATE: 'user-profile:get-access-state',
  /** 设置/清除档案访问密码（仅 owner 连接） */
  SET_ACCESS_PASSWORD: 'user-profile:set-access-password',
  /** 配对连接用密码解锁用户档案 */
  UNLOCK: 'user-profile:unlock',
} as const

/** 档案访问密码状态 */
export interface ProfileAccessState {
  configured: boolean
  updatedAt?: number
}

/** 当前连接对档案访问密码的支持情况 */
export interface ProfileAccessSupport extends ProfileAccessState {
  supported: boolean
  /**
   * legacy：桌面自有档案无需密码；
   * restricted：配对连接可以解锁，但不能管理密码；
   * unsupported：该 Core 版本没有档案密码接口（需升级 Core）。
   */
  reason?: 'legacy' | 'restricted' | 'unsupported'
}
