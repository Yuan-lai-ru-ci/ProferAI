/**
 * TUI 展示偏好持久化（主题、思考块/工具输出折叠态）。
 *
 * 存储位置：`<configDir>/tui-prefs.json`，旧终端渠道和隔离模式保留 `~/.profer-tui`，
 * 不写桌面 `settings.json`，避免两套写入者争抢同一个文件。
 * 主题初值优先读 TUI 自己的记录，其次沿用桌面 `settings.json` 的 `themeMode`，
 * 这样同一台机器上终端与窗口的明暗不会打架。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { withFileLock } from '@profer/user-memory'
import { join } from 'node:path'

export const themeNames = ['dark', 'light'] as const
export type ThemeName = typeof themeNames[number]

export type TuiPreferences = {
  theme?: ThemeName
  showThinking?: boolean
  showTools?: boolean
  selection?: { channelId: string; modelId: string }
}

const FILE = 'tui-prefs.json'

const asTheme = (value: unknown): ThemeName | undefined =>
  themeNames.find(name => name === value)

/** 读取 TUI 偏好；文件缺失或损坏都返回空对象，不打断启动。 */
export function readTuiPreferences(configDir: string): TuiPreferences {
  const path = join(configDir, FILE)
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const prefs: TuiPreferences = {}
    const theme = asTheme(raw.theme)
    if (theme) prefs.theme = theme
    const selection = raw.selection
    if (selection && typeof selection === 'object' && 'channelId' in selection && 'modelId' in selection
      && typeof selection.channelId === 'string' && typeof selection.modelId === 'string') {
      prefs.selection = { channelId: selection.channelId, modelId: selection.modelId }
    }
    if (typeof raw.showThinking === 'boolean') prefs.showThinking = raw.showThinking
    if (typeof raw.showTools === 'boolean') prefs.showTools = raw.showTools
    return prefs
  } catch {
    return {}
  }
}

/** 写入 TUI 偏好；写盘失败（只读目录等）不抛错，只是不持久化。 */
export function writeTuiPreferences(configDir: string, prefs: TuiPreferences, merge = false): void {
  try {
    const file = join(configDir, FILE)
    withFileLock(`${file}.lock`, () => {
      const next = merge ? { ...readTuiPreferences(configDir), ...prefs } : prefs
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 })
      renameSync(temp, file)
    })
  } catch { /* 偏好不是关键路径，不打断会话 */ }
}

/** 初始主题：TUI 偏好优先，其次桌面 settings.json 的 themeMode（deep/special 归为深色）。 */
export function initialTheme(configDir: string): ThemeName | undefined {
  const own = readTuiPreferences(configDir).theme
  if (own) return own
  try {
    const settingsPath = join(configDir, 'settings.json')
    if (!existsSync(settingsPath)) return undefined
    const mode = (JSON.parse(readFileSync(settingsPath, 'utf8')) as { themeMode?: unknown }).themeMode
    if (mode === 'dark' || mode === 'special') return 'dark'
    if (mode === 'light' || mode === 'system') return 'light'
  } catch { /* 桌面设置不可读时用默认调色板 */ }
  return undefined
}
