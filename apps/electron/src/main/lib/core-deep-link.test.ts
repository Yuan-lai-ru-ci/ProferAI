import { expect, test } from 'bun:test'
import { decodeCoreInvitation, encodeCoreInvitation } from './core-invitation'
import { decodeCorePairLink, handleCorePairLink, readCorePairLinkFromArgv, shouldAutoSelectPairLink } from './core-deep-link'

function invitationFixture() {
  return encodeCoreInvitation({
    version: 1,
    coreId: 'core-deep-link',
    name: '构建机',
    endpoints: ['https://192.0.2.10:50221'],
    pin: { algorithm: 'spki-sha256', value: `sha256/${'A'.repeat(43)}=` },
    invitationToken: 'B'.repeat(43),
    expiresAt: Date.now() + 300_000,
    bindingTtlSeconds: 86_400,
  })
}

test('IPC 漏传或误传邀请时与空字符串返回同一提示', () => {
  for (const input of [undefined, null, {}, 42, '   ']) {
    expect(() => decodeCoreInvitation(input)).toThrow('Core 邀请无效或已过期，请重新生成')
  }
})

test('从 argv 提取配对深链并忽略其他参数', () => {
  const link = invitationFixture()
  expect(readCorePairLinkFromArgv(['/Applications/Profer.app', '--flag', link])).toBe(link)
  expect(readCorePairLinkFromArgv(['/Applications/Profer.app', 'file.profer-backup'])).toBeUndefined()
})

test('解码合法邀请；非法/过期链接给出原因', () => {
  const decoded = decodeCorePairLink(invitationFixture())
  expect('invitation' in decoded && decoded.invitation.coreId).toBe('core-deep-link')
  const invalidB64 = decodeCorePairLink('profer://core-pair#not-base64')
  expect('reason' in invalidB64 && invalidB64.reason).toContain('无效')
  const foreign = decodeCorePairLink('https://example.com')
  expect('reason' in foreign && foreign.reason).toContain('不是 Profer 配对链接')
})

test('配对深链只在没有任何远程内核时自动切换', () => {
  expect(shouldAutoSelectPairLink({ targets: [] })).toBe(true)
  expect(shouldAutoSelectPairLink({ targets: [{ kind: 'local' }] })).toBe(true)
  expect(shouldAutoSelectPairLink({ targets: [{ kind: 'local' }, { kind: 'remote' }] })).toBe(false)
  expect(shouldAutoSelectPairLink({ targets: [{ kind: 'remote' }] })).toBe(false)
})

test('handleCorePairLink：合法链接调用配对并回传邀请；错误不调用配对', async () => {
  const link = invitationFixture()
  const paired: string[] = []
  const ok = await handleCorePairLink(link, async invitation => { paired.push(invitation) })
  expect(ok.status).toBe('paired')
  expect(paired).toEqual([link])

  const invalid = await handleCorePairLink('profer://core-pair#broken', async invitation => { paired.push(invitation) })
  expect(invalid.status).toBe('invalid')
  expect(paired).toHaveLength(1)
  expect((await handleCorePairLink('profer://other', async () => {})).status).toBe('ignored')
})