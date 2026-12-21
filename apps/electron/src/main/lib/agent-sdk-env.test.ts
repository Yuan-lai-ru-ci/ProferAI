import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { createElectronProviderQueryPreparation } from './agent-runtime-provider-preparation'
import type { AgentRuntimeEnv } from './agent-runtime-env'

const credentials = {
  apiKey: 'session-only-secret',
  baseUrl: 'https://gateway.example/v1',
  provider: 'anthropic' as const,
  forceBearerAuth: false,
}

describe('新链 provider preparation 的 env 传递', () => {
  test('退役引擎在生成任何进程环境之前被拒绝', async () => {
    const preparation = createElectronProviderQueryPreparation()
    await expect(preparation.prepare(
      { sessionId: 'session-1', prompt: 'hello', runtime: 'claude', cwd: '/tmp/workspace' },
      { credentials }, new AbortController().signal,
    )).rejects.toMatchObject({ code: 'AGENT_EXECUTION_REJECTED' })
  })

  test('Given Pi runtime When provider preparation Then runtimeEnv 经宿主解析后传给 provider（同源实现）', async () => {
    const fixture: AgentRuntimeEnv = {
      env: { PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      shellKind: 'posix',
      shellPath: '/bin/bash',
    }
    const calls: Array<{ sessionId: string; cwd: string }> = []
    const preparation = createElectronProviderQueryPreparation({
      resolveRuntimeEnv: async (input) => {
        calls.push({ sessionId: input.sessionId, cwd: input.cwd })
        return { ...fixture, env: { ...fixture.env } }
      },
    })
    const options = await preparation.prepare(
      { sessionId: 'session-1', prompt: 'hello', runtime: 'pi', cwd: '/tmp/workspace' },
      { credentials },
      new AbortController().signal,
    ) as Record<string, unknown>

    expect(calls).toEqual([{ sessionId: 'session-1', cwd: '/tmp/workspace' }])
    expect(options.runtimeEnv).toEqual(fixture)
    expect(options.cwd).toBe('/tmp/workspace')
  })

  test('Given Pi runtime 没有 cwd When provider preparation Then 用用户主目录而不是 process.cwd()', async () => {
    const calls: Array<string> = []
    const preparation = createElectronProviderQueryPreparation({
      resolveRuntimeEnv: async (input) => {
        calls.push(input.cwd)
        return { env: {}, shellKind: 'posix' }
      },
    })
    await preparation.prepare(
      { sessionId: 'session-1', prompt: 'hello', runtime: 'pi' },
      { credentials },
      new AbortController().signal,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe(homedir())
    expect(calls[0]).not.toBe(process.cwd())
  })
})
