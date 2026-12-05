import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreChatTools } from './chat-tools'

const roots: string[] = []
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }) })

function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), 'core-chat-tools-'))
  roots.push(configDir)
  return { configDir, tools: createCoreChatTools(configDir) }
}

/** 只替换确切的网络调用；凭据与配置读写仍然走真实文件系统。 */
async function withFetch<T>(impl: typeof globalThis.fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try { return await run() } finally { globalThis.fetch = original }
}

const okSearch = (async () => new Response(JSON.stringify({ results: [{ title: 'Profer', url: 'https://example.invalid', content: 'ok' }] }), { headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch

describe('Core Chat 工具凭据', () => {
  test('Given 未配置凭据 When 列目录与测试 Then 不可用且不发起网络请求', async () => {
    const { configDir, tools } = fixture()
    const list = await tools.operation('list', []) as Array<{ meta: { id: string }; enabled: boolean; available: boolean }>
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ enabled: true, available: false })
    let called = false
    await withFetch((async () => { called = true; return new Response('{}') }) as unknown as typeof globalThis.fetch, async () => {
      expect(await tools.test(['web-search'])).toEqual({ success: false, message: '尚未配置 Tavily API Key' })
    })
    expect(called).toBe(false)
    expect(() => readFileSync(join(configDir, 'web-search.json'))).toThrow()
  })

  test('Given 写入凭据 When 落盘 Then 0600 且列目录变为可用', async () => {
    const { configDir, tools } = fixture()
    const list = await tools.operation('update_credentials', ['web-search', { apiKey: '  tvly-test-key  ' }]) as Array<{ available: boolean }>
    expect(list[0]!.available).toBe(true)
    const file = join(configDir, 'web-search.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ apiKey: 'tvly-test-key' })
    // Windows 的 stat mode 不表示 NTFS ACL。
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('Given Core 已禁用服务 When 只换凭据 Then 保留 enabled:false', async () => {
    const { configDir, tools } = fixture()
    writeFileSync(join(configDir, 'web-search.json'), JSON.stringify({ enabled: false }))
    const list = await tools.operation('update_credentials', ['web-search', { apiKey: 'tvly-test-key' }]) as Array<{ available: boolean }>
    expect(list[0]!.available).toBe(false)
    expect(JSON.parse(readFileSync(join(configDir, 'web-search.json'), 'utf8'))).toEqual({ apiKey: 'tvly-test-key', enabled: false })
    expect(await tools.test(['web-search'])).toEqual({ success: false, message: '当前 Core 已禁用联网搜索' })
  })

  test('Given 非法参数 When 写凭据 Then 拒绝且不触碰文件', async () => {
    const { configDir, tools } = fixture()
    for (const args of [
      ['other-tool', { apiKey: 'k' }],
      ['web-search', { apiKey: 'k', extra: 'x' }],
      ['web-search', { apiKey: 1 }],
      ['web-search', {}],
      ['web-search', { apiKey: 'k'.repeat(501) }],
    ]) {
      // operation 是同步写入；同步抛错才会避免落盘，不能用 rejects 匹配。
      expect(() => tools.operation('update_credentials', args as unknown[])).toThrow('Core Chat 工具凭据')
    }
    expect(() => readFileSync(join(configDir, 'web-search.json'))).toThrow()
  })

  test('Given 已有凭据 When 传空串 Then 清除并回到不可用', async () => {
    const { configDir, tools } = fixture()
    await tools.operation('update_credentials', ['web-search', { apiKey: 'tvly-test-key' }])
    const list = await tools.operation('update_credentials', ['web-search', { apiKey: '' }]) as Array<{ available: boolean }>
    expect(list[0]!.available).toBe(false)
    expect(JSON.parse(readFileSync(join(configDir, 'web-search.json'), 'utf8'))).toEqual({})
  })

  test('Given 已配置凭据 When 测试连接 Then 由 Core 发请求并返回结论', async () => {
    const { tools } = fixture()
    await tools.operation('update_credentials', ['web-search', { apiKey: 'tvly-test-key' }])
    let authorization = ''
    await withFetch((async (_url: unknown, init?: RequestInit) => {
      authorization = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
      return await okSearch(_url as never, init)
    }) as unknown as typeof globalThis.fetch, async () => {
      const result = await tools.test(['web-search'])
      expect(result.success).toBe(true)
      expect(result.message).toContain('连接成功')
    })
    expect(authorization).toBe('Bearer tvly-test-key')
  })

  test('Given 上游拒绝 When 测试连接 Then 返回失败消息且不含凭据', async () => {
    const { tools } = fixture()
    await tools.operation('update_credentials', ['web-search', { apiKey: 'tvly-secret-key' }])
    await withFetch((async () => new Response('unauthorized', { status: 401 })) as unknown as typeof globalThis.fetch, async () => {
      const result = await tools.test(['web-search'])
      expect(result.success).toBe(false)
      expect(result.message).toContain('401')
      expect(result.message).not.toContain('tvly-secret-key')
    })
  })
})
