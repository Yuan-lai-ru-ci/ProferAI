import * as React from 'react'
import { useAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { AppShell } from './components/app-shell/AppShell'
import { PlanningReminderRail } from './components/planning/PlanningReminderRail'
import { TutorialBanner } from './components/tutorial/TutorialBanner'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { environmentCheckDialogOpenAtom } from './atoms/environment'
import { authStatusAtom } from './atoms/identity-atoms'
import { getBuildTarget } from './lib/build-target'
import { getWindowBootstrap } from './lib/window-bootstrap'
import { readStartupAccount } from './components/auth/startup-account'
import { replayIntroOpenAtom } from './atoms/intro-atoms'
import { WelcomeHandoff } from './components/onboarding/IntroWaterRipple'
import { CoachTourOverlay } from './components/onboarding/coach-tour/CoachTourOverlay'
import { coachTourOpenAtom } from './atoms/coach-tour-atoms'
import { CURRENT_COACH_TOUR_VERSION } from './components/onboarding/coach-tour/coach-tour-steps'
import { applyOnboardingCompletion, shouldScheduleCoachTour } from './components/onboarding/onboarding-completion'
import type { AppShellContextType } from './contexts/AppShellContext'

/** 懒加载非首屏组件——减少首次渲染的 JS 解析量 */
const StartupLogin = typeof __PROFER_BUILD_TARGET__ !== 'undefined' && __PROFER_BUILD_TARGET__ === 'commercial'
  ? React.lazy(() => import('./components/auth/StartupLogin'))
  : null
const OnboardingView = React.lazy(() => import('./components/onboarding/OnboardingView').then(m => ({ default: m.OnboardingView })))
const EnvironmentCheckDialog = React.lazy(() => import('./components/environment/EnvironmentCheckDialog').then(m => ({ default: m.EnvironmentCheckDialog })))
const MigrationImportDialog = React.lazy(() => import('./components/migration/MigrationImportDialog').then(m => ({ default: m.MigrationImportDialog })))
const SettingsDialog = React.lazy(() => import('./components/settings/SettingsDialog').then(m => ({ default: m.SettingsDialog })))

const onboardingChat = {
  createWelcomeConversation: () => window.electronAPI.createWelcomeConversation(),
  createConversation: () => window.electronAPI.createConversation(),
}

const STARTUP_IPC_TIMEOUT_MS = 10_000

/** 启动首屏 IPC 防挂起：任一初始化请求无响应时按超时降级，避免 Splash/Loading 永久卡死。 */
function withStartupTimeout<T>(promise: Promise<T>, label: string, timeoutMs = STARTUP_IPC_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export default function App(): React.ReactElement {
  const store = useStore()
  const [isLoading, setIsLoading] = React.useState(true)
  const [accountStep, setAccountStep] = React.useState<'checking' | 'login' | 'error' | 'done'>(StartupLogin ? 'checking' : 'done')
  const [loginReady, setLoginReady] = React.useState(false)
  const markLoginReady = React.useCallback(() => setLoginReady(true), [])
  const [showOnboarding, setShowOnboarding] = React.useState(false)
  const [replay, setReplay] = useAtom(replayIntroOpenAtom)
  /** 本次启动刚走完首次引导：主界面已有界面蒙层引导在播，不再叠教程横幅 */
  const [justFinishedOnboarding, setJustFinishedOnboarding] = React.useState(false)

  React.useEffect(() => {
    if (!StartupLogin || accountStep !== 'checking') return
    let disposed = false
    void withStartupTimeout(
      getWindowBootstrap().then(({ isPrimary }) => {
        if (disposed || !isPrimary) return null
        return readStartupAccount(getBuildTarget(), window.electronAPI.auth)
      }),
      '读取登录状态',
    ).then(status => {
      if (disposed) return
      if (status) store.set(authStatusAtom, status)
      setAccountStep(status && !status.isLoggedIn ? 'login' : 'done')
    }).catch(error => {
      if (disposed) return
      console.error('[启动] 读取登录状态失败:', error)
      store.set(authStatusAtom, { isLoggedIn: false })
      setAccountStep('error')
    })
    return () => { disposed = true }
  }, [accountStep, store])

  // 两项检查并行；首屏结束前不启动主界面的引导计时器。
  const [needsCoach, setNeedsCoach] = React.useState(false)
  React.useEffect(() => {
    let disposed = false
    void withStartupTimeout(window.electronAPI.getSettings(), '读取设置').then(settings => {
      if (disposed) return
      setShowOnboarding(!settings.onboardingCompleted)
      setNeedsCoach(!!settings.onboardingCompleted && (settings.coachTourVersion ?? 0) < CURRENT_COACH_TOUR_VERSION)
    }).catch(error => console.error('[App] 初始化失败:', error)).finally(() => {
      if (!disposed) setIsLoading(false)
    })
    return () => { disposed = true }
  }, [])
  React.useEffect(() => {
    if (!needsCoach || accountStep !== 'done') return
    const timer = window.setTimeout(() => store.set(coachTourOpenAtom, true), 800)
    return () => window.clearTimeout(timer)
  }, [accountStep, needsCoach, store])

  // 首启包是懒加载的；只等设置返回会在 Suspense 仍为空时就撤掉启动画面。
  const [welcomeReady, setWelcomeReady] = React.useState(false)
  const markWelcomeReady = React.useCallback(() => setWelcomeReady(true), [])
  const showLogin = accountStep === 'login' || accountStep === 'error'
  const canPresent = !isLoading && accountStep !== 'checking' && (
    showLogin ? loginReady : (!showOnboarding && !replay) || welcomeReady
  )
  const rendererPresented = React.useRef(false)
  React.useEffect(() => {
    if (!canPresent || rendererPresented.current) return
    let cancelled = false
    const signal = (): void => {
      if (cancelled || rendererPresented.current) return
      rendererPresented.current = true
      window.electronAPI.notifyRendererReady()
    }
    requestAnimationFrame(() => requestAnimationFrame(signal))
    // 兜底：隐藏窗口的 rAF 若被节流，定时器保证主进程仍能收到就绪信号。
    const fallback = window.setTimeout(signal, 300)
    return () => {
      cancelled = true
      window.clearTimeout(fallback)
    }
  }, [canPresent])

  // 先确定欢迎会话及草稿，再挂载主壳。避免主壳的空标签恢复流程抢先打开另一会话。
  const handleOnboardingComplete = async (openTutorial?: boolean, draft?: string) => {
    const input = { persistCompletion: true, openTutorial, draft }
    const result = await applyOnboardingCompletion({ store, ...onboardingChat }, input)
    setJustFinishedOnboarding(true)
    setShowOnboarding(false)

    if (result.status === 'failed' && draft) {
      toast.error('未能打开对话，可复制示例后在 Chat 中重试', {
        action: {
          label: '复制示例',
          onClick: () => void navigator.clipboard.writeText(draft).catch(() => toast.error('无法访问剪贴板')),
        },
      })
    }
    if (shouldScheduleCoachTour(input, result)) {
      // 等首帧渲染稳定再启动，保证锚点（输入区/侧栏入口）已挂载。
      window.setTimeout(() => store.set(coachTourOpenAtom, true), 600)
    }
  }

  // 加载中状态
  if (isLoading || accountStep === 'checking') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">正在初始化...</p>
        </div>
      </div>
    )
  }

  if (StartupLogin && showLogin) {
    return (
      <React.Suspense fallback={<div className="flex h-screen items-center justify-center bg-background" />}>
        <StartupLogin onReady={markLoginReady} onContinue={() => setAccountStep('done')}
          onRetry={accountStep === 'error' ? () => setAccountStep('checking') : undefined} />
      </React.Suspense>
    )
  }

  // 重播时卡片与首屏并行加载，字标退场前不卸载遮罩，也不执行首次完成逻辑。
  if (replay || showOnboarding) {
    const endReplay = (): void => {
      setWelcomeReady(false)
      setReplay(false)
    }
    return (
      <TooltipProvider delayDuration={200}>
        <WelcomeHandoff replay={replay} ready={welcomeReady}>
          <React.Suspense fallback={null}>
            <OnboardingView persistCompletion={!replay} onReady={markWelcomeReady}
              onComplete={replay ? endReplay : handleOnboardingComplete} />
          </React.Suspense>
        </WelcomeHandoff>
        {!replay && (
          <React.Suspense fallback={null}>
            <MigrationImportDialog />
          </React.Suspense>
        )}
      </TooltipProvider>
    )
  }

  // Placeholder context value
  const contextValue: AppShellContextType = {}

  // 显示主界面
  return (
    <TooltipProvider delayDuration={200}>
      <PlanningReminderRail />
      <AppShell contextValue={contextValue} />
      <React.Suspense fallback={null}>
        <SettingsDialog />
      </React.Suspense>
      <TutorialBanner skip={justFinishedOnboarding} />
      <React.Suspense fallback={null}>
        <GlobalEnvironmentCheckDialog />
      </React.Suspense>
      <React.Suspense fallback={null}>
        <MigrationImportDialog />
      </React.Suspense>
      <CoachTourOverlay />
    </TooltipProvider>
  )
}

/**
 * 全局环境检测 Dialog，由错误卡片的 recovery action 按钮打开。
 */
function GlobalEnvironmentCheckDialog(): React.ReactElement {
  const [open, setOpen] = useAtom(environmentCheckDialogOpenAtom)
  return <EnvironmentCheckDialog open={open} onOpenChange={setOpen} />
}
