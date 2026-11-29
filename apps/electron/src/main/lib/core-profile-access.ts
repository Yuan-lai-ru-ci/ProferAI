import { CoreClientError } from './core-client'

/**
 * 配对连接的档案访问密码缓存。
 *
 * 密码只存在主进程内存，并按「目标 Core + 路由代次」隔离：切换内核或重连（代次推进）
 * 后旧的解锁自动失效，需要重新输入。绝不落盘、绝不进入渲染进程。
 */
const MAX_ENTRIES = 16
const passwords = new Map<string, string>()

function cacheKey(targetId: string, generation: number): string {
  return `${targetId}:${generation}`
}

export function cachedProfilePassword(targetId: string, generation: number): string | undefined {
  return passwords.get(cacheKey(targetId, generation))
}

export function rememberProfilePassword(targetId: string, generation: number, password: string): void {
  const key = cacheKey(targetId, generation)
  passwords.delete(key)
  if (passwords.size >= MAX_ENTRIES) passwords.delete(passwords.keys().next().value!)
  passwords.set(key, password)
}

export function forgetProfilePassword(targetId: string, generation: number): void {
  passwords.delete(cacheKey(targetId, generation))
}

/**
 * 把 Core 的档案访问错误收敛为渲染层可识别的错误。
 *
 * Electron IPC 只保留 message，状态码/错误码会丢失，因此把 Core 的错误码放进
 * message 前缀（PROFILE_ACCESS_REQUIRED / DENIED / LOCKED / NOT_CONFIGURED），
 * 由设置页据此提示输入密码或稍后重试。
 */
export function rethrowProfileAccessError(error: unknown): never {
  if (error instanceof CoreClientError) {
    const code = error.code
    if (code === 'PROFILE_ACCESS_REQUIRED' || code === 'PROFILE_ACCESS_DENIED'
      || code === 'PROFILE_ACCESS_LOCKED' || code === 'PROFILE_ACCESS_NOT_CONFIGURED') {
      throw new Error(`${code}: ${error.message}`)
    }
    // 旧 Core：领域白名单直接拒绝档案操作（403）或没有该领域操作（404），
    // 统一折成 unsupported，供界面按「升级 Core」降级展示。
    if (code === 'FORBIDDEN_DOMAIN_OPERATION' || code === 'UNSUPPORTED_DOMAIN_OPERATION') {
      throw new Error(`PROFILE_ACCESS_UNSUPPORTED: ${error.message}`)
    }
  }
  throw error
}