/**
 * ProfileAccessSettings — 用户档案访问密码
 *
 * - Core owner 连接：设置/更新/清除密码（密码以 scrypt 派生值存在 Core 上，配对连接
 *   访问用户档案时必须提供正确密码）。
 * - 配对连接：显示是否已设置密码；已设置时提供解锁输入框，解锁成功后主进程按
 *   「目标 + 连接代次」记住密码，切换内核或重连后自动失效。
 * - 纯桌面档案（legacy）无需密码，不渲染本区块。
 */
import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { KeyRound, Loader2, LockKeyhole, Unlock } from 'lucide-react'
import { toast } from 'sonner'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { userProfileAtom } from '@/atoms/user-profile'
import { SettingsCard, SettingsSection } from './primitives'
import { cn } from '@/lib/utils'

const PASSWORD_MIN_CHARS = 6
const INPUT_CLASS = cn(
  'w-full max-w-[260px] rounded-lg border border-border bg-background px-3 py-2 text-sm',
  'outline-none focus-visible:ring-2 focus-visible:ring-focus/40',
)

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ProfileAccessSettings(): React.ReactElement | null {
  const target = useAtomValue(coreTargetsAtom)
  const setUserProfile = useSetAtom(userProfileAtom)
  const [state, setState] = React.useState<{ supported: boolean; configured: boolean; reason?: 'legacy' | 'restricted' | 'unsupported'; updatedAt?: number } | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [newPassword, setNewPassword] = React.useState('')
  const [unlockPassword, setUnlockPassword] = React.useState('')
  const [unlocked, setUnlocked] = React.useState(false)
  const [unlockError, setUnlockError] = React.useState('')

  const refresh = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    setLoadError('')
    try {
      const next = await window.electronAPI.getProfileAccessState()
      setState(next)
      // 配对连接：若主进程已缓存本次连接的解锁密码，直接带出档案，避免重复解锁。
      if (!next.supported && next.configured) {
        try {
          const profile = await window.electronAPI.getUserProfile()
          setUserProfile(profile)
          setUnlocked(true)
        } catch {
          setUnlocked(false)
        }
      }
    } catch (error) {
      console.error('[档案访问密码] 读取状态失败:', error)
      setState(null)
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [setUserProfile])

  React.useEffect(() => {
    setState(null)
    setUnlocked(false)
    setUnlockError('')
    setNewPassword('')
    setUnlockPassword('')
    void refresh()
  }, [target.currentId, target.generation, refresh])

  if (loading && state === null) {
    return (
      <SettingsSection title="档案访问密码" description="配对连接访问用户档案时需要输入的密码">
        <SettingsCard>
          <div className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> 正在读取…
          </div>
        </SettingsCard>
      </SettingsSection>
    )
  }
  if (!state && loadError) {
    return (
      <SettingsSection title="档案访问密码" description="配对连接访问用户档案时需要输入的密码">
        <SettingsCard>
          <div className="flex flex-wrap items-center gap-2 px-4 py-4 text-sm">
            <span className="text-muted-foreground">暂时无法读取档案访问密码状态：{loadError}</span>
            <button type="button" onClick={() => void refresh()} className="text-primary hover:text-primary/80">重试</button>
          </div>
        </SettingsCard>
      </SettingsSection>
    )
  }
  if (!state || (state.reason === 'legacy' && !state.supported)) return null

  if (state.reason === 'unsupported' && !state.supported) {
    return (
      <SettingsSection title="档案访问密码" description="配对连接访问用户档案时需要输入的密码">
        <SettingsCard>
          <div className="space-y-2 px-4 py-4 text-sm">
            <div className="flex items-center gap-2">
              <LockKeyhole className="size-4 text-muted-foreground" />
              <span className="text-foreground/70">当前 Core 版本不支持档案访问密码</span>
            </div>
            <p className="text-[12px] text-muted-foreground">
              远程配对连接无法读取该 Core 的用户档案；请把远程 Core 升级到与本机同版本的 Profer Core 后再设置密码。
            </p>
          </div>
        </SettingsCard>
      </SettingsSection>
    )
  }

  const setAccessPassword = async (password: string | null): Promise<void> => {
    if (busy) return
    if (password !== null && password.length < PASSWORD_MIN_CHARS) {
      toast.error(`密码至少 ${PASSWORD_MIN_CHARS} 个字符`)
      return
    }
    setBusy(true)
    try {
      const next = await window.electronAPI.setProfileAccessPassword(password)
      setState({ supported: true, configured: next.configured, ...(next.updatedAt !== undefined ? { updatedAt: next.updatedAt } : {}) })
      setNewPassword('')
      toast.success(password === null ? '已清除档案访问密码' : '档案访问密码已保存')
    } catch (error) {
      toast.error('保存失败', { description: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }

  const unlock = async (): Promise<void> => {
    if (busy) return
    if (!unlockPassword.trim()) {
      setUnlockError('请输入档案访问密码')
      return
    }
    setBusy(true)
    setUnlockError('')
    try {
      const profile = await window.electronAPI.unlockUserProfile(unlockPassword)
      setUserProfile(profile)
      setUnlocked(true)
      setUnlockPassword('')
      toast.success('用户档案已解锁')
    } catch (error) {
      const message = errorMessage(error)
      if (message.includes('PROFILE_ACCESS_DENIED')) setUnlockError('密码错误，请重试')
      else if (message.includes('PROFILE_ACCESS_LOCKED')) setUnlockError('尝试次数过多，请稍后再试')
      else if (message.includes('PROFILE_ACCESS_NOT_CONFIGURED')) setUnlockError('Core owner 尚未设置档案访问密码')
      else setUnlockError(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection title="档案访问密码" description="保护用户档案：配对连接需要密码才能查看或修改">
      <SettingsCard>
        {state.supported ? (
          <div className="space-y-3 px-4 py-4">
            <div className="flex items-center gap-2 text-sm">
              <KeyRound className="size-4 text-muted-foreground" />
              <span className="text-foreground/70">
                {state.configured ? '已设置访问密码' : '未设置访问密码'}
              </span>
              {state.configured && state.updatedAt && (
                <span className="text-[12px] text-muted-foreground">
                  更新于 {new Date(state.updatedAt).toLocaleString()}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder={state.configured ? '输入新密码以更新' : '设置档案访问密码（至少 6 位）'}
                autoComplete="new-password"
                className={INPUT_CLASS}
              />
              <button
                type="button"
                disabled={busy || newPassword.length < PASSWORD_MIN_CHARS}
                onClick={() => void setAccessPassword(newPassword)}
                className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              >
                {state.configured ? '更新密码' : '设置密码'}
              </button>
              {state.configured && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void setAccessPassword(null)}
                  className="rounded-lg px-3 py-2 text-sm text-muted-foreground hover:text-destructive disabled:opacity-50"
                >
                  清除密码
                </button>
              )}
            </div>
            <p className="text-[12px] text-muted-foreground">
              设置后，局域网/隧道里配对的桌面连接必须输入密码才能读取或修改该 Core 的用户档案；本机 owner 连接不受影响。
            </p>
          </div>
        ) : (
          <div className="space-y-3 px-4 py-4">
            <div className="flex items-center gap-2 text-sm">
              {state.configured ? (
                <LockKeyhole className="size-4 text-amber-500" />
              ) : (
                <Unlock className="size-4 text-muted-foreground" />
              )}
              <span className="text-foreground/70">
                {state.configured ? '远程内核的用户档案已设置访问密码' : '远程内核尚未设置档案访问密码'}
              </span>
            </div>
            {state.configured ? (
              unlocked ? (
                <p className="text-[12px] text-emerald-600">本次连接已解锁；切换内核或重连后需要重新输入密码。</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="password"
                      value={unlockPassword}
                      onChange={(event) => setUnlockPassword(event.target.value)}
                      onKeyDown={(event) => { if (event.key === 'Enter') void unlock() }}
                      placeholder="输入当前 Core 的档案访问密码"
                      autoComplete="current-password"
                      className={INPUT_CLASS}
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void unlock()}
                      className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
                    >
                      {busy ? <Loader2 className="size-4 animate-spin" /> : '解锁'}
                    </button>
                  </div>
                  {unlockError && <p role="alert" className="text-[12px] text-destructive">{unlockError}</p>}
                  <p className="text-[12px] text-muted-foreground">
                    密码由 Core owner 在连接本机内核时设置，只存在 Core 上；解锁仅在本次连接内有效。
                  </p>
                </>
              )
            ) : (
              <p className="text-[12px] text-muted-foreground">
                配对连接下无法读取该 Core 的用户档案。请让 Core owner 打开「设置 → 账户 → 档案访问密码」设置密码后再解锁。
              </p>
            )}
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  )
}