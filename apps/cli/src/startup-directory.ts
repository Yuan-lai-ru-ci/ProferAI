import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

/** 主目录和文件系统根不是项目；其他目录按真实路径登记，不凭目录名猜身份。 */
export function startupDirectory(cwd = process.cwd()): string | undefined {
  const path = realpathSync(cwd)
  return dirname(path) === path || (existsSync(homedir()) && path === realpathSync(homedir())) ? undefined : path
}
