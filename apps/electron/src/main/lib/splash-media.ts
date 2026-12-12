import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 开屏动效资源：splash 页面本身是 data:text/html，无法引用 file:// 视频，
 * 所以在主进程读出后以 data URL 内联。
 */
export interface SplashMedia {
  /** 透明通道的 VP9 循环视频（字标 + 玻璃），叠在暖纸底上 */
  video: string
  /** 减少动态效果时的静态首帧 */
  still: string
}

/**
 * 从 `dir` 读取一套主题的开屏资源（`{theme}.webm` / `{theme}.png`）。
 *
 * 资源缺失不能让开屏崩掉：返回 null，调用方回退到纯 CSS 字标。
 */
export function readSplashMedia(dir: string, isDark: boolean): SplashMedia | null {
  const theme = isDark ? 'dark' : 'light'
  try {
    return {
      video: `data:video/webm;base64,${readFileSync(join(dir, `${theme}.webm`)).toString('base64')}`,
      still: `data:image/png;base64,${readFileSync(join(dir, `${theme}.png`)).toString('base64')}`,
    }
  } catch (error) {
    console.warn('[启动] 开屏动效资源不可用，回退到纯 CSS 开屏', error)
    return null
  }
}
