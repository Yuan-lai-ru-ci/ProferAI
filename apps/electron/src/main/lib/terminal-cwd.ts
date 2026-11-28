/**
 * 终端工作目录解析。
 *
 * 会话目录可能已被移动或删除（远端 Core、用户手动删除、worktree 回收），
 * 此时不要把失效路径交给 PTY —— node-pty 会直接抛 posix_spawnp 类错误，
 * 用户只能看到「终端打不开」。回落到 home 至少保证终端可用。
 */

import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'

/** 目录有效则原样返回，否则回落到 fallback（默认 home）。 */
export function resolveTerminalCwd(cwd: string | undefined, fallback = homedir()): string {
  return isDirectory(cwd) ? cwd : fallback
}

function isDirectory(path: string | undefined): path is string {
  if (!path || !existsSync(path)) return false
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}