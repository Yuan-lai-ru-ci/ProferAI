// 性能 P1-4：IPC 载荷瘦身的两条行为约束。
// - STREAM_COMPLETE 发往 renderer 的副本不再携带全量 messages（进程内 run_complete 保持完整）；
// - LIST_SESSIONS 的列表投影剥离主进程内部字段与委派大字段，UI 在用的字段仍完整保留。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage, AgentStreamCompletePayload } from '@profer/shared'

mock.module('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  app: { getPath: () => '', isPackaged: false },
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  safeStorage: {},
  screen: {},
  shell: {},
  systemPreferences: {},
}))

let root = ''
let manager: typeof import('./agent-session-manager')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'profer-ipc-payload-slim-'))
  process.env.PROFER_CONFIG_DIR = root
  const cacheKey = `${Date.now()}-${Math.random()}`
  manager = await import(`./agent-session-manager?ipc-payload-slim=${cacheKey}`)
})

afterEach(() => {
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('STREAM_COMPLETE IPC 载荷脱敏（P1-4）', () => {
  test('Given 完整 completion When 生成 IPC 副本 Then 去掉 messages 但保留其余字段', async () => {
    const { stripCompletionMessagesForIpc } = await import('./agent-stream-complete-ipc')
    const messages: AgentMessage[] = [
      { id: 'm1', role: 'user', content: '你好', createdAt: 1 },
      { id: 'm2', role: 'assistant', content: '回答', createdAt: 2 },
    ]
    const completion: AgentStreamCompletePayload = {
      sessionId: 's-1',
      messages,
      stoppedByUser: false,
      startedAt: 100,
      endReason: 'completed',
      initiator: 'user',
    }
    const ipc = stripCompletionMessagesForIpc(completion)
    expect('messages' in ipc).toBe(false)
    expect(ipc).toEqual({
      sessionId: 's-1',
      stoppedByUser: false,
      startedAt: 100,
      endReason: 'completed',
      initiator: 'user',
    })
    // 原始 payload（进程内 run_complete）仍保留完整 messages，turn-suggestion 依赖它。
    expect(completion.messages).toBe(messages)
    // 载荷量级差：脱敏后不含消息正文。
    expect(Buffer.byteLength(JSON.stringify(ipc))).toBeLessThan(Buffer.byteLength(JSON.stringify(completion)) + 1)
    expect(JSON.stringify(ipc)).not.toContain('回答')
  })

  test('Given completion 本就没有 messages 键 When 脱敏 Then 原样返回同一对象（不做多余拷贝）', async () => {
    const { stripCompletionMessagesForIpc } = await import('./agent-stream-complete-ipc')
    const completion: AgentStreamCompletePayload = { sessionId: 's-2', stoppedByUser: true }
    expect(stripCompletionMessagesForIpc(completion)).toBe(completion)
  })
})

describe('LIST_SESSIONS 会话列表投影裁剪（P1-4）', () => {
  function seed(): import('@profer/shared').AgentSessionMeta {
    const session = manager.createAgentSession('列表瘦身', 'channel-1', 'ws-1', 'model-1', 'claude')
    const updated = manager.updateAgentSessionMeta(session.id, {
      delegationGoal: '委派目标'.repeat(500),
      piSessionFile: '/tmp/pi/session.jsonl',
      sdkSessionId: 'sdk-raw-1',
      storageLayout: 'project',
      titleRefineAttempts: 3,
      titleLockedAt: 123,
      handoffPath: '/tmp/handoff.md',
      completedButUnconfirmed: true,
    })
    // delegationResult 不在 updateAgentSessionMeta 的 patch 类型里（主进程队列侧写入），
    // 这里直接补充在 meta 上，模拟索引里的真实形态。
    return { ...updated, delegationResult: { summary: '结果'.repeat(500), updatedAt: 1 } }
  }

  test('Given 带委派大字段的会话 When 生成列表投影 Then 内部/大字段被剥离且 UI 字段保留', () => {
    const row = seed()
    const summary = manager.toAgentSessionSummary(row)
    // 被裁剪：主进程内部状态与委派大字段
    for (const field of [
      'delegationGoal', 'delegationResult', 'piSessionFile', 'sdkSessionId', 'storageLayout',
      'titleRefineAttempts', 'titleLockedAt', 'handoffPath',
    ] as const) {
      expect(field in summary).toBe(false)
    }
    // 保留：渲染层列表/标签页/状态展示依赖的字段
    expect(summary.id).toBe(row.id)
    expect(summary.title).toBe('列表瘦身')
    expect(summary.workspaceId).toBe('ws-1')
    expect(summary.channelId).toBe('channel-1')
    expect(summary.modelId).toBe('model-1')
    expect(summary.archived).toBe(row.archived)
    expect(summary.completedButUnconfirmed).toBe(true)
    expect(summary.updatedAt).toBe(row.updatedAt)
  })

  test('Given 列表投影 When 序列化 Then 委派大字段文本不再出现在载荷中（体积显著下降）', () => {
    const row = seed()
    const full = JSON.stringify(row)
    const slim = JSON.stringify(manager.toAgentSessionSummary(row))
    expect(full).toContain('委派目标')
    expect(slim).not.toContain('委派目标')
    expect(Buffer.byteLength(slim)).toBeLessThan(Buffer.byteLength(full) / 2)
  })
})
