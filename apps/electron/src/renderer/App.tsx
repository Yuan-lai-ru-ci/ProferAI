import * as React from 'react'
import { useAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { AppShell } from './components/app-shell/AppShell'
import { PlanningReminderRail } from './components/planning/PlanningReminderRail'
import { TutorialBanner } from './components/tutorial/TutorialBanner'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { environmentCheckDialogOpenAtom } from './atoms/environment'
import { replayIntroOpenAtom } from './atoms/intro-atoms'
import { WelcomeHandoff } from './components/onboarding/IntroWaterRipple'
import { CoachTourOverlay } from './components/onboarding/coach-tour/CoachTourOverlay'
import { coachTourOpenAtom } from './atoms/coach-tour-atoms'
import { CURRENT_COACH_TOUR_VERSION } from './components/onboarding/coach-tour/coach-tour-steps'
import { applyOnboardingCompletion, shouldScheduleCoachTour } from './components/onboarding/onboarding-completion'
import type { AppShellContextType } from './contexts/AppShellContext'

/** 懒加载非首屏组件——减少首次渲染的 JS 解析量 */
const OnboardingView = React.lazy(() => import('./components/onboarding/OnboardingView').then(m => ({ default: m.OnboardingView })))
const EnvironmentCheckDialog = React.lazy(() => import('./components/environment/EnvironmentCheckDialog').then(m => ({ default: m.EnvironmentCheckDialog })))
const MigrationImportDialog = React.lazy(() => import('./components/migration/MigrationImportDialog').then(m => ({ default: m.MigrationImportDialog })))
const SettingsDialog = React.lazy(() => import('./components/settings/SettingsDialog').then(m => ({ default: m.SettingsDialog })))

const onboardingChat = {
  createWelcomeConversation: () => window.electronAPI.createWelcomeConversation(),
  createConversation: () => window.electronAPI.createConversation(),
}

export default function App(): React.ReactElement {
  // [FLASH-DEBUG] 监控 App 组件重渲染（如果看到频繁日志，说明根组件被频繁重渲染）
  const appRenderCountRef = React.useRef(0)
  appRenderCountRef.current++
  if (appRenderCountRef.current > 1) {
    console.warn(`[FLASH-DEBUG] App re-render #${appRenderCountRef.current}, isLoading/showOnboarding may have changed`)
  }

  const store = useStore()
  const [isLoading, setIsLoading] = React.useState(true)
  const [showOnboarding, setShowOnboarding] = React.useState(false)
  const [replay, setReplay] = useAtom(replayIntroOpenAtom)
  /** 本次启动刚走完首次引导：主界面已有界面蒙层引导在播，不再叠教程横幅 */
  const [justFinishedOnboarding, setJustFinishedOnboarding] = React.useState(false)

  // 初始化：检查是否需要显示 Onboarding
  // macOS/Linux 上 SDK 自带 claude native binary 不依赖宿主 Node/Git；
  // Windows 上仍需 Git Bash/WSL，由 Onboarding Step 2 与聊天错误卡片引导用户安装。
  React.useEffect(() => {
    const initialize = async () => {
      try {
        const settings = await window.electronAPI.getSettings()
        if (!settings.onboardingCompleted) {
          setShowOnboarding(true)
        } else if ((settings.coachTourVersion ?? 0) < CURRENT_COACH_TOUR_VERSION) {
          // 界面引导版本化接力：Onboarding 已完成的用户（含升级后版本偏低的老用户）
          // 等主界面首帧稳定后自动播放一次；退出时写入版本，不会重复出现。
          window.setTimeout(() => store.set(coachTourOpenAtom, true), 800)
        }
      } catch (error) {
        console.error('[App] 初始化失败:', error)
      } finally {
        setIsLoading(false)
      }
    }

    initialize()
  }, [])

  // 首启包是懒加载的；只等设置返回会在 Suspense 仍为空时就撤掉启动画面。
  const [welcomeReady, setWelcomeReady] = React.useState(false)
  const markWelcomeReady = React.useCallback(() => setWelcomeReady(true), [])
  const canPresent = !isLoading && ((!showOnboarding && !replay) || welcomeReady)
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
  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">正在初始化...</p>
        </div>
      </div>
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
