/** 应用设置 → 电脑操控：管理本机驱动、系统权限和桌面操作开关。 */
import * as React from 'react'
import { toast } from 'sonner'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from './primitives'
import { ConfirmDialog } from '@profer/ui/primitives/confirm-dialog'

type ComputerStatus = Awaited<ReturnType<typeof window.electronAPI.getComputerStatus>>

export function ComputerUseSettings(): React.ReactElement {
  const [status, setStatus] = React.useState<ComputerStatus | null>(null)
  const [enabled, setEnabled] = React.useState<boolean | null>(null)
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<{ ok: boolean; message: string } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [resetOpen, setResetOpen] = React.useState(false)

  const refresh = React.useCallback(async (): Promise<void> => {
    const [nextStatus, settings] = await Promise.all([
      window.electronAPI.getComputerStatus(),
      window.electronAPI.getSettings(),
    ])
    setStatus(nextStatus)
    setEnabled(settings.computerUseEnabled === true)
  }, [])

  React.useEffect(() => { void refresh().catch(error => console.error('[电脑操控设置] 加载失败:', error)) }, [refresh])
  React.useEffect(() => {
    const onFocus = () => { void refresh().catch(error => console.error('[电脑操控设置] 刷新失败:', error)) }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const updateEnabled = async (next: boolean): Promise<void> => {
    setEnabled(next)
    try {
      await window.electronAPI.updateSettings({ computerUseEnabled: next })
      await refresh()
      toast.success(next ? '已允许 Profer 使用电脑操控' : '已关闭电脑操控')
    } catch (error) {
      setEnabled(!next)
      toast.error(error instanceof Error ? error.message : '保存失败')
    }
  }

  const chooseDriver = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await window.electronAPI.selectComputerDriver()
      if (!result.cancelled) {
        setTestResult(null)
        setStatus(result.status)
        toast.success('驱动位置已更新')
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '驱动位置无效')
    } finally { setBusy(false) }
  }

  const resetDriverPath = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await window.electronAPI.resetComputerDriver()
      setStatus(next)
      setTestResult(null)
      toast.success('已恢复自动查找')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '恢复自动查找失败')
    } finally { setBusy(false) }
  }

  const testConnection = async (): Promise<void> => {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.electronAPI.testComputer()
      setTestResult(result)
      await refresh()
    } catch (error) {
      setTestResult({ ok: false, message: error instanceof Error ? error.message : '测试失败' })
    } finally { setTesting(false) }
  }

  const disconnect = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.electronAPI.disconnectComputer()
      setTestResult(null)
      await refresh()
      toast.success('驱动运行时已断开')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '断开失败')
    } finally { setBusy(false) }
  }

  const resetSetup = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await window.electronAPI.resetComputerSetup()
      setStatus(result.status)
      setEnabled(false)
      setTestResult(null)
      setResetOpen(false)
      toast.success('电脑操控配置已重置')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '重置失败')
    } finally { setBusy(false) }
  }

  const openPermissionSettings = async (kind: 'accessibility' | 'screen-recording'): Promise<void> => {
    try { await window.electronAPI.openComputerPermissionSettings(kind) }
    catch (error) { toast.error(error instanceof Error ? error.message : '无法打开系统设置') }
  }

  const openDriverGuide = async (): Promise<void> => {
    try { await window.electronAPI.openExternal('https://cua.ai/docs/cua-driver/quickstart') }
    catch (error) { toast.error(error instanceof Error ? error.message : '无法打开安装指南') }
  }

  const unsupported = status?.platform === 'other'
  const driverFound = !unsupported && !!status?.driverPath
  const permissionsRequired = status?.permissionsRequired === true
  const accessibilityReady = status?.accessibility === true
  const screenReady = status?.screenRecording === true

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold">电脑操控</h2>
        <p className="mt-1 text-sm text-muted-foreground">配置 Profer 是否可以操作本机应用。驱动和系统授权由这里管理。</p>
      </div>

      {unsupported ? (
        <SettingsCard><SettingsRow label="当前平台不支持" description="当前版本只支持 macOS 和 Windows 桌面操控。" /></SettingsCard>
      ) : <>
        <SettingsSection title="功能开关" description="关闭后，Agent 不会调用桌面操控工具；不会删除驱动或系统授权。">
          <SettingsCard><SettingsToggle label="允许 Profer 操作本机应用" description="开启后，Agent 才能使用桌面截图、窗口观察、点击和输入能力。" checked={enabled === true} disabled={enabled === null} onCheckedChange={next => void updateEnabled(next)} /></SettingsCard>
        </SettingsSection>

        <SettingsSection title="Cua Driver" description="驱动负责连接 Profer 与操作系统的桌面控制能力。">
          <SettingsCard>
            <SettingsRow label="安装指南" description="还没有驱动，或需要重新安装时查看官方说明。"><Button size="sm" variant="outline" onClick={() => void openDriverGuide()}><ExternalLink className="size-3.5" aria-hidden="true" />打开指南</Button></SettingsRow>
            <SettingsRow label="当前驱动" description={status?.driverPath ?? '未找到可用驱动'}><span className="text-xs text-muted-foreground">{status?.driverPathSource === 'configured' ? '手动指定' : status?.driverPathSource === 'auto' ? '自动查找' : '未配置'}</span></SettingsRow>
            <SettingsRow label="驱动位置" description="驱动搬家后，在这里重新选择 .app 或可执行文件。"><Button size="sm" variant="outline" disabled={busy} onClick={() => void chooseDriver()}>{busy ? '处理中…' : '选择位置'}</Button></SettingsRow>
            <SettingsRow label="自动查找" description="清除手动路径，恢复系统默认查找规则。"><Button size="sm" variant="ghost" disabled={busy || status?.driverPathSource !== 'configured'} onClick={() => void resetDriverPath()}>恢复自动查找</Button></SettingsRow>
          </SettingsCard>
        </SettingsSection>

        {permissionsRequired && <SettingsSection title="系统权限" description="macOS 需要这两项权限才能读取界面并发送鼠标键盘操作。">
          <SettingsCard>
            <SettingsRow label="辅助功能" description={accessibilityReady ? '已允许 Profer 控制鼠标和键盘' : '未授权，无法点击和输入'}><Button size="sm" variant="outline" disabled={accessibilityReady} onClick={() => void openPermissionSettings('accessibility')}>{accessibilityReady ? '已开启' : '去开启'}</Button></SettingsRow>
            <SettingsRow label="屏幕录制" description={screenReady ? '已允许 Profer 读取屏幕' : '未授权，无法读取窗口和屏幕'}><Button size="sm" variant="outline" disabled={screenReady} onClick={() => void openPermissionSettings('screen-recording')}>{screenReady ? '已开启' : '去开启'}</Button></SettingsRow>
          </SettingsCard>
        </SettingsSection>}

        <SettingsSection title="连接诊断" description="测试会启动驱动并读取应用列表，不需要先开启上面的 Agent 使用开关。">
          <SettingsCard>
            <SettingsRow label="测试连接" description={testResult?.message ?? (driverFound ? '驱动已找到，可以开始测试。' : '请先安装驱动或选择驱动位置。')}><Button size="sm" disabled={!driverFound || testing} onClick={() => void testConnection()}>{testing ? '测试中…' : '测试连接'}</Button></SettingsRow>
            <SettingsRow label="运行时" description={status?.runtimeConnected ? '驱动当前正在运行' : '驱动当前未运行，需要时会自动启动'}>{status?.runtimeConnected && <Button size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}>断开</Button>}</SettingsRow>
            <SettingsRow label="刷新状态" description="重新读取驱动路径、权限和运行时状态。"><Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}><RefreshCw className="size-3.5" aria-hidden="true" />刷新</Button></SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="重置" description="恢复电脑操控的初始配置。系统权限需要你在 macOS 设置中手动撤销。">
          <SettingsCard><SettingsRow label="重置电脑操控配置" description="关闭功能、停止驱动并清除手动选择的驱动路径。"><Button size="sm" variant="outline" disabled={busy} onClick={() => setResetOpen(true)}>重置</Button></SettingsRow></SettingsCard>
        </SettingsSection>
      </>}

      <ConfirmDialog open={resetOpen} onOpenChange={setResetOpen} title="重置电脑操控配置" description="将关闭电脑操控、停止驱动并清除自定义路径。系统权限不会自动撤销。" confirmLabel="确认重置" loading={busy} onConfirm={() => void resetSetup()} />
    </div>
  )
}
