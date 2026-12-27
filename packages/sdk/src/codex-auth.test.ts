import { expect, test } from 'bun:test'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTerminal } from './embedded'
import { loginCodex } from './codex-auth'
import { readChannelStore } from '@profer/session-store/channel-store'

// 只替换 HTTP 传输，不接触任何用户登录态，覆盖 Pi 实际设备码与授权交换。
test('Pi 设备码登录：取消、上游错误脱敏、成功加密保存，凭据不写入 Pi 全局目录', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'profer-login-'))
  const terminal = await openTerminal({ configDir })
  const original = globalThis.fetch
  const abort = new AbortController()
  let mode = 'error'
  const paths: string[] = []
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline' } })).toString('base64')
  const fakeFetch = async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname
    paths.push(path)
    if (mode === 'error') return new Response('secret-from-upstream', { status: 400 })
    if (path.endsWith('/usercode')) return Response.json({ user_code: 'TEST-CODE', device_auth_id: 'fixture', interval: 0 })
    if (path.endsWith('/deviceauth/token')) return Response.json({ authorization_code: 'offline', code_verifier: 'offline' })
    if (path === '/oauth/token') return Response.json({ access_token: `fixture.${payload}.fixture`, refresh_token: 'refresh-only', expires_in: 3600 })
    throw Error('unexpected request')
  }
  globalThis.fetch = Object.assign(fakeFetch, { preconnect: original.preconnect })
  try {
    const save = terminal.channels.saveCodex
    const show = (url: string, code: string) => { expect(url).toBe('https://auth.openai.com/codex/device'); expect(code).toBe('TEST-CODE') }
    await expect(loginCodex(save, { show, model: 'no-such-model' })).rejects.toThrow('模型')
    expect(paths).toEqual([])
    await expect(loginCodex(save, { show })).rejects.toThrow(/^Codex 授权未完成，请检查网络或设备码登录设置后重试。$/)
    mode = 'ok'
    await expect(loginCodex(save, { show: () => abort.abort(), signal: abort.signal })).rejects.toThrow('取消')
    expect(existsSync(join(configDir, 'channels.enc.json'))).toBe(false)
    const selection = await loginCodex(save, { show })
    expect(paths.slice(-3)).toEqual(['/api/accounts/deviceauth/usercode', '/api/accounts/deviceauth/token', '/oauth/token'])
    expect(readChannelStore(configDir)).toMatchObject([{ id: selection.channelId, apiKey: '', provider: 'openai-codex', codexOAuthCredentials: { accountId: 'offline' } }])
    expect(JSON.stringify(await terminal.channels.list())).not.toContain('refresh-only')
    expect(selection.modelId).toBeTruthy()
    expect(existsSync(join(configDir, 'pi', 'auth.json'))).toBe(false)
  } finally { globalThis.fetch = original; await terminal.close(); rmSync(configDir, { recursive: true, force: true }) }
})
