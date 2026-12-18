/** 首次启动与设置中的「重新播放」共用同一界面。重播不会完成首启、导入数据或新建会话。 */
import * as React from 'react'
import { useAtom, useAtomValue } from 'jotai'
import { ArrowRight, CirclePlay, Download, HardDriveDownload, Moon, Sun, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import { detectIsMac, detectIsWindows } from '@profer/ui'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@profer/ui/primitives/dialog'
import { isShellEnvironmentOkAtom } from '@/atoms/environment'
import { migrationImportDialogOpenAtom } from '@/atoms/migration-atoms'
import { resolvedThemeAtom } from '@/atoms/theme'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { MacTrafficLights } from '@/components/app-shell/MacTrafficLights'
import { FullScreenView } from '@/components/app-shell/FullScreenView'
import { WindowControlsTemplateProvider } from '@/components/WindowControlsTemplate'
import { EnvironmentCheckPanel } from '@/components/environment/EnvironmentCheckPanel'
import { useWindowDrag } from '@/hooks/useWindowDrag'
import { FeatureTour } from './FeatureTour'
import { Example } from './refraction/Example'
import { Mark } from './refraction/Stationery'
import { ButtonGlass, SheetGlass } from '@/components/onboarding/refraction/materials'
import morning from './refraction/morning.webp'
import evening from './refraction/evening.webp'
import './refraction/welcome.css'

export type OnboardingStep = 'welcome' | 'featureTour' | 'environment' | 'migration'

interface OnboardingViewProps {
  onComplete: (openTutorial?: boolean, draft?: string) => void | Promise<void>
  /** 当前主题的背景可展示后再通知主窗口；加载失败仍可使用纯色首屏。 */
  onReady?: () => void
  initialStep?: OnboardingStep
  persistCompletion?: boolean
}

export function OnboardingView({
  onComplete,
  onReady,
  initialStep = 'welcome',
  persistCompletion = true,
}: OnboardingViewProps): React.ReactElement {
  useWindowDrag()
  const isWindows = React.useMemo(detectIsWindows, [])
  const isMac = React.useMemo(detectIsMac, [])
  const [step, setStep] = React.useState<OnboardingStep>(
    initialStep === 'environment' && !isWindows ? 'migration' : initialStep,
  )
  const shellOk = useAtomValue(isShellEnvironmentOkAtom)
  const [importing, setImporting] = useAtom(migrationImportDialogOpenAtom)
  const appTheme = useAtomValue(resolvedThemeAtom)
  // 晨昏切换只预览本页，不覆盖已选皮肤或「跟随系统」。
  const [preview, setPreview] = React.useState<'light' | 'dark'>()
  const theme = preview ?? appTheme
  const dark = theme === 'dark'
  const scene = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const image = scene.current?.querySelectorAll('img')[dark ? 1 : 0]
    if (!onReady || !image || image.complete) {
      onReady?.()
      return
    }
    image.addEventListener('load', onReady)
    image.addEventListener('error', onReady)
    return () => {
      image.removeEventListener('load', onReady)
      image.removeEventListener('error', onReady)
    }
  }, [dark, onReady])
  const [finishing, setFinishing] = React.useState(false)
  const pending = React.useRef(false)
  const trigger = React.useRef<HTMLButtonElement | null>(null)
  const showPanel = step !== 'welcome' && !importing

  async function finish(draft?: string) {
    if (pending.current) return
    pending.current = true
    setFinishing(true)
    try {
      if (persistCompletion) {
        await window.electronAPI.updateSettings({ onboardingCompleted: true })
        toast.dismiss('onboarding-save-error')
      }
      if (persistCompletion && draft) await onComplete(false, draft)
      else await onComplete()
    } catch (error) {
      console.error('[首次引导] 无法完成设置', error)
      toast.error('未能完成首次设置，请重试', { id: 'onboarding-save-error', position: 'bottom-center' })
    } finally {
      pending.current = false
      setFinishing(false)
    }
  }

  function openPanel(next: OnboardingStep, button: HTMLButtonElement) {
    trigger.current = button
    setStep(next)
  }
  const afterTour = () => setStep(isWindows ? 'environment' : 'migration')
  const start = () => void finish()
  const finishLabel = persistCompletion ? '开始使用' : '结束重播'

  return (
    <WindowControlsTemplateProvider>
      <FullScreenView region="onboarding" controlsId="onboarding" className="rf-frame h-screen">
        {isMac && <MacTrafficLights />}
        <ScrollRegion className="min-h-0 flex-1 overflow-y-auto">
          <div className="rf-welcome rf-scope" data-theme={theme} aria-busy={finishing}>
            <div ref={scene} className="scene" aria-hidden="true">
              <img src={morning} alt="" draggable={false} />
              <img className="moonlight" src={evening} alt="" draggable={false} />
            </div>
            <header className="topbar">
              <div className="brand"><Mark />Profer</div>
              <nav aria-label="首次使用" className="titlebar-no-drag">
                <button type="button" className="restore" disabled={finishing}
                  onClick={event => openPanel('migration', event.currentTarget)}>
                  <Download aria-hidden />导入配置
                </button>
                <button type="button" className="appearance" aria-label={dark ? '切换到浅色' : '切换到深色'}
                  onClick={() => setPreview(dark ? 'light' : 'dark')}>
                  {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
                </button>
              </nav>
            </header>
            <main className="body">
              <section className="copy">
                <h1>欢迎使用 <span>Profer<i /></span></h1>
                <p>从一句话或一份文件开始。<br />让 AI 帮你整理待办、起草邮件、写周报。</p>
                <div className="actions">
                  <button type="button" data-glass-host="" className="primary" disabled={finishing} onClick={start}>
                    <ButtonGlass />
                    <span>{persistCompletion ? '直接开始' : '结束重播'}</span><ArrowRight aria-hidden />
                  </button>
                  <button type="button" className="tour-link" disabled={finishing}
                    onClick={event => openPanel('featureTour', event.currentTarget)}>
                    <CirclePlay aria-hidden />看看能做什么
                  </button>
                </div>
              </section>
              <Example dark={dark} paused={finishing || step !== 'welcome' || importing}
                onAdopt={persistCompletion ? finish : undefined} />
            </main>
          </div>
        </ScrollRegion>

        <Dialog open={showPanel} onOpenChange={open => { if (!open && !importing) setStep('welcome') }}>
          <DialogContent hideClose className="rf-scope rf-dialog" data-theme={theme} data-step={step}
            onCloseAutoFocus={event => {
              event.preventDefault()
              if (!importing) trigger.current?.focus({ preventScroll: true })
            }}>
            <div className="sheet" data-glass-host="">
              <SheetGlass dark={dark} />
              <div className="dialog-top">
                <div className="brand"><Mark />{step === 'featureTour' ? '功能导览' : step === 'environment' ? '运行环境' : '首次设置'}</div>
                <DialogClose className="dismiss" aria-label="回到欢迎页"><X aria-hidden /></DialogClose>
              </div>
              {step === 'featureTour' && (
                <FeatureTour compact finishLabel={isWindows ? '检查环境' : '继续设置'} onNext={afterTour} onSkip={afterTour} />
              )}
              {step === 'environment' && (
                <>
                  <div className="sr-only">
                    <DialogTitle>先检查运行环境</DialogTitle>
                    <DialogDescription>没有 Git Bash 或 WSL 也可以先用 Chat。</DialogDescription>
                  </div>
                  <ScrollRegion className="environment-body min-h-0 overflow-y-auto rounded-xl bg-card p-4 text-card-foreground">
                    <EnvironmentCheckPanel autoDetectOnMount={persistCompletion} />
                  </ScrollRegion>
                  <div className="sheet-actions">
                    <button type="button" className="muted-link" disabled={finishing} onClick={start}>
                      {persistCompletion ? '先用 Chat' : '结束重播'}
                    </button>
                    <button type="button" className="primary" onClick={() => setStep('migration')}>
                      {shellOk ? '下一步：导入数据' : '跳过环境检测'}<ArrowRight aria-hidden />
                    </button>
                  </div>
                </>
              )}
              {step === 'migration' && (
                <>
                  <div className="chapter">
                    <DialogTitle className="sheet-title">{persistCompletion ? '要导入已有配置吗？' : '配置导入方式'}</DialogTitle>
                    <DialogDescription className="sheet-text">
                      {persistCompletion ? '也可以直接开始，之后随时从设置中导入。' : '重播时仅供预览。要导入配置，请前往设置。'}
                    </DialogDescription>
                    <div className="file-actions">
                      <button type="button" disabled={!persistCompletion || finishing} onClick={() => setImporting(true)}>
                        <HardDriveDownload aria-hidden /><span>从我的其他设备迁移<small>.profer-backup</small></span><ArrowRight aria-hidden />
                      </button>
                      <button type="button" disabled={!persistCompletion || finishing} onClick={() => setImporting(true)}>
                        <Users aria-hidden /><span>导入同事的配置<small>.profer-share</small></span><ArrowRight aria-hidden />
                      </button>
                    </div>
                  </div>
                  <div className="sheet-actions">
                    <DialogClose className="muted-link">返回欢迎页</DialogClose>
                    <button type="button" className="primary" disabled={finishing} onClick={start}>
                      {finishLabel}<ArrowRight aria-hidden />
                    </button>
                  </div>
                </>
              )}
            </div>
          </DialogContent>
        </Dialog>
      </FullScreenView>
    </WindowControlsTemplateProvider>
  )
}
