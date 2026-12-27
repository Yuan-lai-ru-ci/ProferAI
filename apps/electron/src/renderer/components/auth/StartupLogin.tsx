import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Moon, Sun } from 'lucide-react'
import { detectIsMac } from '@profer/ui'
import { resolvedThemeAtom, themeModeAtom, updateThemeMode } from '@/atoms/theme'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { MacTrafficLights } from '@/components/app-shell/MacTrafficLights'
import { FullScreenView } from '@/components/app-shell/FullScreenView'
import { WindowControlsTemplateProvider } from '@/components/WindowControlsTemplate'
import { useWindowDrag } from '@/hooks/useWindowDrag'
import { Mark } from '@/components/onboarding/refraction/Stationery'
import morning from '@/components/onboarding/refraction/morning.webp'
import evening from '@/components/onboarding/refraction/evening.webp'
import '@/components/onboarding/refraction/welcome.css'
import { AccountForm, type AccountFormMode } from './LoginDialog'
import './startup-login.css'

export default function StartupLogin({ onReady, onContinue, onRetry }: {
  onReady: () => void
  onContinue: () => void
  onRetry?: () => void
}): React.ReactElement {
  useWindowDrag()
  const theme = useAtomValue(resolvedThemeAtom)
  const setThemeMode = useSetAtom(themeModeAtom)
  const [formMode, setFormMode] = React.useState<AccountFormMode>('login')
  const dark = theme === 'dark'
  const scene = React.useRef<HTMLImageElement>(null)
  React.useEffect(() => {
    if (scene.current?.complete) onReady()
  }, [onReady])

  // 同步真实主题状态与持久化设置，避免登录后跳回旧主题或造成双主题同屏混色。
  const handleToggleTheme = React.useCallback(() => {
    const next = dark ? 'light' : 'dark'
    setThemeMode(next)
    if (typeof window !== 'undefined' && typeof window.electronAPI?.updateSettings === 'function') {
      void updateThemeMode(next).catch(() => {})
    }
  }, [dark, setThemeMode])

  return (
    <WindowControlsTemplateProvider>
      <FullScreenView region="startup-login" controlsId="startup-login" className="rf-frame h-screen">
        {detectIsMac() && <MacTrafficLights />}
        <main className="rf-scope startup-login" data-theme={dark ? 'dark' : 'light'}>
          <div className="scene" aria-hidden="true">
            <img ref={scene} src={dark ? evening : morning} alt="" draggable={false} onLoad={onReady} onError={onReady} />
          </div>
          <div className="account-landscape">
            <div className="brand"><Mark />Profer</div>
            <p>你的个人 AI 工作空间</p>
          </div>
          <ScrollRegion className="account-scroll min-h-0 overflow-y-auto">
            <div className="account-layout">
              <section className="account-sheet titlebar-no-drag" data-mode={formMode} aria-labelledby="account-heading">
                <div className="topbar">
                  <div className="brand"><Mark />Profer</div>
                  <button type="button" className="appearance" aria-label={dark ? '切换到浅色' : '切换到深色'}
                    onClick={handleToggleTheme}>
                    {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
                  </button>
                </div>
                {onRetry && <p role="alert" className="account-retry">
                  未能读取登录状态。<button type="button" onClick={onRetry}>重新检查</button>
                </p>}
                <AccountForm onComplete={onContinue} onModeChange={setFormMode} startup={{
                  heading: (mode, busy, changeMode) => mode === 'devices' ? (
                    <h1 id="account-heading">管理登录设备</h1>
                  ) : (
                    <>
                      <h1 id="account-heading">{mode === 'login' ? '登录 Profer' : '创建账户'}</h1>
                      <p className="switch-mode">
                        {mode === 'login' ? '还没有账户？' : '已有账户？'}
                        <button type="button" disabled={busy} onClick={changeMode}>
                          {mode === 'login' ? '创建账户' : '返回登录'}
                        </button>
                      </p>
                    </>
                  ),
                  footer: busy => <button type="button" className="account-skip" disabled={busy} onClick={onContinue}>暂不登录</button>,
                }} />
              </section>
            </div>
          </ScrollRegion>
        </main>
      </FullScreenView>
    </WindowControlsTemplateProvider>
  )
}
