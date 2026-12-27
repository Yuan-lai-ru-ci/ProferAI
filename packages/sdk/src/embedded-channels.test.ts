import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexOAuthCredentials } from '@profer/shared'
import { acquireCoreExecutionLock } from '@profer/session-store/execution-lock'
import { readChannelStore } from '@profer/session-store/channel-store'
import { openTerminal, type ProferChannelConfig } from './embedded'
import { listCodexModels } from '@profer/agent-provider-pi/pi/model-registry'
import { embeddedChannels } from './embedded-channels'
import { ModelRuntime, createScriptedTransport } from '../../agent-provider-pi/test/pi-scripted-transport'

const credentials = { access: 'access-fixture', refresh: 'rotate-fixture', expires: Date.now() + 3600_000, accountId: 'local' }
const models = [{ ...(await listCodexModels())[0]!, enabled: true }]
const codex: ProferChannelConfig = { id: 'codex', name: 'Codex', enabled: true, provider: 'openai-codex', apiKey: '', credentialMode: 'oauth', codexOAuthCredentials: credentials, models }

test('两个独立实例并行管理渠道，Codex 加密、真实 Pi 多轮调用、退出后已有窗口不再启用', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'profer-parallel-'))
  const a = await openTerminal({ configDir }), b = await openTerminal({ configDir })
  const transport = createScriptedTransport([{ pending: true }, { textChunks: ['ok'] }])
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const started = Promise.withResolvers<void>()
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
    started.resolve()
    return transport.streamSimple(...args)
  }
  try {
    expect(() => acquireCoreExecutionLock(configDir)).toThrow()
    const id = await a.channels.add({ name: 'api', baseUrl: 'http://127.0.0.1:1', enabled: true, apiKey: 'old', provider: 'deepseek', models })
    await b.channels.saveCodex(codex)
    expect(await a.channels.list()).toHaveLength(2)
    await a.channels.rotate(id, 'updated')
    await expect(a.channels.rotate('codex', 'invalid')).rejects.toThrow()
    expect(JSON.stringify(await a.channels.list())).not.toContain('rotate-fixture')
    expect(JSON.stringify(await a.channels.list())).not.toContain('access-fixture')
    expect(readFileSync(join(configDir, 'channels.enc.json'), 'utf8')).not.toContain('rotate-fixture')
    const ws = await a.workspaces.resolveDirectory()
    const create = () => b.sessions.create({ workspaceId: ws.id, channelId: 'codex' })
    const first = await create(), second = await create()
    const query = (sessionId: string) => ({ sessionId, requestId: crypto.randomUUID(), prompt: 'offline' })
    const active = await a.runs.start(query(first.id))
    await Promise.race([started.promise, active.result().then(r => { throw Error(r.error ?? '未启动模型') })])
    const blocked = await b.runs.start(query(first.id))
    expect((await blocked.result()).status).toBe('failed')
    await expect(b.sessions.configure(first.id, { title: 'no' })).rejects.toThrow()
    const parallel = await b.runs.start(query(second.id))
    expect(await parallel.result()).toMatchObject({ status: 'completed', text: 'ok' })
    await active.cancel()
    expect((await active.result()).status).toBe('stopped')
    await b.channels.logoutCodex('codex')
    expect(await a.channels.list()).toHaveLength(1)
    expect(readChannelStore(configDir)).toMatchObject([{ id, apiKey: 'updated' }])
    await expect(create()).rejects.toThrow()
  } finally {
    transport.releasePending()
    proto.stream = stream; proto.streamSimple = streamSimple
    await Promise.all([a.close(), b.close()])
    const release = acquireCoreExecutionLock(configDir)
    try { await expect(openTerminal({ configDir })).rejects.toThrow('同一配置根') } finally { release() }
    rmSync(configDir, { recursive: true, force: true })
  }
})


test('同一 Codex 渠道并发刷新只交换一次；退出登录后迟到刷新不得写回', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'profer-refresh-'))
  const host = await openTerminal({ configDir })
  try {
    await host.channels.saveCodex(codex)
    const a = embeddedChannels(configDir), b = embeddedChannels(configDir)
    let refreshed = 0
    const refresh = async (before: CodexOAuthCredentials) => {
      if (before.access === 'new') return undefined
      refreshed++
      return { ...before, access: 'new', refresh: 'rotated' }
    }
    const both = await Promise.all([a.modifyCodex('codex', refresh), b.modifyCodex('codex', refresh)])
    expect(refreshed).toBe(1)
    expect(both.map(c => c.access)).toEqual(['new', 'new'])
    await expect(a.modifyCodex('codex', async current => {
      await host.channels.logoutCodex('codex')
      return { ...current, access: 'late' }
    })).rejects.toThrow('重新登录')
    expect(readChannelStore(configDir)).toEqual([])
  } finally { await host.close(); rmSync(configDir, { recursive: true, force: true }) }
})
