import { expect, mock, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
mock.module('jotai', () => ({ useAtom: () => [null, () => {}] }))
mock.module('@/atoms/identity-atoms', () => ({ authStatusAtom: {} }))
const Slot = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
mock.module('@profer/ui/primitives/dialog', () => ({ Dialog: Slot, DialogContent: Slot, DialogHeader: Slot, DialogTitle: Slot, DialogDescription: Slot }))
const { LoginDialog, RegistrationProof } = await import('./LoginDialog')
test('Given 初始登录 When 渲染 Then 模式组命名且选中状态在真实按钮上', () => {
  const html = renderToStaticMarkup(<LoginDialog open onOpenChange={() => {}} />)
  expect(html).toContain('role="group" aria-label="账户访问方式"')
  const buttons = html.match(/<button[^>]*aria-pressed="(?:true|false)"[^>]*>/g) ?? []
  expect(buttons).toHaveLength(2)
  expect(buttons[0]).toContain('aria-pressed="true"')
  expect(buttons[1]).toContain('aria-pressed="false"')
  for (const button of buttons) expect(button).toContain('focus-visible:ring-2')
  expect(html).toContain('使用你的个人 AI 工作空间与账户额度')
})

function renderProof(method: React.ComponentProps<typeof RegistrationProof>['method'], verified = false) {
  return renderToStaticMarkup(<RegistrationProof method={method} busy={false} onSwitch={() => {}}
    inviteCode="" onInviteChange={() => {}} otpCode="" onOtpChange={() => {}} hasOtp={false}
    verified={verified} resendRemaining={0} onSend={() => {}} />)
}

test('公开注册默认展示邮箱验证码，邀请码收起；读取配置时不闪现必填邀请码', () => {
  const email = renderProof('email')
  expect(email).toContain('发送验证码')
  expect(email).toContain('我有邀请码')
  expect(email).toContain('aria-expanded="false"')
  expect(email).not.toContain('data-field="invite-code"')
  expect(renderProof('pending')).not.toContain('邀请码')
})

test('展开后只用邀请码，公开注册可切回；仅限邀请时不提供邮箱验证码入口', () => {
  const invite = renderProof('invite')
  expect(invite).toContain('使用邮箱验证')
  expect(invite).toContain('aria-expanded="true"')
  for (const html of [invite, renderProof('invite-only')]) {
    expect(html).toMatch(/<input[^>]*data-field="invite-code"[^>]*required/)
    expect(html).not.toContain('发送验证码')
    expect(html).not.toContain('data-field="email-otp"')
  }
  expect(renderProof('invite-only')).not.toContain('使用邮箱验证')
})

test('邮箱验证成功后仍可重新发码，不再展示验证码输入框', () => {
  const html = renderProof('email', true)
  expect(html).toContain('邮箱已验证')
  expect(html).toContain('重新发送')
  expect(html).not.toContain('<input')
})
