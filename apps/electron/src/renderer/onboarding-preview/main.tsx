/** 首次引导的渲染预览：/onboarding-preview.html?step=welcome&theme=dark&replay=1 。
 * 不进入正式构建。仅使用内存里的桥接对象，避免写入首启状态或打开系统文件选择器。
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { getDefaultStore } from 'jotai'
import type { RuntimeStatus } from '@profer/shared'
import { Toaster, detectIsMac, detectIsWindows } from '@profer/ui'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { OnboardingView } from '@/components/onboarding/OnboardingView'
import { MigrationImportDialog } from '@/components/migration/MigrationImportDialog'
import { runtimeStatusAtom } from '@/atoms/environment'
import { themeModeAtom } from '@/atoms/theme'
import '../styles/globals.css'

const params = new URLSearchParams(location.search)
const step = params.get('step')
const startStep = step === 'featureTour' || step === 'environment' || step === 'migration' ? step : 'welcome'
const themeMode = params.get('theme') === 'dark' ? 'dark' : 'light'
const replay = params.get('replay') === '1'
const skinId = params.get('skin') ?? `slate-${themeMode}`
const platform = detectIsWindows() ? 'win32' : detectIsMac() ? 'darwin' : 'linux'

document.documentElement.classList.toggle('dark', themeMode === 'dark')
document.documentElement.setAttribute('data-platform', platform)
document.documentElement.classList.add(`theme-${skinId}`)

const runtimeStatus: RuntimeStatus = {
  node: { available: true, version: '22.11.0', path: null, error: null },
  bun: { available: true, version: '1.4.2', path: null, error: null, source: 'bundled' },
  git: { available: true, version: '2.54.0', path: null, error: null },
  shell: platform !== 'win32' ? undefined : {
    gitBash: { available: false, version: null, path: null, error: null },
    wsl: { available: false, distros: [], defaultDistro: null, version: null, error: null },
    recommended: null,
  },
  envLoaded: true,
  initializedAt: Date.now(),
}

const unsubscribe = () => () => undefined
const mock = {
  getSettings: async () => ({ onboardingCompleted: false, themeMode }),
  updateSettings: async () => undefined,
  reinitRuntime: async () => runtimeStatus,
  getRuntimeStatus: async () => runtimeStatus,
  fetchInstallerManifest: async () => ({ installers: [] }),
  getPlatformInfo: () => ({ platform, arch: 'x64' }),
  onInstallerProgress: unsubscribe,
  windowIsMaximized: async () => false,
  onWindowMaximizeChanged: unsubscribe,
  onWindowResize: unsubscribe,
  windowMinimize: () => undefined,
  windowMaximize: () => undefined,
  windowClose: () => undefined,
  onMigrationOpenImportFile: unsubscribe,
  migrationOpenFileDialog: async () => null,
}
Object.assign(window, { electronAPI: mock })
getDefaultStore().set(themeModeAtom, themeMode)
getDefaultStore().set(runtimeStatusAtom, runtimeStatus)

function Preview() {
  const [draft, setDraft] = React.useState<string>()
  if (draft !== undefined) {
    return (
      <main className="mx-auto flex h-full max-w-2xl flex-col justify-center gap-4 p-8">
        <h1>{replay ? '重播结束' : '引导完成'}</h1>
        <textarea aria-label="带入的草稿" className="h-48 rounded-xl bg-card p-4" defaultValue={draft} />
        <button type="button" onClick={() => setDraft(undefined)}>返回预览</button>
      </main>
    )
  }
  return (
    <>
      <OnboardingView initialStep={startStep} persistCompletion={!replay} onComplete={(_, text) => setDraft(text ?? '')} />
      {!replay && <MigrationImportDialog />}
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <TooltipProvider>
      <Preview />
      <Toaster theme={themeMode} position="top-right" offset={16} />
    </TooltipProvider>
  </React.StrictMode>,
)
