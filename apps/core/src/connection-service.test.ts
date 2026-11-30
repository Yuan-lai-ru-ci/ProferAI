import { test, expect } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreConnectionService } from './connection-service'

test('邀请一次消费、两客户端独立撤销、身份和授权跨重启持久化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-connection-'))
  try {
    const service = await CoreConnectionService.open(dir, 'core-test')
    const a = service.invite(['127.0.0.1'])
    const first = service.pair(a.invitationToken, 'Mac')
    expect(() => service.pair(a.invitationToken, 'again')).toThrow()
    const second = service.pair(service.invite(['127.0.0.1']).invitationToken, 'Windows')
    expect(service.authenticate(first.credential)).toBe(first.bindingId)
    expect(readFileSync(join(dir, 'core-connection.json'), 'utf8')).not.toContain(first.credential)
    service.revoke(first.bindingId)
    expect(service.authenticate(first.credential)).toBeUndefined()
    const restored = await CoreConnectionService.open(dir, 'core-test')
    expect(restored.state().pin).toEqual(service.state().pin)
    expect(restored.authenticate(second.credential)).toBe(second.bindingId)
    expect(() => service.pair('invalid', 'bad')).toThrow()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('过期邀请拒绝消费，关闭共享使未消费邀请失效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-invite-expiry-'))
  const now = Date.now
  try {
    const service = await CoreConnectionService.open(dir, 'expiry-core')
    const invite = service.invite(['127.0.0.1'])
    Date.now = () => invite.expiresAt + 1
    expect(() => service.pair(invite.invitationToken, 'late')).toThrow()
    Date.now = now
    const next = service.invite(['127.0.0.1'])
    service.setSharing(false)
    expect(() => service.pair(next.invitationToken, 'disabled')).toThrow()
  } finally { Date.now = now; rmSync(dir, { recursive: true, force: true }) }
})

test('邀请时长只接受四种选项，默认五分钟且各时长到期不可消费', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-invite-ttl-'))
  const now = Date.now
  try {
    const service = await CoreConnectionService.open(dir, 'ttl-core')
    const start = now()
    Date.now = () => start
    expect(service.invite(['127.0.0.1']).expiresAt).toBe(start + 300_000)
    for (const ttl of [60, 300, 1800, 3600, 86400, 2592000]) {
      const invitation = service.invite(['127.0.0.1'], 'Custom', ttl)
      expect(invitation.expiresAt).toBe(start + ttl * 1000)
      Date.now = () => invitation.expiresAt
      expect(() => service.pair(invitation.invitationToken, 'expired')).toThrow()
      Date.now = () => start
    }
    for (const ttl of [0, -1, 59, 2592001, 300.5, NaN, Infinity, '300', null]) {
      expect(() => service.invite(undefined, undefined, ttl as number)).toThrow('邀请时长无效')
    }
  } finally { Date.now = now; rmSync(dir, { recursive: true, force: true }) }
})

test('绑定从配对时计时，最长30天，到期拒绝且保留历史；重启兼容旧无期授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-binding-ttl-'))
  const now = Date.now
  let service: CoreConnectionService | undefined
  try {
    service = await CoreConnectionService.open(dir, 'binding-core')
    const start = now()
    Date.now = () => start
    for (const invalid of [0, -1, 59, 2592001, NaN, Infinity, '60']) {
      expect(() => service!.invite(undefined, undefined, 300, invalid as number)).toThrow('连接期限无效')
    }
    const invitation = service.invite(['127.0.0.1'], undefined, 300, 60)
    Date.now = () => start + 1000
    const paired = service.pair(invitation.invitationToken, 'minute')
    expect(paired.expiresAt).toBe(start + 61000)
    expect(service.authenticate(paired.credential)).toBe(paired.bindingId)
    Date.now = () => paired.expiresAt!
    expect(service.authenticate(paired.credential)).toBeUndefined()
    expect(service.state().bindings).toContainEqual(expect.objectContaining({ id: paired.bindingId, expiresAt: paired.expiresAt }))
    const month = service.pair(service.invite(['127.0.0.1'], undefined, 300, 2592000).invitationToken, 'month')
    expect(month.expiresAt).toBe(Date.now() + 2592000000)
    service.close()
    service = await CoreConnectionService.open(dir, 'binding-core')
    expect(service.authenticate(paired.credential)).toBeUndefined()
    expect(service.authenticate(month.credential)).toBe(month.bindingId)
    const file = join(dir, 'core-connection.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    delete data.bindings.find((binding: { id: string }) => binding.id === paired.bindingId).expiresAt
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 })
    service.close()
    service = await CoreConnectionService.open(dir, 'binding-core')
    expect(service.authenticate(paired.credential)).toBe(paired.bindingId)
  } finally { service?.close(); Date.now = now; rmSync(dir, { recursive: true, force: true }) }
})

test('30天计时切片，重启重排计时，close清理；旧邀请可解析', async () => {
  const { parseCoreConnectionInvitation, isCoreConnectionTtl } = await import('@profer/shared')
  const dir = mkdtempSync(join(tmpdir(), 'core-month-timer-'))
  const originalTimeout = globalThis.setTimeout
  const now = Date.now
  let service: CoreConnectionService | undefined
  const scheduled: Array<{ delay: number; tick: () => void; timer: ReturnType<typeof setTimeout> }> = []
  try {
    service = await CoreConnectionService.open(dir, 'month-core')
    const start = now()
    Date.now = () => start
    globalThis.setTimeout = ((callback: () => void, delay?: number) => {
      const timer = originalTimeout(() => {}, 2 ** 31 - 1)
      scheduled.push({ delay: delay!, tick: callback, timer })
      return timer
    }) as typeof setTimeout
    const invitation = service.invite(['127.0.0.1'], undefined, 2592000, 2592000)
    const legacy = { ...invitation }; delete legacy.bindingTtlSeconds
    expect(parseCoreConnectionInvitation(JSON.stringify(legacy)).bindingTtlSeconds).toBeUndefined()
    expect(() => parseCoreConnectionInvitation(JSON.stringify({ ...legacy, bindingTtlSeconds: 0 }))).toThrow()
    const result = service.pair(invitation.invitationToken, 'month')
    expect(scheduled.at(-1)?.delay).toBe(2 ** 31 - 1)
    Date.now = () => start + 2 ** 31 - 1
    scheduled.at(-1)!.tick()
    expect(scheduled.at(-1)?.delay).toBe(2592000000 - (2 ** 31 - 1))
    service.close()
    service = await CoreConnectionService.open(dir, 'month-core')
    expect(scheduled.at(-1)?.delay).toBe(result.expiresAt! - Date.now())
    let expired: string | undefined
    service.onRevoke(id => { expired = id })
    Date.now = () => result.expiresAt!
    scheduled.at(-1)!.tick()
    expect(expired).toBe(result.bindingId)
    expect(service.authenticate(result.credential)).toBeUndefined()
    for (const value of [60, 900, 2592000]) expect(isCoreConnectionTtl(value)).toBe(true)
    for (const value of [0, -1, NaN, '60', 60.5, 2592001]) expect(isCoreConnectionTtl(value)).toBe(false)
  } finally {
    service?.close(); for (const item of scheduled) clearTimeout(item.timer)
    globalThis.setTimeout = originalTimeout; Date.now = now; rmSync(dir, { recursive: true, force: true })
  }
})

test('邀请附加中继线路：HTTPS origin 合并去重，非法地址拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-connection-relay-'))
  try {
    const service = await CoreConnectionService.open(dir, 'core-relay')
    const invite = service.invite(['127.0.0.1'], 'relay', 300, 86_400, ['https://relay.example.com:8443'])
    expect(invite.endpoints).toContain('https://relay.example.com:8443')
    const duplicated = service.invite(['127.0.0.1'], undefined, 300, 86_400, ['https://relay.example.com:8443', 'https://relay.example.com:8443'])
    expect(duplicated.endpoints.filter(endpoint => endpoint === 'https://relay.example.com:8443')).toHaveLength(1)
    for (const invalid of ['http://relay.example.com:8443', 'https://user:pass@relay.example.com:8443', 'https://relay.example.com:8443/path', 'not-a-url']) {
      expect(() => service.invite(['127.0.0.1'], undefined, 300, 86_400, [invalid])).toThrow('附加地址无效')
    }
    service.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('配对落盘失败时回滚绑定并保留一次性邀请', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return // 只读目录对 root/Windows 不生效
  const dir = mkdtempSync(join(tmpdir(), 'core-pair-rollback-'))
  try {
    const service = await CoreConnectionService.open(dir, 'rollback-core')
    const invite = service.invite(['127.0.0.1'])
    chmodSync(dir, 0o500)
    expect(() => service.pair(invite.invitationToken, 'Mac')).toThrow()
    chmodSync(dir, 0o700)
    // 落盘失败没有消费邀请，也没有留下半截绑定；恢复可写后同一邀请仍可配对。
    expect(service.state().bindings).toHaveLength(0)
    const paired = service.pair(invite.invitationToken, 'Mac')
    expect(service.authenticate(paired.credential)).toBe(paired.bindingId)
  } finally {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('邀请端点截断到契约上限 32，且中继地址优先保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-invite-cap-'))
  try {
    const service = await CoreConnectionService.open(dir, 'cap-core')
    const addresses = Array.from({ length: 40 }, (_, index) => `10.0.0.${index + 1}`)
    const invite = service.invite(addresses, undefined, 300, 3600, ['https://relay.example.com'])
    expect(invite.endpoints).toHaveLength(32)
    expect(invite.endpoints[0]).toBe('https://relay.example.com')
    // Core 自己签发的邀请必须能通过共享契约解析。
    const { parseCoreConnectionInvitation } = await import('@profer/shared')
    expect(parseCoreConnectionInvitation(JSON.stringify(invite)).endpoints).toHaveLength(32)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
