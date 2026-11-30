import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 用户档案访问密码。
 *
 * 档案（user-profile.json）默认只有 owner 连接可读写；配对连接在 Core 设置过访问密码后，
 * 每次档案请求都必须带上正确密码（详见 server.ts 的域操作门禁）。密码只以 scrypt 派生值
 * 落盘，不保存明文；文件损坏按「未配置」处理——门禁随后仍会拒绝配对访问，不会静默开放。
 */
export interface ProfileAccessState {
  configured: boolean
  updatedAt?: number
}

export interface CoreProfileAccess {
  state(): ProfileAccessState
  configured(): boolean
  /** `null` 表示清除密码；返回设置后的状态。 */
  setPassword(password: string | null): ProfileAccessState
  verify(password: string): boolean
}

interface StoredProfileAccess {
  version: 1
  salt: string
  hash: string
  updatedAt: number
}

const PASSWORD_FILE = 'profile-access.json'
const MIN_PASSWORD_CHARS = 6
const MAX_PASSWORD_CHARS = 200
const SCRYPT_KEY_BYTES = 64
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const

export function validateProfileAccessPassword(password: unknown): string {
  if (typeof password !== 'string') throw new Error(`档案访问密码需为 ${MIN_PASSWORD_CHARS}-${MAX_PASSWORD_CHARS} 个字符`)
  // 跨平台一致性：macOS 输入法可能产生 NFD，Windows/Linux 多为 NFC；按 NFC 比对，
  // 同一视觉密码在不同系统上不会因 Unicode 组合形式不同而验证失败。
  const normalized = password.normalize('NFC')
  if (normalized.length < MIN_PASSWORD_CHARS || normalized.length > MAX_PASSWORD_CHARS || normalized.includes('\0')) {
    throw new Error(`档案访问密码需为 ${MIN_PASSWORD_CHARS}-${MAX_PASSWORD_CHARS} 个字符`)
  }
  return normalized
}

function deriveKey(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, SCRYPT_KEY_BYTES, SCRYPT_OPTIONS)
}

export function createCoreProfileAccess(configDir: string): CoreProfileAccess {
  const path = join(configDir, PASSWORD_FILE)
  const readStored = (): StoredProfileAccess | null => {
    if (!existsSync(path)) return null
    try {
      // 与 core-connection.json 同口径：拒绝符号链接与组/其他可读写，异常按未配置处理。
      // 写入侧已是 0600，这里防的是被替换/拷贝后的宽松权限。
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('档案访问配置权限无效')
      const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredProfileAccess>
      if (value.version !== 1 || typeof value.salt !== 'string' || typeof value.hash !== 'string'
        || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) throw new Error('档案访问配置结构无效')
      return value as StoredProfileAccess
    } catch (error) {
      // 损坏时不把档案当成「无密码」开放：configured 返回 false 只用于身份能力，
      // 配对门禁仍按未配置拒绝访问；owner 可以重新设置覆盖。
      console.warn('[Core] 档案访问密码文件损坏，按未配置处理:', error instanceof Error ? error.message : error)
      return null
    }
  }
  const state = (): ProfileAccessState => {
    const stored = readStored()
    return stored ? { configured: true, updatedAt: stored.updatedAt } : { configured: false }
  }
  return {
    state,
    configured: () => readStored() !== null,
    setPassword(password: string | null): ProfileAccessState {
      if (password === null) {
        rmSync(path, { force: true })
        return { configured: false }
      }
      const validated = validateProfileAccessPassword(password)
      const salt = randomBytes(32)
      const stored: StoredProfileAccess = {
        version: 1,
        salt: salt.toString('base64'),
        hash: deriveKey(validated, salt).toString('base64'),
        updatedAt: Date.now(),
      }
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`
      writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, path)
      return { configured: true, updatedAt: stored.updatedAt }
    },
    verify(password: string): boolean {
      const stored = readStored()
      if (!stored) return false
      if (typeof password !== 'string' || password.length > MAX_PASSWORD_CHARS * 2 || password.includes('\0')) return false
      const normalized = password.normalize('NFC')
      if (normalized.length > MAX_PASSWORD_CHARS) return false
      let salt: Buffer
      let expected: Buffer
      try {
        salt = Buffer.from(stored.salt, 'base64')
        expected = Buffer.from(stored.hash, 'base64')
      } catch {
        return false
      }
      if (salt.length === 0 || expected.length !== SCRYPT_KEY_BYTES) return false
      const actual = deriveKey(normalized, salt)
      return timingSafeEqual(actual, expected)
    },
  }
}