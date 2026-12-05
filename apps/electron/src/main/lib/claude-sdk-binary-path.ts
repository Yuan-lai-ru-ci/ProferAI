/**
 * Claude Agent SDK 平台二进制路径（纯函数，便于单测）。
 *
 * 打包后 Electron 与 Core 共用同一份 Claude native binary：
 * Core 运行目录固定为 `<Resources>/bin`，平台包位于其 node_modules 下。
 * Electron 侧不得再单独打包一份平台二进制。
 */
import { posix, win32 } from 'node:path'

export interface CoreBundledClaudeCliPathOptions {
  resourcesPath: string
  platform?: NodeJS.Platform
  arch?: string
}

export function resolveCoreBundledClaudeCliPath(options: CoreBundledClaudeCliPathOptions): string {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const binaryName = platform === 'win32' ? 'claude.exe' : 'claude'
  const { join } = platform === 'win32' ? win32 : posix
  return join(
    options.resourcesPath,
    'bin',
    'node_modules',
    '@anthropic-ai',
    `claude-agent-sdk-${platform}-${arch}`,
    binaryName,
  )
}
