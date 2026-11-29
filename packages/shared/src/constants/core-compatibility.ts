/**
 * 桌面 ↔ Core 的最低兼容版本。
 *
 * 桌面依赖 Core 的会话分页、Chat 请求、资源操作等新接口；协议号仍为 1 时
 * 只能靠版本约定阻止旧 Core 被静默接入。版本提升时只改这一处。
 */
import { isVersionAtLeast, parseVersionSegments } from '../utils/model-version'

export const CORE_MIN_COMPATIBLE_VERSION = '0.1.17'

/** Core 返回的版本是否达到最低要求；缺失或非法版本一律拒绝。 */
export function isCoreVersionCompatible(version: string | undefined): boolean {
  if (typeof version !== 'string' || !version.trim()) return false
  const actual = parseVersionSegments(version.trim())
  if (actual.length === 0) return false
  return isVersionAtLeast(actual, parseVersionSegments(CORE_MIN_COMPATIBLE_VERSION))
}
