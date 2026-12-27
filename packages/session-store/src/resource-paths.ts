import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'

export function resourceObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置资源参数必须为对象')
  return value as Record<string, unknown>
}
export function resourceText(value: unknown, max = 256): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error('配置资源字符串参数无效')
  return value
}
/** 每一级都检查，包括悬空软链；不以existsSync作为安全检查。 */
export function assertResourcePath(path: string): string {
  const target = resolve(path)
  let cursor = parse(target).root
  for (const part of target.slice(cursor.length).split(sep)) {
    cursor = join(cursor, part)
    try { if (lstatSync(cursor).isSymbolicLink() && !(process.platform === 'darwin' && ['/var','/tmp','/etc'].includes(cursor) && realpathSync(cursor) === `/private${cursor}`)) throw new Error(`配置资源不允许软链：${cursor}`) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return target
}
export function readResourceObject(path: string): Record<string, unknown> | undefined {
  assertResourcePath(path)
  if (!existsSync(path)) return undefined
  return resourceObject(JSON.parse(readFileSync(path, 'utf8')))
}
