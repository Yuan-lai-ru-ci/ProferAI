export interface StartupSplashBounds {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 以目标显示器工作区的四分之一尺寸居中生成 Splash 初始 bounds。
 *
 * 高宽比保持工作区比例（如 1512×982 → 378×246），开屏视频按同一画幅渲染，
 * 铺满小窗；窗口尺寸不因动效画幅改变。
 */
export function createCenteredStartupSplashBounds(workArea: StartupSplashBounds): StartupSplashBounds {
  const width = Math.max(1, Math.round(workArea.width * 0.25))
  const height = Math.max(1, Math.round(workArea.height * 0.25))
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    width,
    height,
  }
}

/**
 * Splash 首帧已提交到合成器的信号（写入 document.title）。
 *
 * 主进程靠它决定何时 show 窗口：did-finish-load 只代表 HTML 加载完，
 * 此时首帧通常还没画出来，窗口会先露出 backgroundColor 纯色再顶内容。
 *
 * 纯色底一帧内就绪；有字标动效时还要等视频首帧可解码（loadeddata）。
 * 两条路径都只回报一次，主进程不需要分叉。
 */
export const SPLASH_READY_TITLE = 'profer-splash-ready'

/**
 * 等首帧信号的兜底上限（ms）。
 *
 * 页面脚本异常时必须仍然显示 Splash，否则 splashShown 永远为 false，
 * 主窗口的 showWhenReady 会被一起卡死。所以到点无条件显示。
 */
export const SPLASH_REVEAL_FALLBACK_MS = 600

/**
 * 等主窗口回报 renderer-ready 的兜底上限（ms）。
 *
 * 渲染进程若卡在首屏 IPC 或抛未捕获异常，settings:renderer-ready 可能永远不到；
 * 若不兜底，独立置顶 Splash 窗会无限循环播放开屏动效，把应用锁死在启动画面。
 */
export const SPLASH_CLOSE_FALLBACK_MS = 15_000

export type StartupSplashHandoffReason =
  | 'renderer-ready'
  | 'timeout'
  | 'did-fail-load'
  | 'render-process-gone'
  | 'splash-closed'

/** 主帧非主动取消（-3 ERR_ABORTED）的加载失败才应立即撤掉 Splash 暴露主窗口。 */
export function shouldFallbackSplashOnLoadFailure(isMainFrame: boolean, errorCode: number): boolean {
  return isMainFrame && errorCode !== -3
}

export interface StartupSplashHandoffOptions {
  minMs: number
  closeFallbackMs?: number
  onHandoff: (reason: StartupSplashHandoffReason, state: { elapsedMs: number; rendererReady: boolean; splashShown: boolean }) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export interface StartupSplashHandoff {
  beginColdStart: () => void
  markSplashShown: () => void
  markRendererReady: () => void
  forceHandoff: (reason: Exclude<StartupSplashHandoffReason, 'renderer-ready'>) => void
  resetForReplay: () => void
  isRendererReady: () => boolean
  isHandedOff: () => boolean
  dispose: () => void
}

/**
 * 协调冷启动 Splash 与主窗口交接的状态机。
 *
 * 保证交接回调在每次启动/热刷新周期内至多执行一次：
 * - 正常路径：splashShown 与 rendererReady 都满足后按 minMs 防闪烁延迟交接；
 * - 异常路径：超时、主帧加载失败、渲染进程崩溃或 Splash 被手动关闭时立即交接，
 *   且之后迟到的 renderer-ready 不再重复触发。
 */
export function createStartupSplashHandoff(options: StartupSplashHandoffOptions): StartupSplashHandoff {
  const closeFallbackMs = options.closeFallbackMs ?? SPLASH_CLOSE_FALLBACK_MS
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))

  let startedAt = now()
  let splashShown = false
  let rendererReady = false
  let handedOff = false
  let showTimer: ReturnType<typeof setTimeout> | null = null
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null

  const clearShowTimer = (): void => {
    if (showTimer !== null) {
      clearTimer(showTimer)
      showTimer = null
    }
  }

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== null) {
      clearTimer(fallbackTimer)
      fallbackTimer = null
    }
  }

  const clearTimers = (): void => {
    clearShowTimer()
    clearFallbackTimer()
  }

  const emitHandoff = (reason: StartupSplashHandoffReason): void => {
    if (handedOff) return
    handedOff = true
    clearTimers()
    options.onHandoff(reason, {
      elapsedMs: now() - startedAt,
      rendererReady,
      splashShown,
    })
  }

  const scheduleCloseFallback = (): void => {
    if (handedOff || fallbackTimer !== null || showTimer !== null) return
    fallbackTimer = setTimer(() => {
      fallbackTimer = null
      emitHandoff('timeout')
    }, closeFallbackMs)
  }

  const tryNormalHandoff = (): void => {
    if (handedOff || !rendererReady || !splashShown) return
    clearTimers()
    const remaining = Math.max(0, options.minMs - (now() - startedAt))
    showTimer = setTimer(() => {
      showTimer = null
      emitHandoff('renderer-ready')
    }, remaining)
  }

  return {
    beginColdStart: () => {
      if (handedOff) return
      scheduleCloseFallback()
    },
    markSplashShown: () => {
      if (handedOff) return
      splashShown = true
      scheduleCloseFallback()
      tryNormalHandoff()
    },
    markRendererReady: () => {
      if (handedOff) return
      rendererReady = true
      tryNormalHandoff()
    },
    forceHandoff: (reason) => {
      emitHandoff(reason)
    },
    resetForReplay: () => {
      clearTimers()
      startedAt = now()
      // 热刷新不再创建独立 Splash 窗口，保持主窗口可见等待新 renderer 就绪即可。
      splashShown = true
      rendererReady = false
      handedOff = false
    },
    isRendererReady: () => rendererReady,
    isHandedOff: () => handedOff,
    dispose: () => {
      clearTimers()
    },
  }
}

/** 开屏前景：透明字标动效视频 + 减少动态效果时的静态首帧（均为 data URL） */
export interface SplashMediaSources {
  video: string
  still: string
}

/**
 * 生成冷启动独立窗口的开屏 HTML。
 *
 * 纯色底 + 品牌字标动效：玻璃从 o 出发扫过字面、把红点展开成省略号，3 秒无缝循环。
 * 动效由 Metal 离线渲染成带透明通道的 VP9，画幅与窗口一致、字标占画幅宽度 70%。
 * 底色与视频里玻璃的折射基准同源（#faf9f6 / #141416），玻璃边缘才不会出圈；
 * 传入 null（资源缺失）时退回纯色底 + 斜体 Profer 字标。
 *
 * 关键设计取舍：
 * - **零 WebGL、零纹理层**。旧实现在 GPU 进程刚启动、主窗口 JS 正在解析的最拥挤
 *   时刻跑全屏片元着色器，是用户反馈「开屏卡」的主要来源；现在背景只是一次纯色填充。
 * - **视频只带字标，背景不烘焙**。半透明玻璃要按底色混色，所以用 yuva420p 透明
 *   webm 叠在纯色上；平色底没有渐变色带可被视频压缩。
 * - **交接不依赖视频播完**。renderer 就绪后直接隐藏并关闭开屏窗，视频停在哪一帧都行。
 * - 首帧提交后通过 document.title 回报 SPLASH_READY_TITLE；有视频时等 loadeddata
 *   （首帧可解码）再回报，避免窗口先露出空底再顶出字标。
 */
export function createStartupSplashHtml(isDark: boolean, media?: SplashMediaSources | null): string {
  const background = isDark ? '#141416' : '#faf9f6'
  const ink = isDark ? '#ffffff' : '#0f1012'

  // 前景二选一：有动效资源时是视频（减少动态效果换成静态首帧），否则退回字标文字。
  const foreground = media
    ? `<video class="mark" src="${media.video}" autoplay loop muted playsinline aria-label="正在加载 Profer"></video>
    <img class="mark still" src="${media.still}" alt="正在加载 Profer">`
    : `<div class="logo">Profer</div>`

  return `<!doctype html><html><head><meta charset="UTF-8"><style>
    *{box-sizing:border-box}
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:${background};color:${ink};
      font-family:Inter,-apple-system,"PingFang SC",system-ui,"Segoe UI",sans-serif;
      user-select:none;-webkit-user-select:none;-webkit-app-region:drag}

    /* 整窗就是一块纯色底：冷启动小窗在 macOS 上由系统加圆角与投影 */
    .sheet{position:relative;width:100vw;height:100vh;overflow:hidden;
      display:grid;place-items:center;background:${background}}

    /* 字标动效：透明循环视频，画幅与窗口一致，直接铺满；缩放时按 contain 不裁切字形 */
    .mark{display:block;width:100%;height:100%;object-fit:contain}
    .mark.still{display:none}
    .logo{font-size:clamp(38px,16vw,64px);font-weight:600;font-style:italic;letter-spacing:-.045em;
      white-space:nowrap;color:${ink};-webkit-font-smoothing:antialiased}

    /* 尊重系统的减少动态偏好：不播字标循环，只留静态首帧 */
    @media (prefers-reduced-motion:reduce){
      .mark{display:none}
      .mark.still{display:block}
    }
  </style></head><body><main class="sheet">
    ${foreground}
  </main>
  <script>
  (function(){
    var sent=false;
    function signalReady(){if(sent)return;sent=true;document.title='${SPLASH_READY_TITLE}'}
    function afterPaint(){requestAnimationFrame(function(){requestAnimationFrame(signalReady)})}
    var video=document.querySelector('video.mark');
    var reduce=!!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion:reduce)').matches);
    if(video&&reduce){video.pause();video.removeAttribute('autoplay')}
    // 有视频时等首帧可解码再回报，否则窗口会先露出空底再顶出字标。
    if(video&&video.readyState<2)video.addEventListener('loadeddata',afterPaint,{once:true});
    else afterPaint();
    // 兜底：窗口隐藏时 rAF 可能被节流，定时器保证信号仍然发出。
    setTimeout(signalReady,${SPLASH_REVEAL_FALLBACK_MS});
  })();
  </script></body></html>`
}
