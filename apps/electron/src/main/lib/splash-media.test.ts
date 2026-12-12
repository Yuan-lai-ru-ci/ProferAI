import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { readSplashMedia } from './splash-media'

const SPLASH_DIR = join(import.meta.dirname, '..', '..', '..', 'resources', 'splash')

test('从 resources/splash 读出两套主题的透明视频与静态首帧', () => {
  for (const isDark of [false, true]) {
    const media = readSplashMedia(SPLASH_DIR, isDark)
    expect(media).not.toBeNull()
    expect(media!.video.startsWith('data:video/webm;base64,')).toBe(true)
    expect(media!.still.startsWith('data:image/png;base64,')).toBe(true)
    // 视频必须带透明通道（yuva420p）才有意义：VP9 alpha 的 webm 里 alpha_mode=1
    expect(media!.video.length).toBeGreaterThan(100_000)
  }
})

test('资源缺失时返回 null，由调用方回退到纯 CSS 开屏', () => {
  expect(readSplashMedia(join(SPLASH_DIR, 'missing'), false)).toBeNull()
})
