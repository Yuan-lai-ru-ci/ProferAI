// 本文件独立验收旧桌面执行/存储路径。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setAgentRewindService } from './agent-rewind-gateway'
import { createElectronAgentRewindService } from './agent-rewind-host'

const CLAUDE_SESSION_ID = 'session-claude-legacy'
let root = ''

afterEach(() => {
  setAgentRewindService(null)
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('Electron agent rewind host', () => {
  test('constructs a service for bootstrap registration', () => {
    const service = createElectronAgentRewindService()
    expect(service).toBeDefined()
    setAgentRewindService(service)
  })

  test('Pi 单引擎：旧 Claude 引擎会话不再分派 Claude 回退，准备即拒绝且不改历史', async () => {
    root = mkdtempSync(join(tmpdir(), 'profer-rewind-claude-revoked-'))
    process.env.PROFER_CONFIG_DIR = root
    writeFileSync(
      join(root, 'agent-sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [{
          id: CLAUDE_SESSION_ID,
          workspaceId: 'workspace-claude-legacy',
          agentRuntime: 'claude',
          sdkSessionId: 'claude-sdk-session',
          title: '旧 Claude 引擎会话',
          createdAt: 1,
          updatedAt: 1,
        }],
      }),
      'utf8',
    )
    mkdirSync(join(root, 'agent-sessions'), { recursive: true })
    const messagesPath = join(root, 'agent-sessions', `${CLAUDE_SESSION_ID}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'u1' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } }),
    ].join('\n') + '\n'
    writeFileSync(messagesPath, lines, 'utf8')

    const service = createElectronAgentRewindService()
    // Claude 引擎已退役：resolver 直接给出 supported=false，服务层映射为 CAPABILITY_UNAVAILABLE。
    await expect(service.prepare({
      sessionId: CLAUDE_SESSION_ID,
      mode: 'conversation',
      target: { kind: 'message', messageUuid: 'a1' },
    } as never)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' })

    // 拒绝发生在任何写入之前：Profer JSONL 字节保持不变。
    expect(readFileSync(messagesPath, 'utf8')).toBe(lines)
  })

  test('未知历史（缺 agentRuntime）：不默认 Pi，准备即拒绝且不改历史', async () => {
    root = mkdtempSync(join(tmpdir(), 'profer-rewind-unknown-'))
    process.env.PROFER_CONFIG_DIR = root
    const unknownId = 'session-unknown-legacy'
    writeFileSync(
      join(root, 'agent-sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [{
          id: unknownId,
          workspaceId: 'workspace-unknown-legacy',
          title: '未知历史会话',
          createdAt: 1,
          updatedAt: 1,
        }],
      }),
      'utf8',
    )
    mkdirSync(join(root, 'agent-sessions'), { recursive: true })
    const messagesPath = join(root, 'agent-sessions', `${unknownId}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'u1' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } }),
    ].join('\n') + '\n'
    writeFileSync(messagesPath, lines, 'utf8')

    const service = createElectronAgentRewindService()
    await expect(service.prepare({
      sessionId: unknownId,
      mode: 'conversation',
      target: { kind: 'message', messageUuid: 'a1' },
    } as never)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' })
    // 不默认 Pi：历史字节与元数据都不被改写
    expect(readFileSync(messagesPath, 'utf8')).toBe(lines)
  })

  test('Pi 回退成功语义保留：带真实 Pi transcript 的锚点回退提交并截断', async () => {
    root = mkdtempSync(join(tmpdir(), 'profer-rewind-pi-ok-'))
    process.env.PROFER_CONFIG_DIR = root
    const sessionId = 'session-pi-rewind-ok'
    const sdkSessionId = 'pi-sdk-rewind-ok'
    writeFileSync(
      join(root, 'agent-sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [{
          id: sessionId,
          workspaceId: 'workspace-pi-rewind-ok',
          agentRuntime: 'pi',
          sdkSessionId,
          piEntryBindings: { a1: 'entry-1' },
          title: 'Pi 回退成功',
          createdAt: 1,
          updatedAt: 1,
        }],
      }),
      'utf8',
    )
    mkdirSync(join(root, 'agent-sessions'), { recursive: true })
    const messagesPath = join(root, 'agent-sessions', `${sessionId}.jsonl`)
    const msg = (type: 'user' | 'assistant', uuid: string) =>
      JSON.stringify({ type, uuid, message: { role: type, content: [{ type: 'text', text: uuid }] } })
    writeFileSync(messagesPath, [msg('user', 'u1'), msg('assistant', 'a1'), msg('user', 'u2'), msg('assistant', 'a2')].join('\n') + '\n', 'utf8')
    const piDir = join(root, 'sdk-config', 'sessions', 'pi')
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `2026-01-01T00-00-00-000Z_${sdkSessionId}.jsonl`)
    writeFileSync(
      piFile,
      [
        JSON.stringify({ type: 'session', id: sdkSessionId }),
        JSON.stringify({ id: 'entry-0', parentId: null, type: 'message', message: { role: 'user', content: 'u1' } }),
        JSON.stringify({ id: 'entry-1', parentId: 'entry-0', type: 'message', message: { role: 'assistant', content: 'a1' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    const service = createElectronAgentRewindService()
    const { plan } = await service.prepare({
      sessionId,
      mode: 'conversation',
      target: { kind: 'message', messageUuid: 'a1' },
    })
    const result = await service.execute({ sessionId, planId: plan.planId, expectedRevision: plan.revision })

    expect(result.status).toBe('committed')
    // Profer 历史截断到锚点（保留 u1、a1 两条）
    expect(readFileSync(messagesPath, 'utf8').split('\n').filter(Boolean)).toHaveLength(2)
    // Pi transcript 同步截断到锚点 entry（header + entry-0 + entry-1）
    expect(readFileSync(piFile, 'utf8').split('\n').filter(Boolean)).toHaveLength(3)
  })
})
