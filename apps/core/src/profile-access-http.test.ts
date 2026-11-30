import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

interface Reply { status: number; body: Record<string, unknown> }

function reply(response: Response): Promise<Reply> {
  return response.json().then(body => ({ status: response.status, body: body as Record<string, unknown> }))
}

test('用户档案密码：owner 设置，配对凭密码读写，能力随密码状态变化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'profer-profile-http-'))
  const runtime = createCoreAgentRuntime({ configDir: dir, workspaceRoot: join(dir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  const owner = createCoreServer({ version: 'profile-http', runtime, apiKey: 'owner-fixture' })
  const paired = createCoreServer({ version: 'profile-http', runtime, authorizeRequest: () => true })
  let ownerServer: Server | undefined, pairedServer: Server | undefined
  try {
    await listenCoreServer(owner, '127.0.0.1', 0); ownerServer = owner
    await listenCoreServer(paired, '127.0.0.1', 0); pairedServer = paired
    const ownerBase = `http://127.0.0.1:${(owner.address() as AddressInfo).port}`
    const pairedBase = `http://127.0.0.1:${(paired.address() as AddressInfo).port}`
    const ownerCall = (path: string, body?: unknown): Promise<Reply> => fetch(`${ownerBase}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer owner-fixture', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(reply)
    const pairedCall = (path: string, body?: unknown): Promise<Reply> => fetch(`${pairedBase}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(reply)
    const pairedCapabilities = async (): Promise<string[]> => ((await pairedCall('/identity')).body as { capabilities: string[] }).capabilities
    const profileCall = (body: Record<string, unknown>): Promise<Reply> => pairedCall('/domain/operations', { operation: 'getUserProfile', args: [], ...body })

    // 未设置密码：能力不下发，配对读写都被拒绝，owner 正常。
    expect(await ownerCall('/profile/access')).toEqual({ status: 200, body: { configured: false, owner: true } })
    expect(await pairedCall('/profile/access')).toEqual({ status: 200, body: { configured: false, owner: false } })
    expect((await pairedCapabilities()).filter(value => value.startsWith('domain.getUserProfile'))).toEqual([])
    expect((await pairedCall('/profile/access', { password: 'blocked-password' })).status).toBe(403)
    expect(await profileCall({})).toMatchObject({ status: 403, body: { code: 'PROFILE_ACCESS_NOT_CONFIGURED' } })
    expect(await ownerCall('/domain/operations', { operation: 'getUserProfile', args: [] })).toMatchObject({ status: 200, body: { result: { userName: expect.any(String) } } })

    // owner 设置密码后：配对能力出现，缺密码/错密码被拒绝，正确密码可读可写。
    const configured = await ownerCall('/profile/access', { password: 'correct-horse-1' })
    expect(configured.status).toBe(200)
    expect(configured.body).toMatchObject({ configured: true })
    expect(await pairedCall('/profile/access')).toMatchObject({ status: 200, body: { configured: true, owner: false } })
    const capabilities = await pairedCapabilities()
    expect(capabilities).toContain('domain.getUserProfile.v1')
    expect(capabilities).toContain('domain.updateUserProfile.v1')
    expect(await profileCall({})).toMatchObject({ status: 403, body: { code: 'PROFILE_ACCESS_REQUIRED' } })
    expect(await profileCall({ profilePassword: 'wrong-password' })).toMatchObject({ status: 403, body: { code: 'PROFILE_ACCESS_DENIED' } })
    expect(await profileCall({ profilePassword: 'correct-horse-1' })).toMatchObject({ status: 200, body: { result: { userName: expect.any(String) } } })
    const updated = await pairedCall('/domain/operations', { operation: 'updateUserProfile', args: [{ userName: '远程改名' }], profilePassword: 'correct-horse-1' })
    expect(updated).toMatchObject({ status: 200, body: { result: { userName: '远程改名' } } })
    expect(await profileCall({ profilePassword: 'correct-horse-1' })).toMatchObject({ status: 200, body: { result: { userName: '远程改名' } } })
    // owner 永远不需要密码。
    expect(await ownerCall('/domain/operations', { operation: 'getUserProfile', args: [] })).toMatchObject({ status: 200, body: { result: { userName: '远程改名' } } })
    // 密码字段只允许出现在档案操作上。
    expect((await pairedCall('/domain/operations', { operation: 'archivedCounts', args: [], profilePassword: 'correct-horse-1' })).status).toBe(400)

    // owner 清除密码：能力收回，配对重新不可用。
    expect(await ownerCall('/profile/access', { password: null })).toEqual({ status: 200, body: { configured: false } })
    expect((await pairedCapabilities()).filter(value => value.startsWith('domain.getUserProfile'))).toEqual([])
    expect(await profileCall({ profilePassword: 'correct-horse-1' })).toMatchObject({ status: 403, body: { code: 'PROFILE_ACCESS_NOT_CONFIGURED' } })
  } finally {
    if (ownerServer) await closeCoreServer(ownerServer)
    if (pairedServer) await closeCoreServer(pairedServer)
    await runtime.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('用户档案密码：配对连续输错后短暂锁定，正确密码也被拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'profer-profile-lock-'))
  const runtime = createCoreAgentRuntime({ configDir: dir, workspaceRoot: join(dir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  const owner = createCoreServer({ version: 'profile-lock', runtime, apiKey: 'owner-fixture' })
  const paired = createCoreServer({ version: 'profile-lock', runtime, authorizeRequest: () => true })
  let ownerServer: Server | undefined, pairedServer: Server | undefined
  try {
    await listenCoreServer(owner, '127.0.0.1', 0); ownerServer = owner
    await listenCoreServer(paired, '127.0.0.1', 0); pairedServer = paired
    const ownerBase = `http://127.0.0.1:${(owner.address() as AddressInfo).port}`
    const pairedBase = `http://127.0.0.1:${(paired.address() as AddressInfo).port}`
    await fetch(`${ownerBase}/profile/access`, { method: 'POST', headers: { authorization: 'Bearer owner-fixture', 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct-horse-1' }) })
    const attempt = async (password: string, credential = 'device-a') => reply(await fetch(`${pairedBase}/domain/operations`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ operation: 'getUserProfile', args: [], profilePassword: password }),
    }))
    for (let index = 0; index < 4; index++) expect((await attempt('wrong-password')).body.code).toBe('PROFILE_ACCESS_DENIED')
    expect(await attempt('wrong-password')).toMatchObject({ status: 403, body: { code: 'PROFILE_ACCESS_LOCKED' } })
    expect(await attempt('correct-horse-1')).toMatchObject({ status: 429, body: { code: 'PROFILE_ACCESS_LOCKED' } })
    // 锁定按连接凭据计数：同一来源地址上的另一台配对设备不受连坐。
    expect(await attempt('correct-horse-1', 'device-b')).toMatchObject({ status: 200, body: { result: { userName: expect.any(String) } } })
  } finally {
    if (ownerServer) await closeCoreServer(ownerServer)
    if (pairedServer) await closeCoreServer(pairedServer)
    await runtime.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)