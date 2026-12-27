/**
 * LoginDialog — 登录/注册对话框
 * 与商业版启动页共用表单、验证码和设备管理流程
 */
import * as React from 'react'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { useAtom } from 'jotai'
import { toast } from 'sonner'
import { ArrowRight, Eye, EyeOff, Mail, Lock, User, Ticket, LogIn, UserPlus, Monitor, CheckCircle2, ChevronDown } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@profer/ui/primitives/dialog'
import { Input } from '@profer/ui/primitives/input'
import { Button } from '@profer/ui/primitives/button'
import { Label } from '@profer/ui/primitives/label'
import { authStatusAtom } from '@/atoms/identity-atoms'
import { startVisibleInterval } from '@/lib/visible-interval'

interface LoginDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

interface LoginResult {
  success: boolean
  teamAccountId?: string
  teamEmail?: string
  joinedWorkspace?: string
  membershipTier?: string
  error?: string
  channelRestore?: { restored: number; warning?: string }
  deviceLimit?: {
    maxDevices: number
    devices: Array<{ id: string; deviceName: string; platform?: string | null; lastUsedAt: number }>
  }
}

export type AccountFormMode = 'login' | 'register' | 'devices'

export function LoginDialog({ open, onOpenChange }: LoginDialogProps): React.ReactElement {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px] p-0 overflow-hidden">
        <ScrollRegion className="max-h-[90vh] overflow-y-auto">
          <AccountForm onComplete={() => onOpenChange(false)} />
        </ScrollRegion>
      </DialogContent>
    </Dialog>
  )
}

export function AccountForm({ onComplete, onModeChange, startup }: {
  onComplete: () => void
  onModeChange?: (mode: AccountFormMode) => void
  startup?: {
    heading: (mode: AccountFormMode, busy: boolean, changeMode: () => void) => React.ReactNode
    footer: (busy: boolean) => React.ReactNode
  }
}): React.ReactElement {
  const idPrefix = React.useId()
  const displayNameId = `${idPrefix}-display-name`
  const emailId = `${idPrefix}-email`
  const passwordId = `${idPrefix}-password`

  const [, setAuthStatus] = useAtom(authStatusAtom)
  const [mode, setMode] = React.useState<'login' | 'register'>('login')
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [showPassword, setShowPassword] = React.useState(false)
  const [displayName, setDisplayName] = React.useState('')
  const [inviteCode, setInviteCode] = React.useState('')
  const [method, setMethod] = React.useState<RegistrationMethod>('pending')
  const emailField = React.useRef<HTMLInputElement>(null)
  const [otpToken, setOtpToken] = React.useState('')
  const [otpCode, setOtpCode] = React.useState('')
  const [otpVerified, setOtpVerified] = React.useState(false)
  const [otpBusy, setOtpBusy] = React.useState(false)
  const [resendRemaining, setResendRemaining] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const [deviceLimit, setDeviceLimit] = React.useState<NonNullable<LoginResult['deviceLimit']> | null>(null)
  const [revoking, setRevoking] = React.useState<string | null>(null)

  const currentMode: AccountFormMode = deviceLimit ? 'devices' : mode
  React.useEffect(() => {
    onModeChange?.(currentMode)
  }, [currentMode, onModeChange])

  React.useEffect(() => {
    if (mode !== 'register') return
    let disposed = false
    void window.electronAPI.auth.getRegistrationOptions().then(({ openRegistration }) => {
      if (!disposed) setMethod(openRegistration ? 'email' : 'invite-only')
    }).catch(() => {
      if (!disposed) setMethod('invite-only')
    })
    return () => { disposed = true }
  }, [mode])

  React.useEffect(() => {
    if (resendRemaining <= 0) return
    // 重发验证码倒计时只是展示文案：页面隐藏时暂停，恢复可见后重新计时。
    return startVisibleInterval(() => setResendRemaining((value) => Math.max(0, value - 1)), 1000)
  }, [resendRemaining])

  const resetOtp = (): void => {
    setOtpToken('')
    setOtpCode('')
    setOtpVerified(false)
    setResendRemaining(0)
  }

  const handleSendOtp = async (): Promise<void> => {
    if (!emailField.current?.reportValidity()) return
    setOtpBusy(true)
    try {
      const result = await window.electronAPI.auth.sendRegistrationOtp(email.trim())
      if (!result.success || !result.otpToken) { toast.error(result.error ?? '验证码发送失败'); return }
      setOtpToken(result.otpToken)
      setOtpCode('')
      setOtpVerified(false)
      setResendRemaining(result.resendAfterSec ?? 60)
      toast.success('验证码已发送，请检查邮箱')
    } catch { toast.error('验证码请求失败，请重试') } finally { setOtpBusy(false) }
  }

  const handleVerifyOtp = async (code: string): Promise<void> => {
    if (!otpToken || code.length !== 6) return
    setOtpBusy(true)
    try {
      const result = await window.electronAPI.auth.verifyRegistrationOtp(email.trim(), otpToken, code)
      if (result.success) { setOtpVerified(true); toast.success('邮箱验证成功') }
      else { setOtpVerified(false); toast.error(result.error ?? '验证码错误') }
    } catch { toast.error('验证码请求失败，请重试') } finally { setOtpBusy(false) }
  }

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (loading || otpBusy || !email || !password) return
    if (mode === 'register') {
      if (method === 'pending' || !displayName.trim()) return
      if (method === 'email' && !otpVerified) {
        toast.error(otpToken ? '请先完成邮箱验证' : '请先发送邮箱验证码')
        return
      }
      if (method !== 'email' && !inviteCode.trim()) { toast.error('请输入邀请码'); return }
    }

    setLoading(true)
    try {
      // 服务端优先消费邀请码。切回邮箱验证后不能附带隐藏的旧邀请码，反之亦然。
      const credentials = { email: email.trim(), password }
      const result = (mode === 'login'
        ? await window.electronAPI.auth.login(credentials)
        : await window.electronAPI.auth.register({
            ...credentials, displayName,
            ...(method === 'email' ? { otpToken, emailOtp: otpCode } : { inviteCode: inviteCode.trim() }),
          })) as LoginResult
      if (result.success) {
        setAuthStatus({
          isLoggedIn: true,
          teamAccountId: result.teamAccountId,
          teamEmail: result.teamEmail,
        })
        const msg = mode === 'login'
          ? `已登录：${result.teamEmail}`
          : `注册成功：${result.teamEmail}，可前往「设置 → 订阅方案 → 兑换码」兑换套餐码`
        toast.success(msg)
        const restoreWarn = result.channelRestore?.warning
        if (mode === 'login' && restoreWarn) {
          toast.warning(`渠道恢复提示: ${restoreWarn}`)
        }
        onComplete()
      } else if (result.deviceLimit) {
        setDeviceLimit(result.deviceLimit)
      } else {
        toast.error(result.error ?? (mode === 'login' ? '登录失败' : '注册失败'))
      }
    } catch {
      toast.error(mode === 'login' ? '登录请求失败' : '注册请求失败')
    } finally {
      setLoading(false)
    }
  }

  const handleRevokeAndLogin = async (slotId: string): Promise<void> => {
    setRevoking(slotId)
    try {
      const result = await window.electronAPI.auth.login({ email: email.trim(), password, revokeSlotId: slotId }) as LoginResult
      if (result.success) {
        setAuthStatus({ isLoggedIn: true, teamAccountId: result.teamAccountId, teamEmail: result.teamEmail })
        toast.success(`已登录：${result.teamEmail}`)
        setDeviceLimit(null)
        onComplete()
      } else if (result.deviceLimit) {
        setDeviceLimit(result.deviceLimit)
        toast.error(result.error ?? '仍超出设备上限')
      } else {
        toast.error(result.error ?? '登录失败')
      }
    } catch {
      toast.error('登录请求失败')
    } finally {
      setRevoking(null)
    }
  }

  const switchMode = (m: 'login' | 'register') => {
    if (m === mode || loading || otpBusy || revoking !== null) return
    setMethod('pending')
    setInviteCode('')
    setShowPassword(false)
    setMode(m)
    setLoading(false)
    setDeviceLimit(null)
    resetOtp()
  }

  const busy = loading || otpBusy || revoking !== null
  return (
    <>
      {startup ? startup.heading(currentMode, busy, () => switchMode(mode === 'login' ? 'register' : 'login')) : (
        <div className="bg-gradient-to-br from-primary/10 via-primary/5 to-background px-6 pt-6 pb-4">
          <DialogHeader className="text-left space-y-1">
            <DialogTitle className="text-xl">
              {deviceLimit ? '管理登录设备' : mode === 'login' ? '登录' : '创建账户'}
            </DialogTitle>
            <DialogDescription className="text-sm leading-relaxed">
              {deviceLimit
                ? '登出其中一台已登录设备后即可在本机继续'
                : mode === 'login'
                  ? '登录账户，使用你的个人 AI 工作空间与账户额度'
                  : method === 'email' ? '验证邮箱后即可创建账户' : '创建账户，开始使用 Profer AI 助手'}
            </DialogDescription>
          </DialogHeader>

          {/* 模式切换（设备上限确认期间隐藏，避免状态错乱） */}
          {!deviceLimit && (
            <div role="group" aria-label="账户访问方式" className="flex gap-1 mt-3 p-0.5 bg-muted/60 rounded-lg">
              <Button variant="ghost"
                type="button"
                disabled={busy}
                aria-pressed={mode === 'login'}
                onClick={() => switchMode('login')}
                className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 text-sm font-medium rounded-md transition-colors ${
                  mode === 'login' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <LogIn size={14} />登录
              </Button>
              <Button variant="ghost"
                type="button"
                disabled={busy}
                aria-pressed={mode === 'register'}
                onClick={() => switchMode('register')}
                className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 text-sm font-medium rounded-md transition-colors ${
                  mode === 'register' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <UserPlus size={14} />注册
              </Button>
            </div>
          )}
        </div>
      )}
      {/* 设备上限：列出已登录设备，撤销一台后即可在本机登录 */}
      {deviceLimit ? (
        <div className={startup ? 'mt-6 space-y-3' : 'px-6 pb-6 pt-3 space-y-3'}>
          <div className="text-sm text-muted-foreground leading-relaxed">
            该账号已达设备上限（最多 {deviceLimit.maxDevices} 台）。登出其中一台后即可在本机登录：
          </div>
          <ScrollRegion className="space-y-2 max-h-[260px] overflow-y-auto">
            {deviceLimit.devices.map((d) => (
              <div key={d.id} className="flex items-center gap-2.5 p-2.5 rounded-lg border border-border">
                <Monitor size={16} className="text-muted-foreground shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">{d.deviceName}</div>
                  <div className="text-xs text-muted-foreground truncate" title={new Date(d.lastUsedAt).toLocaleString()}>
                    {(d.platform || '未知平台')} · 最近活跃 {new Date(d.lastUsedAt).toLocaleDateString()}
                  </div>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={revoking !== null}
                  onClick={() => handleRevokeAndLogin(d.id)}>
                  {revoking === d.id ? '登出中...' : '登出并登录'}
                </Button>
              </div>
            ))}
          </ScrollRegion>
          <Button type="button" variant="ghost" className="w-full h-9" disabled={busy} onClick={() => setDeviceLimit(null)}>
            返回
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} data-form-mode={mode} className={startup ? undefined : 'px-6 pb-6 pt-3 space-y-3.5'}>
          {/* 显示名称 */}
          {mode === 'register' && (
            <div className="space-y-1.5">
              <Label htmlFor={displayNameId} className="text-xs font-medium flex items-center gap-1">
                <User size={12} aria-hidden />显示名称
              </Label>
              <Input id={displayNameId} value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="你的名字" className="h-9" required />
            </div>
          )}

          {/* 邮箱 */}
          <div className="space-y-1.5">
            <Label htmlFor={emailId} className="text-xs font-medium flex items-center gap-1">
              <Mail size={12} aria-hidden />邮箱
            </Label>
            <Input ref={emailField} id={emailId} type="email" autoComplete="username" value={email}
              onChange={(e) => { setEmail(e.target.value); if (otpToken) resetOtp() }}
              placeholder="you@example.com" className="h-9" required disabled={otpBusy || loading} />
          </div>

          {mode === 'register' && (
            <RegistrationProof method={method} busy={busy}
              onSwitch={() => setMethod(method === 'email' ? 'invite' : 'email')}
              inviteCode={inviteCode} onInviteChange={setInviteCode}
              otpCode={otpCode} hasOtp={!!otpToken} verified={otpVerified}
              resendRemaining={resendRemaining} onSend={handleSendOtp}
              onOtpChange={code => {
                setOtpCode(code)
                setOtpVerified(false)
                if (code.length === 6) void handleVerifyOtp(code)
              }} />
          )}

          {/* 密码 */}
          <div className="space-y-1.5">
            <Label htmlFor={passwordId} className="text-xs font-medium flex items-center gap-1">
              <Lock size={12} aria-hidden />密码
            </Label>
            <div className="relative">
              <Input id={passwordId} data-field="password" type={showPassword ? 'text' : 'password'} value={password}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'login' ? '输入密码' : '至少 8 位，含大小写字母和数字'}
                className={startup ? 'password-input' : 'h-9 pr-10'} required />
              <button
                type="button"
                className={startup ? 'reveal' : 'absolute inset-y-0 right-1 grid w-8 place-items-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus'}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? <EyeOff size={startup ? 17 : 15} aria-hidden /> : <Eye size={startup ? 17 : 15} aria-hidden />}
              </button>
            </div>
          </div>

          {/* 提交按钮 */}
          <Button type="submit" className="w-full h-10 mt-2" disabled={busy || (mode === 'register' && method === 'pending')}>
            {loading
              ? (mode === 'login' ? '登录中...' : '注册中...')
              : mode === 'login' ? '登录' : '创建账户'}
            {startup && !loading && <ArrowRight size={18} aria-hidden />}
          </Button>
        </form>
      )}
      {startup?.footer(busy)}
    </>
  )
}

type RegistrationMethod = 'pending' | 'email' | 'invite' | 'invite-only'

interface RegistrationProofProps {
  method: RegistrationMethod
  busy: boolean
  onSwitch: () => void
  inviteCode: string
  onInviteChange: (code: string) => void
  otpCode: string
  onOtpChange: (code: string) => void
  hasOtp: boolean
  verified: boolean
  resendRemaining: number
  onSend: () => void
}

/** 两种凭据占同一行；在切换时保留当前邮箱的验证进度和重发倒计时。 */
export function RegistrationProof({
  method, busy, onSwitch, inviteCode, onInviteChange, otpCode, onOtpChange,
  hasOtp, verified, resendRemaining, onSend,
}: RegistrationProofProps): React.ReactElement {
  const idPrefix = React.useId()
  const otpId = `${idPrefix}-email-otp`
  const inviteId = `${idPrefix}-invite-code`
  const fieldGroupId = `${idPrefix}-proof-field`

  if (method === 'pending') {
    return <p role="status" className="text-xs text-muted-foreground">正在获取注册方式…</p>
  }
  const email = method === 'email'
  return (
    <div className="registration-proof space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={email ? otpId : inviteId} className="flex items-center gap-1 text-xs font-medium">
          {email ? '邮箱验证码' : <><Ticket size={12} aria-hidden />邀请码</>}
        </Label>
        {method !== 'invite-only' && (
          <button type="button" aria-expanded={!email} aria-controls={fieldGroupId} disabled={busy}
            className="inline-flex items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus"
            onClick={onSwitch}>
            {email ? '我有邀请码' : '使用邮箱验证'}
            <ChevronDown size={13} aria-hidden className={email ? undefined : 'rotate-180'} />
          </button>
        )}
      </div>
      <div id={fieldGroupId} data-registration-proof-field className="flex items-center gap-2">
        {!email ? (
          <Input id={inviteId} data-field="invite-code" value={inviteCode} onChange={e => onInviteChange(e.target.value)}
            placeholder="输入邀请码" className="h-9" required disabled={busy} />
        ) : verified ? (
          <>
            <output id={otpId} data-field="email-otp" className="inline-flex h-9 flex-1 items-center gap-1.5 text-sm font-medium">
              <CheckCircle2 size={16} aria-hidden />邮箱已验证
            </output>
            {resendRemaining === 0 && (
              <button type="button" disabled={busy} onClick={onSend} className="text-xs text-muted-foreground hover:underline">重新发送</button>
            )}
          </>
        ) : (
          <>
            <Input id={otpId} data-field="email-otp" value={otpCode} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
              onChange={e => onOtpChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="6 位验证码" className="h-9 min-w-0 tracking-widest" disabled={!hasOtp} readOnly={busy} />
            <Button type="button" variant="outline" size="sm" className="h-9 shrink-0" onClick={onSend}
              disabled={busy || resendRemaining > 0}>
              {resendRemaining > 0 ? `${resendRemaining}s 后重发` : hasOtp ? '重新发送' : '发送验证码'}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
