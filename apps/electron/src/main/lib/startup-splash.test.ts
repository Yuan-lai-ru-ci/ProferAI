import { expect, test } from 'bun:test'

import {
  createCenteredStartupSplashBounds,
  createStartupSplashHandoff,
  createStartupSplashHtml,
  shouldFallbackSplashOnLoadFailure,
  SPLASH_CLOSE_FALLBACK_MS,
  SPLASH_READY_TITLE,
  SPLASH_REVEAL_FALLBACK_MS,
  type StartupSplashHandoffReason,
} from './startup-splash'

test('小窗保持工作区四分之一尺寸并居中，画幅不随动效改变', () => {
  expect(createCenteredStartupSplashBounds(
    { x: 0, y: 0, width: 1920, height: 1080 },
  )).toEqual({ x: 720, y: 405, width: 480, height: 270 })

  expect(createCenteredStartupSplashBounds(
    { x: 1920, y: 40, width: 2560, height: 1440 },
  )).toEqual({ x: 2880, y: 580, width: 640, height: 360 })
})

test('纯色底按主题切换，与字标动效的折射基准同色', () => {
  const darkHtml = createStartupSplashHtml(true)
  const lightHtml = createStartupSplashHtml(false)

  // 底色必须与视频里玻璃的折射基准一致，否则玻璃边缘会出圈
  expect(lightHtml).toContain('#faf9f6')
  expect(darkHtml).toContain('#141416')

  // 窗口整体可拖动，文字不可选中
  expect(lightHtml).toContain('-webkit-app-region:drag')
  expect(lightHtml).toContain('user-select:none')
  expect(lightHtml).toContain('-webkit-user-select:none')
})

test('splash 不再使用 WebGL：移除 canvas、着色器与绘制循环', () => {
  const html = createStartupSplashHtml(true)

  // 这是「开屏卡」的主要来源：GPU 进程刚启动时跑全屏片元着色器
  expect(html).not.toContain("getContext('webgl'")
  expect(html).not.toContain('<canvas')
  expect(html).not.toContain('gl.drawArrays')
  expect(html).not.toContain('requestAnimationFrame(draw)')
  expect(html).not.toContain('float splashValue(')
  expect(html).not.toContain('uniform ')
})

test('背景是纯色，不再有纸纹/光晕/颗粒/边缘层', () => {
  const html = createStartupSplashHtml(false)

  // 用户明确要求去掉类纸效果：不再有纸基渐变、纸纤维、颗粒、边缘衰光
  expect(html).not.toContain('repeating-linear-gradient')
  expect(html).not.toContain('feTurbulence')
  expect(html).not.toContain('class="fiber"')
  expect(html).not.toContain('class="grain"')
  expect(html).not.toContain('class="vignette"')
  expect(html).not.toContain('mix-blend-mode')
})

test('无动效资源时回退到纯色底 + 斜体 Profer 字标', () => {
  const html = createStartupSplashHtml(false)

  expect(html).toContain('font-style:italic')
  expect(html).toContain('>Profer<')
})

test('首帧提交后才回报就绪信号，避免纯色窗口先闪现', () => {
  const html = createStartupSplashHtml(true)

  expect(html).toContain(`document.title='${SPLASH_READY_TITLE}'`)
  // 连等两帧再回报，确保该帧已交给合成器而不是刚提交
  expect(html).toContain('requestAnimationFrame(function(){requestAnimationFrame(signalReady)})')
})

test('rAF 被节流时仍由定时器兜底发出就绪信号', () => {
  const html = createStartupSplashHtml(false)

  expect(html).toContain(`setTimeout(signalReady,${SPLASH_REVEAL_FALLBACK_MS})`)
  // 信号只发一次，重复调用不重复改标题
  expect(html).toContain('if(sent)return')
})

test('动效资源可用时用透明视频字标替换 CSS 前景', () => {
  const html = createStartupSplashHtml(false, {
    video: 'data:video/webm;base64,AAAA',
    still: 'data:image/png;base64,BBBB',
  })

  expect(html).toContain('<video class="mark" src="data:video/webm;base64,AAAA"')
  expect(html).toContain('autoplay loop muted playsinline')
  expect(html).toContain('<img class="mark still" src="data:image/png;base64,BBBB"')
  // 前景换成视频后不再渲染 CSS 字标
  expect(html).not.toContain('>Profer<')
})

test('减少动态效果时隐藏视频，只留静态首帧', () => {
  const html = createStartupSplashHtml(true, {
    video: 'data:video/webm;base64,AAAA',
    still: 'data:image/png;base64,BBBB',
  })

  expect(html).toContain('@media (prefers-reduced-motion:reduce)')
  expect(html).toContain('.mark{display:none}')
  expect(html).toContain('.mark.still{display:block}')
  // 视频首帧可解码后再回报，避免先露出空底
  expect(html).toContain("video.addEventListener('loadeddata',afterPaint,{once:true})")
})

function createFakeClock() {
  let time = 0
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => time,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { at: time + ms, fn })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      timers.delete(timer as unknown as number)
    },
    advanceBy: (ms: number) => {
      const target = time + ms
      while (true) {
        let next: { id: number; at: number; fn: () => void } | null = null
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!next || entry.at < next.at)) {
            next = { id, at: entry.at, fn: entry.fn }
          }
        }
        if (!next) break
        time = next.at
        timers.delete(next.id)
        next.fn()
      }
      time = target
    },
    pendingCount: () => timers.size,
  }
}

test('主帧非取消加载失败才触发 Splash 兜底交接', () => {
  expect(shouldFallbackSplashOnLoadFailure(true, -105)).toBe(true)
  expect(shouldFallbackSplashOnLoadFailure(true, -6)).toBe(true)
  expect(shouldFallbackSplashOnLoadFailure(true, -3)).toBe(false)
  expect(shouldFallbackSplashOnLoadFailure(false, -105)).toBe(false)
})

test('正常交接需同时满足 splashShown 与 rendererReady，并遵守最小展示时长', () => {
  const clock = createFakeClock()
  const events: StartupSplashHandoffReason[] = []
  const handoff = createStartupSplashHandoff({
    minMs: 240,
    closeFallbackMs: 15_000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onHandoff: (reason) => events.push(reason),
  })

  handoff.beginColdStart()
  handoff.markRendererReady()
  clock.advanceBy(100)
  expect(events).toEqual([])

  handoff.markSplashShown()
  clock.advanceBy(139)
  expect(events).toEqual([])

  clock.advanceBy(1)
  expect(events).toEqual(['renderer-ready'])
  expect(handoff.isHandedOff()).toBe(true)

  clock.advanceBy(20_000)
  expect(events).toEqual(['renderer-ready'])
  expect(clock.pendingCount()).toBe(0)
})

test('renderer-ready 缺失时由超时兜底关闭 Splash，且迟到的 ready 不重复交接', () => {
  const clock = createFakeClock()
  const events: Array<{ reason: StartupSplashHandoffReason; rendererReady: boolean; splashShown: boolean }> = []
  const handoff = createStartupSplashHandoff({
    minMs: 240,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onHandoff: (reason, state) => events.push({ reason, rendererReady: state.rendererReady, splashShown: state.splashShown }),
  })

  handoff.beginColdStart()
  handoff.markSplashShown()
  clock.advanceBy(SPLASH_CLOSE_FALLBACK_MS - 1)
  expect(events).toEqual([])

  clock.advanceBy(1)
  expect(events).toEqual([{ reason: 'timeout', rendererReady: false, splashShown: true }])

  handoff.markRendererReady()
  clock.advanceBy(500)
  expect(events).toHaveLength(1)
})

test('加载失败或渲染进程崩溃即使早于 splashShown 也会立即交接且只触发一次', () => {
  const clock = createFakeClock()
  const events: StartupSplashHandoffReason[] = []
  const handoff = createStartupSplashHandoff({
    minMs: 240,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onHandoff: (reason) => events.push(reason),
  })

  handoff.beginColdStart()
  handoff.forceHandoff('did-fail-load')
  handoff.forceHandoff('render-process-gone')
  handoff.markSplashShown()
  handoff.markRendererReady()
  clock.advanceBy(SPLASH_CLOSE_FALLBACK_MS)

  expect(events).toEqual(['did-fail-load'])
  expect(clock.pendingCount()).toBe(0)
})

test('热刷新 resetForReplay 会清理旧兜底定时器并重新接受 rendererReady', () => {
  const clock = createFakeClock()
  const events: StartupSplashHandoffReason[] = []
  const handoff = createStartupSplashHandoff({
    minMs: 240,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onHandoff: (reason) => events.push(reason),
  })

  handoff.beginColdStart()
  handoff.markSplashShown()
  handoff.resetForReplay()
  expect(handoff.isRendererReady()).toBe(false)
  expect(handoff.isHandedOff()).toBe(false)
  expect(clock.pendingCount()).toBe(0)

  clock.advanceBy(SPLASH_CLOSE_FALLBACK_MS)
  expect(events).toEqual([])

  handoff.markRendererReady()
  clock.advanceBy(240)
  expect(events).toEqual(['renderer-ready'])
})
