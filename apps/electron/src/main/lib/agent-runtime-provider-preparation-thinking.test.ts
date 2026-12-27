/**
 * 新 runtime 链的思考档位传递（TUI `/thinking <level>` 的落地点）。
 *
 * 旧编排器（agent-orchestrator）一直把会话级 openAIThinkingLevel 解析成 Pi 的
 * thinkingLevel；新链（默认开启）此前完全没有这一步，于是桌面/TUI 把档位写进会话
 * 元数据也没有任何效果。这里锁三件事：
 *
 * 1. 会话级档位压过全局设置；
 * 2. 会话没有覆盖时回落到全局 agentThinking/agentEffort；
 * 3. provider 不支持 reasoning 时回退 off（由 resolvePiThinkingLevel 决定，这里只确认透传）。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'profer-thinking-preparation-'))
process.env.PROFER_CONFIG_DIR = root

let preparation: typeof import('./agent-runtime-provider-preparation')
let sessions: typeof import('./agent-session-manager')

const credentials = {
  apiKey: 'fixture-key',
  baseUrl: 'https://gateway.example/v1',
  provider: 'anthropic' as const,
  forceBearerAuth: false,
}

async function prepareFor(sessionId: string) {
  const port = preparation.createElectronProviderQueryPreparation({
    resolveRuntimeEnv: async () => ({ env: {}, shellKind: 'posix' }),
  })
  return await port.prepare(
    { sessionId, prompt: 'hello', runtime: 'pi', cwd: root } as never,
    { credentials },
    new AbortController().signal,
  ) as Record<string, unknown>
}

beforeAll(async () => {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'channels.json'), JSON.stringify({
    version: 1,
    channels: [{
      id: 'thinking-channel', name: 'thinking', enabled: true, createdAt: 1, updatedAt: 1,
      agentRuntimes: ['pi'], provider: 'anthropic', apiKey: 'unused',
      baseUrl: 'https://gateway.example/v1', agentBaseUrl: 'https://gateway.example/v1',
      models: [{ name: 'claude', id: 'claude-sonnet-4-5', enabled: true }],
    }],
  }))
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ agentThinking: { type: 'disabled' } }))
  preparation = await import('./agent-runtime-provider-preparation')
  sessions = await import('./agent-session-manager')
})

afterAll(() => {
  delete process.env.PROFER_CONFIG_DIR
  rmSync(root, { recursive: true, force: true })
})

describe('新链 provider preparation 的思考档位', () => {
  test('Given 会话级档位 high When preparation Then Pi 收到 high 与原始档位字段', async () => {
    const meta = sessions.createAgentSession('档位', 'thinking-channel', undefined, 'claude-sonnet-4-5', 'pi')
    sessions.updateAgentSessionMeta(meta.id, { openAIThinkingLevel: 'high' })
    const options = await prepareFor(meta.id)
    expect(options.thinkingLevel).toBe('high')
    expect(options.openAIThinkingLevel).toBe('high')
  })

  test('Given 会话无覆盖且全局关闭思考 When preparation Then 回落到 off', async () => {
    const meta = sessions.createAgentSession('默认', 'thinking-channel', undefined, 'claude-sonnet-4-5', 'pi')
    const options = await prepareFor(meta.id)
    expect(options.thinkingLevel).toBe('off')
    expect(options).not.toHaveProperty('openAIThinkingLevel')
  })

  test('Given 会话不存在 When preparation Then 不抛错且回落 off', async () => {
    const options = await prepareFor('missing-session')
    expect(options.thinkingLevel).toBe('off')
  })
})
