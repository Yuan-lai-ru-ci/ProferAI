/**
 * 会话存储路径解析（electron-free）。
 *
 * 配置目录解析已下沉到 `@profer/user-memory`，与画像 / 全局记忆共用同一份实现。
 * 这样 CLI 和 GUI 对「配置根在哪」只有一个答案，不会再出现 CLI 不认
 * `PROFER_CONFIG_DIR` 而主进程认的历史漂移。
 *
 * 目录布局（与主进程 config-paths.ts 保持一致）：
 *   <configDir>/agent-sessions.json         会话索引
 *   <configDir>/agent-sessions/<id>.jsonl   单会话消息
 *   <configDir>/user-profile.json           用户名 / 头像
 *   <configDir>/global-memory/              用户画像与全局记忆
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveConfigDir } from '@profer/user-memory'
import type { ConfigDirOptions } from '@profer/user-memory'

export type PathOptions = ConfigDirOptions

export { resolveConfigDir }

/** 编辑器和登录命令的独立会话根：不隐式占用桌面 ~/.profer。 */
export function standaloneConfigDir(opts: PathOptions): string {
  return hasExplicitChannelRoot(opts) ? resolveConfigDir(opts) : join(homedir(), '.profer-tui')
}

/** 渠道与偏好是否被调用方显式钉在同一根（--config-dir / PROFER_CONFIG_DIR / --dev 开发根）。 */
function hasExplicitChannelRoot(opts: PathOptions): boolean {
  if (opts.configDir?.trim()) return true
  if (process.env.PROFER_CONFIG_DIR?.trim()) return true
  return opts.dev === true || process.env.PROFER_DEV === '1' || process.env.PROMA_DEV === '1'
}

/**
 * 给定配置根时，CLI 渠道与偏好到底放哪。
 *
 * 只有裸 CLI 的桌面默认根（~/.profer）才可能借用旧独立目录：
 *   - 该根已存在 channels.enc.json → 用它（渠道已统一到桌面布局）；
 *   - 否则统一到 ~/.profer-tui（渠道偏好统一在这里，不迁移密钥）。
 * 任何显式根（--config-dir / PROFER_CONFIG_DIR / --dev）完全隔离，只认该根。
 *
 * @param root 会话根（resolveConfigDir 的结果）。
 * @param opts 原始路径选项，用于分辨根是不是显式指定的。
 * @param home 家目录，仅供测试注入（默认 homedir()）。
 */
export function cliChannelDirFor(root: string, opts: PathOptions, home: string = homedir()): string {
  if (root !== join(home, '.profer')) return root
  if (hasExplicitChannelRoot(opts)) return root
  return existsSync(join(root, 'channels.enc.json')) ? root : join(home, '.profer-tui')
}

/** CLI 渠道与偏好目录：TUI、ACP 与 auth login 共用这一份判定。 */
export function cliChannelDir(opts: PathOptions, home: string = homedir()): string {
  return cliChannelDirFor(resolveConfigDir(opts), opts, home)
}

export function getSessionsIndexPath(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-sessions.json')
}

export function getSessionsDir(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-sessions')
}

export function getSessionMessagesPath(id: string, opts: PathOptions = {}): string {
  return join(getSessionsDir(opts), `${id}.jsonl`)
}
