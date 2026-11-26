import { readUserProfile, writeUserProfile, type UserProfile } from '../../../packages/user-memory/src/index'
import type { CoreResourceOperationContext } from './resource-paths'

export const CORE_USER_PROFILE_OPERATIONS = ['getUserProfile', 'updateUserProfile'] as const
const MAX_AVATAR_CHARS = 4_000_000
const MAX_USER_NAME_CHARS = 100

/**
 * 用户档案：与 `@profer/user-memory`（桌面、CLI 共用）读写同一份
 * `<configDir>/user-profile.json`，这里只补领域参数的严格校验。
 */
export function executeCoreUserProfileOperation(context: CoreResourceOperationContext, operation: string, args: unknown[]): unknown {
  const configDir = context.config.configDir
  switch (operation) {
    case 'getUserProfile': return readUserProfile(configDir) satisfies UserProfile
    case 'updateUserProfile': {
      const input = args[0]
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_DOMAIN_REQUEST:用户档案更新参数无效')
      const fields = input as Record<string, unknown>
      if (Object.keys(fields).some(key => key !== 'userName' && key !== 'avatar')) throw new Error('INVALID_DOMAIN_REQUEST:未知的用户档案字段')
      const patch: Partial<UserProfile> = {}
      if ('userName' in fields) {
        if (typeof fields.userName !== 'string' || !fields.userName.trim() || fields.userName.length > MAX_USER_NAME_CHARS) {
          throw new Error('INVALID_DOMAIN_REQUEST:用户名无效')
        }
        patch.userName = fields.userName.trim()
      }
      if ('avatar' in fields) {
        if (typeof fields.avatar !== 'string' || fields.avatar.length > MAX_AVATAR_CHARS) throw new Error('INVALID_DOMAIN_REQUEST:头像无效')
        patch.avatar = fields.avatar
      }
      if (!Object.keys(patch).length) throw new Error('INVALID_DOMAIN_REQUEST:没有可更新的用户档案字段')
      return writeUserProfile(configDir, patch) satisfies UserProfile
    }
    default: throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
  }
}
